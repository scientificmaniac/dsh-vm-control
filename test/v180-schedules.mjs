import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, rename, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Inventory } from '../lib/inventory.js'
import { Store } from '../lib/store.js'
import { Vmrun, WORKSTATION_COMMANDS } from '../lib/vmrun.js'
import { History } from '../lib/history.js'
import { scopes } from '../lib/catalog.js'
import { createOperations } from '../lib/operations.js'
import { createScheduler, scheduledBackups, scheduledFile } from '../lib/schedules.js'
import { backupGuard } from '../lib/files.js'

const SAMPLE = [
  'displayName = "My VM"',
  'guestOS = "ubuntu-64"',
  'numvcpus = "2"',
  'memsize = "512"',
  'scsi0:0.fileName = "base.vmdk"',
].join('\n')
const EDITED = SAMPLE.replace('memsize = "512"', 'memsize = "1024"')

// 真实的 Store/Inventory/History/operations 和临时目录；只 mock 外部 VMware 的动作。
async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'vm-v180-schedules-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const dataDir = path.join(dir, 'data')
  const root = path.join(dir, 'vms')
  const folder = path.join(root, 'box')
  const vmx = path.join(folder, 'box.vmx')
  await mkdir(folder, { recursive: true })
  await writeFile(vmx, SAMPLE)
  await writeFile(path.join(folder, 'base.vmdk'), 'disk-fixture')
  const store = new Store({ dir: dataDir, roots: [root] })
  const vmrun = new Vmrun()
  vmrun.probe = async () => ({ found: true, commands: WORKSTATION_COMMANDS.slice() })
  vmrun.run = async args => {
    const [key] = args
    if (key === 'list') return { ok: true, code: 0, stdout: 'Total running VMs: 0' }
    if (key === 'listSnapshots') return { ok: true, code: 0, stdout: 'Total snapshots: 0' }
    return { ok: false, code: 1, command: key, stdout: '', stderr: 'unexpected command: ' + key }
  }
  const history = new History(dataDir)
  const inventory = new Inventory({
    store, vmrun, history, metrics: false, trashDir: path.join(dataDir, 'trash'),
  })
  const config = {}
  const permissions = { ...Object.fromEntries(scopes.map(scope => [scope, true])), retention: true }
  const operations = createOperations({ inventory, permissions, config })
  const run = (key, body = {}, signal) => operations(key, { vm: vmx, confirm: true, ...body }, signal)
  const tick = now => createScheduler({ inventory, config, permissions })(now)
  return { dir, dataDir, folder, vmx, inventory, config, permissions, run, tick }
}

async function exists(file) {
  try {
    await readFile(file)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    if (error.code === 'EISDIR') return true
    throw error
  }
}

const missingError = error => {
  assert.equal(error.message, 'Scheduled backup file is missing')
  assert.equal(error.code, 'backup-missing')
  assert.notEqual(error.code, 'ENOENT')
  return true
}

test('normal scheduled backup previews, diffs and restores without flags', async t => {
  const { folder, vmx, inventory, config, run, tick } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 10, keep: 5, missedPolicy: 'once' }]
  const T0 = 5_000_000
  await tick(T0)
  const info = (await run('schedules')).schedules.backup
  assert.equal(info.enabled, true)
  assert.equal(info.skipReason, undefined)
  assert.equal(info.items.length, 1)
  const id = info.items[0].id
  // 正常备份：不带 missing / invalidated 标记。
  assert.equal(info.items[0].missing, undefined)
  assert.equal(info.items[0].invalidated, undefined)

  const file = await scheduledFile(inventory, vmx, id)
  assert.equal(path.basename(file), id + '.bak')
  assert.equal(await readFile(file, 'utf8'), SAMPLE)

  const rows = await scheduledBackups(inventory, vmx)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, id)
  assert.equal(rows[0].file, file)
  assert.equal(rows[0].missing, undefined)

  let preview = await run('backup', { backupId: id })
  assert.equal(preview.backupId, id)
  assert.equal(preview.available, true)
  assert.equal(preview.invalidated, false)
  assert.equal(preview.restorable, true)
  assert.equal(preview.file, file)
  assert.deepEqual(preview.diff, [])

  // 修改 VMX 后预览应给出真实差异。
  await writeFile(vmx, EDITED)
  preview = await run('backup', { backupId: id })
  assert.equal(preview.available, true)
  assert.equal(preview.restorable, true)
  assert.ok(preview.diff.some(entry => entry.key === 'memsize' && entry.current !== entry.backup))

  const restored = await run('restoreBackup', { backupId: id })
  assert.equal(restored.restored, true)
  assert.equal(restored.available, true)
  assert.equal(restored.invalidated, false)
  assert.equal(restored.file, file)
  assert.equal(await readFile(vmx, 'utf8'), SAMPLE)
  assert.equal(await readFile(restored.rollback, 'utf8'), EDITED)
  assert.ok((await readdir(folder)).includes(path.basename(restored.rollback)))
})

