/**
 * v1.8.0 Store 写盘一致性回归：
 * 写盘失败时内存保持写前状态且不落盘；重试成功后磁盘与内存一致；并发仍串行。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renameSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Store, vmxKey } from '../lib/store.js'

const VMX = 'E:\\VMs\\lab\\lab.vmx'
const OTHER = 'E:\\VMs\\other\\other.vmx'
const KEY = vmxKey(VMX)
const OTHER_KEY = vmxKey(OTHER)

/** 记录写盘失败日志，供断言使用。 */
function makeLogger() {
  const logger = { errors: [], warnings: [] }
  logger.error = (message) => { logger.errors.push(String(message)) }
  logger.warn = (message) => { logger.warnings.push(String(message)) }
  return logger
}

/** 临时目录 + Store，并负责恢复权限和清理。 */
async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'vm-store-v180-'))
  const file = path.join(dir, 'vms.json')
  const logger = makeLogger()
  const store = new Store({ dir, roots: ['E:\\VMs'], logger })
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, file, logger, store }
}

/**
 * 注入写盘失败的平台无关方式：把数据文件暂存为 .parked，并在原位置放一个同名目录。
 * 之后 #write 的 rename(temp, vms.json) 在 Windows 与 Linux 上都会失败；
 * 不能靠 chmod(444)：POSIX 的 rename 是否成功由目录写权限决定，与目标文件只读无关。
 */
async function breakStore(file) {
  const parked = `${file}.parked`
  await rename(file, parked)
  await mkdir(file)
  return parked
}

/** 撤掉占位目录并恢复原数据文件（内容仍是写前那份）。 */
async function restoreStore(file, parked) {
  await rm(file, { recursive: true, force: true })
  await rename(parked, file)
}