test('archived and blocked scheduled backups stay invalidated but not missing', async t => {
  const { vmx, inventory, config, run, tick } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 10, keep: 5, missedPolicy: 'once' }]
  const T0 = 5_000_000
  await tick(T0)
  const first = (await run('schedules')).schedules.backup.items[0].id
  const firstFile = await scheduledFile(inventory, vmx, first)
  const archived = firstFile + '.invalid'
  await rename(firstFile, archived)

  await tick(T0 + 600000)
  const second = (await run('schedules')).schedules.backup.items.find(item => item.id !== first).id
  const secondFile = await scheduledFile(inventory, vmx, second)
  await writeFile(await backupGuard(secondFile), 'blocked')

  const items = (await run('schedules')).schedules.backup.items
  assert.equal(items.length, 2)
  const archivedItem = items.find(item => item.id === first)
  const blockedItem = items.find(item => item.id === second)
  assert.equal(archivedItem.invalidated, true)
  assert.notEqual(archivedItem.missing, true)
  assert.equal(blockedItem.invalidated, true)
  assert.notEqual(blockedItem.missing, true)

  // 归档文件存在时仍定位到 .invalid 变体；缺失标记不得误报。
  assert.equal(await scheduledFile(inventory, vmx, first), archived)
  const rows = await scheduledBackups(inventory, vmx)
  const archivedRow = rows.find(row => row.id === first)
  const blockedRow = rows.find(row => row.id === second)
  assert.equal(archivedRow.file, firstFile)
  assert.notEqual(archivedRow.missing, true)
  assert.equal(blockedRow.file, secondFile)
  assert.notEqual(blockedRow.missing, true)

  // 归档备份仍可预览差异，但明确标记失效且不可还原。
  const preview = await run('backup', { backupId: first })
  assert.equal(preview.available, true)
  assert.equal(preview.invalidated, true)
  assert.equal(preview.restorable, false)
  assert.equal(preview.file, archived)
  assert.deepEqual(preview.diff, [])

  const blockedPreview = await run('backup', { backupId: second })
  assert.equal(blockedPreview.available, true)
  assert.equal(blockedPreview.invalidated, true)
  assert.equal(blockedPreview.restorable, false)

  await assert.rejects(run('restoreBackup', { backupId: first }), /invalidated by disk deletion/)
  await assert.rejects(run('restoreBackup', { backupId: second }), /invalidated by disk deletion/)
  assert.equal(await readFile(vmx, 'utf8'), SAMPLE)
})

test('missing scheduled backup is marked missing and rejected by preview and restore', async t => {
  const { folder, vmx, inventory, config, run, tick } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 10, keep: 5, missedPolicy: 'once' }]
  const T0 = 5_000_000
  await tick(T0)
  const id = (await run('schedules')).schedules.backup.items[0].id
  const file = await scheduledFile(inventory, vmx, id)
  await unlink(file)
  assert.equal(await exists(file), false)
  assert.equal(await exists(file + '.invalid'), false)

  const info = (await run('schedules')).schedules.backup
  assert.equal(info.skipReason, undefined)
  assert.equal(info.items.length, 1)
  const item = info.items[0]
  assert.equal(item.id, id)
  assert.equal(item.missing, true)
  // 缺失项同时 invalidated，避免旧消费者把它当可用备份。
  assert.equal(item.invalidated, true)

  // scheduledFile 抛明确错误而非返回不存在的路径或原始 ENOENT。
  await assert.rejects(scheduledFile(inventory, vmx, id), missingError)
  const rows = await scheduledBackups(inventory, vmx)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, id)
  assert.equal(rows[0].file, file)
  assert.equal(rows[0].missing, true)

  // 预览（choose('backup') / backup 动作）必须拒绝，而不是返回 available:false 或 0 差异。
  await assert.rejects(run('backup', { backupId: id }), missingError)
  await assert.rejects(run('restoreBackup', { backupId: id }), missingError)
  assert.equal(await readFile(vmx, 'utf8'), SAMPLE)
  assert.equal((await readdir(folder)).some(name => name.includes('.before-restore-')), false)
})