async function readDisk(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

/** 目录里残留的临时文件；#write 失败后不应留下任何半成品。 */
async function tempFiles(dir) {
  return (await readdir(dir)).filter((name) => name.endsWith('.tmp'))
}

async function stateOf(store) {
  return structuredClone(await store.read())
}

/** 递归冻结，用来捕获任何就地修改旧状态或其嵌套对象的写路径。 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Reflect.ownKeys(value)) deepFreeze(value[key])
  return value
}

test('正常读写、更新、快照备注、暂停与删除都能持久化', async (t) => {
  const { dir, file, store } = await setup(t)
  assert.deepEqual(await store.roots(), ['E:\\VMs'])
  assert.deepEqual(await store.listVms(), [])
  assert.deepEqual(await store.setRoots(['E:\\VMs', 'D:\\Lab']), ['E:\\VMs', 'D:\\Lab'])
  assert.deepEqual(await store.roots(), ['E:\\VMs', 'D:\\Lab'])

  const record = await store.put({ vmx: VMX, name: 'A', tags: ['lab'], notes: 'hi' })
  assert.equal(record.name, 'A')
  assert.equal(record.addedAt.length > 0, true)
  assert.equal((await store.get(VMX)).notes, 'hi')
  assert.equal((await store.get(VMX.toLowerCase())).notes, 'hi', '键应按路径小写归一化')
  assert.equal((await store.listVms())[0].name, 'A')

  const patched = await store.patch(VMX, { notes: 'patched', tags: ['lab', 'kept'] })
  assert.equal(patched.notes, 'patched')
  assert.deepEqual(patched.tags, ['lab', 'kept'])
  await store.setSnapshotNote(VMX, 'snap1', 'before upgrade')
  assert.equal((await store.get(VMX)).snapshots.snap1.note, 'before upgrade')
  await store.setSnapshotNote(VMX, 'snap1', '')
  assert.equal((await store.get(VMX)).snapshots.snap1, undefined, '空备注应清除已有备注')
  await store.setPaused(VMX, true)
  assert.ok((await store.get(VMX)).pausedAt.length > 0)
  await store.setPaused(VMX, false)
  assert.equal((await store.get(VMX)).pausedAt, '')

  const onDisk = await readDisk(file)
  assert.equal(onDisk.version, 1)
  assert.deepEqual(onDisk.roots, ['E:\\VMs', 'D:\\Lab'])
  assert.equal(onDisk.vms[KEY].notes, 'patched')
  assert.deepEqual(onDisk, JSON.parse(JSON.stringify(await store.read())), '磁盘与内存应一致')

  const fresh = new Store({ dir, roots: ['E:\\VMs'] })
  assert.equal((await fresh.get(VMX)).notes, 'patched')
  assert.deepEqual(await fresh.roots(), ['E:\\VMs', 'D:\\Lab'])
  assert.equal(await store.remove(VMX), true)
  assert.equal(await store.remove(VMX), false)
  assert.equal(await store.get(VMX), undefined)
  assert.deepEqual((await readDisk(file)).vms, {})
  assert.deepEqual(await tempFiles(dir), [])
})

test('put 写盘失败时内存与磁盘保持写前状态，重试成功后一致', async (t) => {
  const { dir, file, logger, store } = await setup(t)
  await store.setRoots(['E:\\VMs', 'D:\\Lab'])
  const initial = await store.put({
    vmx: VMX,
    name: 'Before',
    tags: ['old'],
    notes: 'before',
    snapshots: { keep: { note: 'keep', at: '2026-01-01T00:00:00.000Z' } },
  })
  const beforeState = await stateOf(store)
  const beforeRecord = await store.get(VMX)
  const beforeRecordSnap = structuredClone(beforeRecord)
  const beforeDisk = await readFile(file, 'utf8')

  const parked = await breakStore(file)
  // 写盘失败期间排在锁后面的读取，只能看到写前状态，不能看到半成品。
  const duringRead = store.read()
  await assert.rejects(store.put({
    vmx: VMX,
    name: 'After',
    tags: ['new'],
    notes: 'failed-value',
    snapshots: { added: { note: 'failed', at: '2026-01-02T00:00:00.000Z' } },
  }))
  assert.equal(logger.errors.length, 1, '失败时应记录一次写盘错误日志')
  assert.ok(logger.errors[0].length > 0)
  assert.deepEqual(structuredClone(await duringRead), beforeState, '写盘期间排队的读取应只看到写前状态')
  assert.deepEqual(await stateOf(store), beforeState, '失败后内存应保持写前状态')
  assert.deepEqual(await store.get(VMX), beforeRecordSnap, '失败后旧记录应保持不变')
  assert.deepEqual(beforeRecord, beforeRecordSnap, '旧记录对象不应被就地篡改')
  assert.equal(await readFile(parked, 'utf8'), beforeDisk, '失败后原数据文件内容不应变化')
  assert.deepEqual(await tempFiles(dir), [], '失败后不应残留临时文件')
  assert.equal(JSON.stringify(await store.read()).includes('failed-value'), false)

  await restoreStore(file, parked)
  assert.equal(await readFile(file, 'utf8'), beforeDisk, '恢复后磁盘内容应与写前一致')
  assert.deepEqual(await new Store({ dir, roots: [] }).read(), beforeState, '重新打开 Store 应读到写前磁盘内容')

  const saved = await store.put({
    vmx: VMX,
    name: 'After',
    tags: ['new'],
    notes: 'after',
    snapshots: { fresh: { note: 'fresh', at: '2026-01-03T00:00:00.000Z' } },
  })
  assert.equal(saved.name, 'After')
  const current = await store.get(VMX)
  assert.equal(current.name, 'After')
  assert.deepEqual(current.tags, ['new'])
  assert.equal(current.notes, 'after')
  assert.deepEqual(current.snapshots, { fresh: { note: 'fresh', at: '2026-01-03T00:00:00.000Z' } })
  assert.equal(current.addedAt, initial.addedAt, '重试成功后 addedAt 应沿用旧记录')
  const disk = await readDisk(file)
  assert.deepEqual(disk, JSON.parse(JSON.stringify(await store.read())), '重试成功后磁盘与内存应一致')
  assert.deepEqual(disk.roots, ['E:\\VMs', 'D:\\Lab'])
  assert.equal(JSON.stringify(disk).includes('failed-value'), false, '磁盘不应残留上次失败的值')
  assert.equal((await new Store({ dir, roots: [] }).get(VMX)).notes, 'after', '重新打开 Store 应读到重试后的新值')
  assert.deepEqual(await tempFiles(dir), [])
})

test('patch 写盘失败时内存与磁盘保持写前状态，重试成功后一致', async (t) => {
  const { dir, file, logger, store } = await setup(t)
  await store.put({ vmx: VMX, name: 'Lab', tags: ['a'], notes: 'before' })
  const beforeState = await stateOf(store)
  const beforeRecord = await store.get(VMX)
  const beforeRecordSnap = structuredClone(beforeRecord)
  const beforeDisk = await readFile(file, 'utf8')

  const parked = await breakStore(file)
  await assert.rejects(store.patch(VMX, { notes: 'failed-patch', tags: ['b'], pausedAt: 'failed-paused' }))
  assert.equal(logger.errors.length, 1)
  assert.deepEqual(await stateOf(store), beforeState)
  assert.deepEqual(await store.get(VMX), beforeRecordSnap)
  assert.deepEqual(beforeRecord, beforeRecordSnap, '旧记录对象不应被就地篡改')
  assert.equal(await readFile(parked, 'utf8'), beforeDisk)
  assert.deepEqual(await tempFiles(dir), [])

  await restoreStore(file, parked)
  const patched = await store.patch(VMX, { notes: 'after', pausedAt: '2026-12-30T00:00:00.000Z' })
  assert.equal(patched.notes, 'after')
  assert.equal(patched.pausedAt, '2026-12-30T00:00:00.000Z')
  assert.deepEqual(patched.tags, ['a'], '未出现在重试 patch 中的字段应保留')
  const current = await store.get(VMX)
  assert.equal(current.notes, 'after')
  assert.equal(current.pausedAt, '2026-12-30T00:00:00.000Z')
  assert.deepEqual(await readDisk(file), JSON.parse(JSON.stringify(await store.read())))
  assert.equal((await readDisk(file)).vms[KEY].notes, 'after')
  assert.deepEqual(await tempFiles(dir), [])
})

test('setPaused 写盘失败时暂停状态不变，重试成功后落盘', async (t) => {
  const { dir, file, logger, store } = await setup(t)
  await store.put({ vmx: VMX, name: 'Lab' })
  const beforeState = await stateOf(store)
  const beforeRecord = await store.get(VMX)
  const beforeRecordSnap = structuredClone(beforeRecord)
  const beforeDisk = await readFile(file, 'utf8')
  assert.equal(beforeRecord.pausedAt, '')

  const parked = await breakStore(file)
  await assert.rejects(store.setPaused(VMX, true))
  assert.equal(logger.errors.length, 1)
  assert.equal((await store.get(VMX)).pausedAt, '', '失败后不应标记为已暂停')
  assert.deepEqual(await stateOf(store), beforeState)
  assert.deepEqual(beforeRecord, beforeRecordSnap, '旧记录对象不应被就地篡改')
  assert.equal(await readFile(parked, 'utf8'), beforeDisk)
  assert.deepEqual(await tempFiles(dir), [])

  await restoreStore(file, parked)
  const paused = await store.setPaused(VMX, true)
  assert.ok(paused.pausedAt.length > 0)
  assert.ok((await store.get(VMX)).pausedAt.length > 0)
  assert.equal((await readDisk(file)).vms[KEY].pausedAt, paused.pausedAt)

  // 清除暂停标记同样要成功落盘。
  const resumed = await store.setPaused(VMX, false)
  assert.equal(resumed.pausedAt, '')
  assert.equal((await store.get(VMX)).pausedAt, '')
  assert.equal((await readDisk(file)).vms[KEY].pausedAt, '')
  assert.deepEqual(await readDisk(file), JSON.parse(JSON.stringify(await store.read())))
})

test('remove 写盘失败时记录保留，重试成功后删除并落盘', async (t) => {
  const { dir, file, logger, store } = await setup(t)
  await store.put({ vmx: VMX, name: 'Lab', notes: 'keep-me' })
  await store.put({ vmx: OTHER, name: 'Other', notes: 'other' })
  const beforeState = await stateOf(store)
  const beforeRecord = await store.get(VMX)
  const beforeRecordSnap = structuredClone(beforeRecord)
  const beforeDisk = await readFile(file, 'utf8')

  const parked = await breakStore(file)
  await assert.rejects(store.remove(VMX))
  assert.equal(logger.errors.length, 1)
  assert.deepEqual(await stateOf(store), beforeState)
  assert.deepEqual(await store.get(VMX), beforeRecordSnap, '失败后被删记录应仍然存在')
  assert.deepEqual(beforeRecord, beforeRecordSnap, '旧记录对象不应被就地篡改')
  assert.equal(await readFile(parked, 'utf8'), beforeDisk)
  assert.deepEqual(await tempFiles(dir), [])

  await restoreStore(file, parked)
  assert.equal(await store.remove(VMX), true)
  assert.equal(await store.get(VMX), undefined)
  assert.equal((await store.get(OTHER)).name, 'Other', '其他记录不应受影响')
  const disk = await readDisk(file)
  assert.equal(disk.vms[KEY], undefined)
  assert.equal(disk.vms[OTHER_KEY].notes, 'other')
  assert.deepEqual(disk, JSON.parse(JSON.stringify(await store.read())))
  assert.equal(await store.remove(VMX), false, '删除不存在的记录应返回 false')
})

test('setRoots 写盘失败时目录不变，重试成功后落盘', async (t) => {
  const { dir, file, logger, store } = await setup(t)
  await store.setRoots(['E:\\VMs'])
  const beforeState = await stateOf(store)
  const beforeDisk = await readFile(file, 'utf8')

  const parked = await breakStore(file)
  await assert.rejects(store.setRoots(['D:\\Other', 'F:\\Lab']))
  assert.equal(logger.errors.length, 1)
  assert.deepEqual(await store.roots(), ['E:\\VMs'], '失败后目录应保持不变')
  assert.deepEqual(await stateOf(store), beforeState)
  assert.equal(await readFile(parked, 'utf8'), beforeDisk)
  assert.deepEqual(await tempFiles(dir), [])

  await restoreStore(file, parked)
  assert.deepEqual(await store.setRoots(['D:\\Other', 'F:\\Lab']), ['D:\\Other', 'F:\\Lab'])
  assert.deepEqual(await store.roots(), ['D:\\Other', 'F:\\Lab'])
  assert.deepEqual((await readDisk(file)).roots, ['D:\\Other', 'F:\\Lab'])
  assert.deepEqual(await readDisk(file), JSON.parse(JSON.stringify(await store.read())))

  // 发布后外部修改传入数组，不应影响已保存的目录。
  const input = ['G:\\One']
  await store.setRoots(input)
  input.push('H:\\Mutated')
  assert.deepEqual(await store.roots(), ['G:\\One'])
  assert.deepEqual((await readDisk(file)).roots, ['G:\\One'])
})

test('快照备注写盘失败时不变，重试成功后落盘', async (t) => {
  const { dir, file, logger, store } = await setup(t)
  const keep = { note: 'keep', at: '2026-01-01T00:00:00.000Z' }
  await store.put({ vmx: VMX, name: 'Lab', snapshots: { keep } })
  const beforeState = await stateOf(store)
  const beforeRecord = await store.get(VMX)
  const beforeRecordSnap = structuredClone(beforeRecord)
  const beforeDisk = await readFile(file, 'utf8')

  const parked = await breakStore(file)
  await assert.rejects(store.setSnapshotNote(VMX, 'snap1', 'failed-note'))
  assert.equal(logger.errors.length, 1)
  assert.deepEqual(await stateOf(store), beforeState)
  assert.equal('snap1' in (await store.get(VMX)).snapshots, false, '失败后不应新增备注')
  assert.deepEqual(beforeRecord, beforeRecordSnap, '旧记录与旧快照对象不应被就地篡改')
  assert.equal(await readFile(parked, 'utf8'), beforeDisk)

  await assert.rejects(store.clearSnapshotNotes(VMX, ['keep']))
  assert.equal(logger.errors.length, 2)
  assert.deepEqual(await stateOf(store), beforeState)
  assert.deepEqual(await store.get(VMX), beforeRecordSnap, '失败后已有备注不应被删掉')
  assert.deepEqual(beforeRecord, beforeRecordSnap)
  assert.equal(await readFile(parked, 'utf8'), beforeDisk)
  assert.deepEqual(await tempFiles(dir), [])

  await restoreStore(file, parked)
  const noted = await store.setSnapshotNote(VMX, 'snap1', 'after-note')
  assert.equal(noted.snapshots.snap1.note, 'after-note')
  assert.deepEqual(noted.snapshots.keep, keep)
  assert.equal((await readDisk(file)).vms[KEY].snapshots.snap1.note, 'after-note')
  await store.clearSnapshotNotes(VMX, ['keep'])
  assert.deepEqual(Object.keys((await store.get(VMX)).snapshots), ['snap1'])
  assert.equal((await readDisk(file)).vms[KEY].snapshots.keep, undefined)
  assert.deepEqual(await readDisk(file), JSON.parse(JSON.stringify(await store.read())))
})

test('并发写仍串行：失败写不发布，排在后面的成功写基于旧状态提交', async (t) => {
  const { dir, file, logger, store } = await setup(t)
  await store.put({ vmx: VMX, name: 'Lab', tags: ['a'], notes: 'before' })
  const parked = await breakStore(file)
  // 第一个写盘失败并记录日志的瞬间恢复原文件；后续排队的写随即成功。
  logger.error = (message) => {
    logger.errors.push(String(message))
    rmSync(file, { recursive: true, force: true })
    renameSync(parked, file)
  }

  const failed = store.patch(VMX, { notes: 'failed-concurrent', tags: ['failed'] })
  const succeeded = store.patch(VMX, { notes: 'after-concurrent' })
  const [failedResult, succeededResult] = await Promise.allSettled([failed, succeeded])
  assert.equal(failedResult.status, 'rejected', '排在前面的写应失败')
  assert.equal(succeededResult.status, 'fulfilled', '排在后面的写应成功')
  assert.equal(logger.errors.length, 1)
  assert.equal(succeededResult.value.notes, 'after-concurrent')
  const current = await store.get(VMX)
  assert.equal(current.notes, 'after-concurrent')
  assert.deepEqual(current.tags, ['a'], '失败写的 tags 不应残留或覆盖')
  assert.equal(JSON.stringify(await store.read()).includes('failed-concurrent'), false)
  assert.equal((await readDisk(file)).vms[KEY].notes, 'after-concurrent')
  assert.deepEqual(await readDisk(file), JSON.parse(JSON.stringify(await store.read())))
  assert.deepEqual(await tempFiles(dir), [])
})

test('并发写全部串行提交，内存与磁盘一致且无临时文件残留', async (t) => {
  const { dir, file, store } = await setup(t)
  await store.put({ vmx: VMX, name: 'Lab', tags: ['a'], notes: 'before' })

  const results = await Promise.all([
    store.put({ vmx: OTHER, name: 'Other', tags: ['b'] }),
    store.setRoots(['E:\\VMs', 'D:\\Lab']),
    store.setPaused(VMX, true),
    store.setSnapshotNote(VMX, 'snap1', 'n1'),
  ])
  assert.equal(results[0].name, 'Other')
  assert.deepEqual(results[1], ['E:\\VMs', 'D:\\Lab'])
  assert.ok(results[2].pausedAt.length > 0)
  assert.equal(results[3].snapshots.snap1.note, 'n1')

  assert.equal((await store.get(OTHER)).name, 'Other')
  assert.ok((await store.get(VMX)).pausedAt.length > 0)
  assert.equal((await store.get(VMX)).snapshots.snap1.note, 'n1')
  assert.deepEqual(await store.roots(), ['E:\\VMs', 'D:\\Lab'])
  assert.deepEqual(await readDisk(file), JSON.parse(JSON.stringify(await store.read())))
  assert.deepEqual(await tempFiles(dir), [])

  const fresh = new Store({ dir, roots: ['E:\\VMs'] })
  assert.equal((await fresh.get(VMX)).snapshots.snap1.note, 'n1')
  assert.equal((await fresh.get(OTHER)).name, 'Other')
})

test('所有写入口都不就地修改旧状态或其嵌套对象（冻结旧状态仍可写）', async (t) => {
  const { dir, file, store } = await setup(t)
  await store.put({
    vmx: VMX,
    name: 'Lab',
    tags: ['old'],
    notes: 'n0',
    snapshots: { keep: { note: 'keep', at: '2026-01-01T00:00:00.000Z' } },
  })
  await store.setRoots(['E:\\VMs'])
  const frozen = deepFreeze(await store.read())
  const frozenCopy = structuredClone(frozen)

  // 如果任何写路径直接在旧 state / 旧记录 / 旧 vms 上赋值，冻结后会在严格模式抛 TypeError。
  await store.setRoots(['E:\\VMs', 'D:\\Lab'])
  assert.deepEqual(frozen, frozenCopy)
  await store.put({
    vmx: VMX,
    name: 'Lab',
    tags: ['new'],
    notes: 'n1',
    snapshots: { keep: { note: 'keep', at: '2026-01-01T00:00:00.000Z' }, added: { note: 'added', at: '2026-01-02T00:00:00.000Z' } },
  })
  assert.deepEqual(frozen, frozenCopy)
  await store.patch(VMX, { notes: 'n2' })
  await store.setPaused(VMX, true)
  await store.setSnapshotNote(VMX, 'added', 'updated')
  await store.clearSnapshotNotes(VMX, ['keep'])
  await store.put({ vmx: OTHER, name: 'Other' })
  assert.deepEqual(frozen, frozenCopy, '一系列成功写之后，最初持有的旧状态必须原样不变')
  await store.remove(OTHER)
  assert.deepEqual(frozen, frozenCopy)

  const current = await store.read()
  assert.notEqual(current, frozen, '发布后的缓存应是新对象')
  assert.equal((await store.get(VMX)).notes, 'n2')
  assert.ok((await store.get(VMX)).pausedAt.length > 0)
  assert.deepEqual((await store.get(VMX)).tags, ['new'])
  assert.deepEqual(Object.keys((await store.get(VMX)).snapshots), ['added'])
  assert.equal((await store.get(VMX)).snapshots.added.note, 'updated')
  assert.equal(await store.get(OTHER), undefined)
  assert.deepEqual((await readDisk(file)).roots, ['E:\\VMs', 'D:\\Lab'])
  assert.deepEqual(await readDisk(file), JSON.parse(JSON.stringify(current)))
  assert.deepEqual(await tempFiles(dir), [])
})

test('目标文件被同名目录占位导致 rename 失败时，旧内存不变且恢复后重试成功', async (t) => {
  const { dir, file, store } = await setup(t)
  await store.put({ vmx: VMX, name: 'Before', notes: 'before' })
  const beforeState = await stateOf(store)
  const beforeDisk = await readFile(file, 'utf8')

  // 把 vms.json 移走，并在原位置放一个同名目录，让 rename(temp, vms.json) 必然失败。
  const parked = path.join(dir, 'vms.json.parked')
  await rename(file, parked)
  await mkdir(file)
  await assert.rejects(store.patch(VMX, { notes: 'failed-dir' }))
  assert.deepEqual(await stateOf(store), beforeState, '失败后内存应保持写前状态')
  assert.deepEqual(await tempFiles(dir), [], '失败后不应残留临时文件')

  // 恢复原文件后重试：磁盘与内存都应是重试写入的新值，不带失败值。
  await rm(file, { recursive: true, force: true })
  await rename(parked, file)
  assert.equal(await readFile(file, 'utf8'), beforeDisk)
  const patched = await store.patch(VMX, { notes: 'after-dir' })
  assert.equal(patched.notes, 'after-dir')
  assert.equal((await store.get(VMX)).notes, 'after-dir')
  assert.equal((await readDisk(file)).vms[KEY].notes, 'after-dir')
  assert.equal(JSON.stringify(await store.read()).includes('failed-dir'), false)
  assert.deepEqual(await tempFiles(dir), [])
})

test('损坏文件仍会备份并从空状态开始，随后正常写入', async (t) => {
  const { dir, file, logger, store } = await setup(t)
  await writeFile(file, '{ not json', 'utf8')
  assert.deepEqual(await store.roots(), ['E:\\VMs'])
  assert.deepEqual(await store.listVms(), [])
  assert.equal(logger.warnings.length, 1, '损坏文件应记录一次告警')
  const backups = (await readdir(dir)).filter((name) => name.startsWith('vms.json.corrupt-'))
  assert.equal(backups.length, 1, '损坏文件应被备份')
  assert.equal(await readFile(path.join(dir, backups[0]), 'utf8'), '{ not json')

  const saved = await store.put({ vmx: VMX, name: 'Recovered' })
  assert.equal(saved.name, 'Recovered')
  assert.equal((await readDisk(file)).vms[KEY].name, 'Recovered')
  assert.equal((await new Store({ dir, roots: [] }).get(VMX)).name, 'Recovered')
})