test('missing archived scheduled backup is marked missing and still reported by review', async t => {
  const { vmx, inventory, config, run, tick } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 10, keep: 5, missedPolicy: 'once' }]
  const T0 = 5_000_000
  await tick(T0)
  const id = (await run('schedules')).schedules.backup.items[0].id
  const file = await scheduledFile(inventory, vmx, id)
  const archived = file + '.invalid'
  await rename(file, archived)
  // 归档记录仍存在时不算缺失。
  assert.equal((await run('schedules')).schedules.backup.items[0].missing, undefined)
  // 再删除 .invalid 变体，索引记录保留但磁盘上两个变体都不存在。
  await unlink(archived)
  assert.equal(await exists(file), false)
  assert.equal(await exists(archived), false)

  const item = (await run('schedules')).schedules.backup.items[0]
  assert.equal(item.missing, true)
  assert.equal(item.invalidated, true)
  await assert.rejects(scheduledFile(inventory, vmx, id), missingError)
  const rows = await scheduledBackups(inventory, vmx)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].missing, true)
  assert.equal(rows[0].file, file)

  await assert.rejects(run('backup', { backupId: id }), missingError)
  await assert.rejects(run('restoreBackup', { backupId: id }), missingError)
  assert.equal(await readFile(vmx, 'utf8'), SAMPLE)

  // 恢复检查仍能通过保留的索引行报告 missing-file，而不是静默当作没有备份。
  const review = await run('inspectBackups')
  assert.equal(review.ok, false)
  const row = review.backups.find(entry => entry.backupId === id)
  assert.ok(row)
  assert.equal(row.status, 'missing-file')
  assert.equal(row.file, file)
})

test('prune skips a deleted backup entry without ENOENT and keeps it from consuming a retention slot', async t => {
  const { vmx, inventory, config, run, tick } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 10, keep: 3, missedPolicy: 'once' }]
  const T0 = 5_000_000
  await tick(T0)
  await tick(T0 + 600000)
  await tick(T0 + 1200000)
  const before = (await run('schedules')).schedules.backup
  assert.equal(before.items.length, 3)
  const ids = before.items.map(item => item.id).reverse()
  assert.equal(new Set(ids).size, 3)
  const files = {}
  for (const id of ids) files[id] = await scheduledFile(inventory, vmx, id)

  const deletedId = ids[1]
  await unlink(files[deletedId])
  const flagged = (await run('schedules')).schedules.backup.items.find(item => item.id === deletedId)
  assert.equal(flagged.missing, true)
  assert.equal(flagged.invalidated, true)

  // 下一次轮询：新建 b4 后清理。缺失的 b2 应从索引移除且不抛 ENOENT，也不占 keep 名额。
  await tick(T0 + 1800000)
  const after = (await run('schedules')).schedules.backup
  assert.equal(after.skipReason, undefined)
  assert.equal(after.items.length, 3)
  const createdId = after.items.find(item => !ids.includes(item.id))?.id
  assert.ok(createdId)
  assert.deepEqual(after.items.map(item => item.id), [createdId, ids[2], ids[0]])
  for (const id of [ids[0], ids[2], createdId]) {
    const item = after.items.find(row => row.id === id)
    assert.equal(item.missing, undefined)
    assert.equal(item.invalidated, undefined)
    const file = await scheduledFile(inventory, vmx, id)
    assert.equal(await exists(file), true)
    assert.equal(await readFile(file, 'utf8'), SAMPLE)
  }
  assert.equal(await exists(files[deletedId]), false)
  const indexRows = await scheduledBackups(inventory, vmx)
  assert.deepEqual(indexRows.map(row => row.id), [ids[0], ids[2], createdId])
  assert.ok(indexRows.every(row => row.missing === undefined))
  assert.equal(after.cleanup.lastFailureReason, undefined)
  assert.equal(after.cleanup.consecutiveFailures, 0)
  assert.equal(after.cleanup.pending, false)
  assert.equal(after.attempts[0].phase, 'cleanup')
  assert.equal(after.attempts[0].outcome, 'ok')
})
