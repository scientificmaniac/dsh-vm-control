/**
 * v1.5.0 状态清理回归：客户机指标临时文件、快照备注、SSH 导入表单与请求载荷。
 *
 * 只通过公开入口驱动真实实现：`guestMetrics` 使用真实宿主机临时目录与真实计时器；
 * 快照用例使用真实 `Store` 落盘到临时目录；客户端用例沿用 `client-smoke.mjs` 的
 * `node:vm` 沙箱，只在内存中的源码副本上暴露内部组件，不修改磁盘上的源码。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { guestMetrics } from '../lib/guest-metrics.js'
import { Inventory } from '../lib/inventory.js'
import { Store } from '../lib/store.js'
import { parseSnapshots } from '../lib/vmrun.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CLIENT_FILE = path.join(ROOT, 'client.js')
const VALID_GUEST_OUTPUT = '25\n512\n128\n2048\n1024'
const GUEST_VMX = path.join(tmpdir(), 'v150-state-fixture', 'lab.vmx')

async function pathExists(target) {
  try {
    await stat(target)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

async function assertPathGone(target) {
  assert.equal(await pathExists(target), false, `${target} 应已被删除`)
}

/** vmrun 真实行为的最小替身：清理命令遵守 timeoutMs / signal 并返回归一化结果。 */
function waitForVmrunTimeout(options) {
  return new Promise(resolve => {
    let timer
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const onAbort = () => finish({ ok: false, timedOut: false, aborted: true })
    timer = setTimeout(() => finish({ ok: false, timedOut: true, aborted: false }), Math.max(1, options.timeoutMs ?? 0))
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function guestVmrun({ collect, create, copy, removeFile, removeDir } = {}) {
  const calls = []
  const ok = async () => ({ ok: true, timedOut: false, aborted: false })
  const handlers = {
    runScriptInGuest: collect ?? ok,
    runProgramInGuest: collect ?? ok,
    createDirectoryInGuest: create ?? ok,
    deleteFileInGuest: removeFile ?? ok,
    deleteDirectoryInGuest: removeDir ?? ok,
    CopyFileFromGuestToHost: copy ?? (async target => {
      await writeFile(target, VALID_GUEST_OUTPUT)
      return ok()
    }),
  }
  const vmrun = {
    supports: async () => true,
    run: async (argv, options = {}) => {
      const call = { argv: [...argv], options, startedAt: Date.now() }
      calls.push(call)
      const handler = handlers[argv[0]]
      if (handler === undefined) throw new Error('unexpected vmrun command in fixture: ' + argv[0])
      const result = argv[0] === 'CopyFileFromGuestToHost' ? await handler(argv[3], call) : await handler(call)
      call.finishedAt = Date.now()
      return result
    },
  }
  return { vmrun, calls, run: command => calls.filter(call => call.argv[0] === command) }
}

async function writeGuestResult(target) {
  await writeFile(target, VALID_GUEST_OUTPUT)
  return { ok: true, timedOut: false, aborted: false }
}

const guestLayout = (guestFamily, guestDir) => {
  const win = guestFamily === 'windows'
  return {
    win,
    guestDirPattern: win ? /^C:\\Windows\\Temp\\vm-metrics-[0-9a-f-]+$/ : /^\/tmp\/vm-metrics-[0-9a-f-]+$/,
    guestFile: guestDir + (win ? '\\result.txt' : '/result.txt'),
  }
}

test('guestMetrics 正常清理：在专用 guestDir 生成结果，先删文件再删目录 tombstone，并移除本地临时目录', async () => {
  for (const guestFamily of ['windows', 'linux']) {
    let outputPath
    let localPresentDuringTombstone
    const fx = guestVmrun({
      copy: async target => {
        outputPath = target
        return await writeGuestResult(target)
      },
      removeDir: async () => {
        localPresentDuringTombstone = await pathExists(outputPath)
        return { ok: true, timedOut: false, aborted: false }
      },
    })
    const result = await guestMetrics(fx.vmrun, { vmx: GUEST_VMX, guestFamily }, { timeoutMs: 5000 })
    const runCommand = guestFamily === 'windows' ? 'runProgramInGuest' : 'runScriptInGuest'
    assert.deepEqual(fx.calls.map(call => call.argv[0]), [
      'createDirectoryInGuest', runCommand, 'CopyFileFromGuestToHost', 'deleteFileInGuest', 'deleteDirectoryInGuest',
    ], guestFamily)
    assert.equal(result.ok, true, guestFamily)
    assert.equal(result.cleaned, true, guestFamily)
    assert.equal(result.cpuPercent, 25)
    assert.equal(result.memoryBytes, 512 * 1024)
    assert.equal(result.availableMemoryBytes, 128 * 1024)
    assert.equal(result.systemDiskBytes, 2048 * 1024)
    assert.equal(result.freeDiskBytes, 1024 * 1024)

    const createCall = fx.run('createDirectoryInGuest')[0]
    const copyCall = fx.run('CopyFileFromGuestToHost')[0]
    const deleteFile = fx.run('deleteFileInGuest')[0]
    const deleteDir = fx.run('deleteDirectoryInGuest')[0]
    const guestDir = createCall.argv[2]
    const layout = guestLayout(guestFamily, guestDir)
    assert.deepEqual(createCall.argv, ['createDirectoryInGuest', GUEST_VMX, guestDir])
    assert.match(guestDir, layout.guestDirPattern)
    assert.equal(copyCall.argv[1], GUEST_VMX)
    assert.equal(copyCall.argv[2], layout.guestFile)
    assert.ok(fx.calls[1].argv.at(-1).includes(layout.guestFile), '客户机脚本应只写入本次专用 guestDir 的 result.txt')
    assert.deepEqual(deleteFile.argv, ['deleteFileInGuest', GUEST_VMX, layout.guestFile])
    assert.deepEqual(deleteDir.argv, ['deleteDirectoryInGuest', GUEST_VMX, guestDir])
    for (const call of [deleteFile, deleteDir]) {
      assert.ok(call.options.signal instanceof AbortSignal)
      assert.equal(call.options.signal.aborted, false)
      assert.ok(call.options.timeoutMs > 0)
    }
    assert.ok(deleteFile.options.timeoutMs <= 600, '删除结果文件每次最多占 600ms')
    assert.ok(deleteDir.options.timeoutMs <= 1200, '删除目录 tombstone 每次最多占 1200ms')

    assert.equal(path.basename(outputPath), 'result')
    assert.match(path.basename(path.dirname(outputPath)), /^vm-metrics-/)
    assert.equal(localPresentDuringTombstone, true, '本地结果应在客户机 tombstone 完成前仍然存在')
    await assertPathGone(outputPath)
    await assertPathGone(path.dirname(outputPath))
  }
})

test('guestMetrics 删除结果文件返回失败或抛错时仍以目录 tombstone 为准，报告 cleaned true', async () => {
  for (const [label, removeFile] of [
    ['返回 ok:false', async () => ({ ok: false, category: 'vmrun' })],
    ['抛出异常', async () => { throw new Error('result file is not there yet') }],
  ]) {
    let outputPath
    const fx = guestVmrun({
      copy: async target => {
        outputPath = target
        return await writeGuestResult(target)
      },
      removeFile,
    })
    const result = await guestMetrics(fx.vmrun, { vmx: GUEST_VMX, guestFamily: 'linux' }, { timeoutMs: 5000 })
    assert.equal(result.ok, true, label)
    assert.equal(result.cleaned, true, `${label}：目录 tombstone 成功即可确认清理`)
    const guestDir = fx.run('createDirectoryInGuest')[0].argv[2]
    const layout = guestLayout('linux', guestDir)
    assert.deepEqual(fx.run('deleteFileInGuest')[0].argv, ['deleteFileInGuest', GUEST_VMX, layout.guestFile])
    const dirs = fx.run('deleteDirectoryInGuest')
    assert.equal(dirs.length, 1, `${label}：首个目录 tombstone 已成功就不应再重试`)
    assert.deepEqual(dirs[0].argv, ['deleteDirectoryInGuest', GUEST_VMX, guestDir])
    await assertPathGone(outputPath)
    await assertPathGone(path.dirname(outputPath))
  }
})

test('guestMetrics 首个目录 tombstone 失败或超时后重试成功，cleaned true', async () => {
  for (const [label, firstAttempt] of [
    ['返回 ok:false', async () => ({ ok: false, category: 'vmrun' })],
    ['超时', async call => await waitForVmrunTimeout(call.options)],
  ]) {
    let outputPath
    let dirAttempts = 0
    const fx = guestVmrun({
      copy: async target => {
        outputPath = target
        return await writeGuestResult(target)
      },
      removeDir: async call => {
        dirAttempts += 1
        return dirAttempts === 1 ? await firstAttempt(call) : { ok: true, timedOut: false, aborted: false }
      },
    })
    const result = await guestMetrics(fx.vmrun, { vmx: GUEST_VMX, guestFamily: 'linux' }, { timeoutMs: 5000 })
    assert.equal(result.ok, true, label)
    assert.equal(result.cleaned, true, `${label}：重试的目录 tombstone 成功后应报告 cleaned true`)
    const guestDir = fx.run('createDirectoryInGuest')[0].argv[2]
    const layout = guestLayout('linux', guestDir)
    const files = fx.run('deleteFileInGuest')
    const dirs = fx.run('deleteDirectoryInGuest')
    assert.equal(dirs.length, 2, `${label}：首个 tombstone 失败后应再尝试一次`)
    assert.equal(files.length, 2, `${label}：每次 tombstone 重试前都应重新尝试删除结果文件`)
    for (const call of files) {
      assert.deepEqual(call.argv, ['deleteFileInGuest', GUEST_VMX, layout.guestFile])
      assert.ok(call.options.timeoutMs > 0 && call.options.timeoutMs <= 600)
    }
    for (const call of dirs) {
      assert.deepEqual(call.argv, ['deleteDirectoryInGuest', GUEST_VMX, guestDir])
      assert.ok(call.options.timeoutMs > 0 && call.options.timeoutMs <= 1200)
    }
    if (label === '超时') {
      assert.ok(dirs[0].finishedAt - dirs[0].startedAt >= 1000, '首次目录删除应实际等到自己的超时')
      assert.ok(dirs[1].startedAt - dirs[0].finishedAt >= 80, '重试前应有一次短退避')
    }
    await assertPathGone(outputPath)
    await assertPathGone(path.dirname(outputPath))
  }
})

test('guestMetrics 原始 signal 取消后仍用独立 signal 重新尝试文件删除与目录 tombstone', async () => {
  const controller = new AbortController()
  let signalCopyReached
  const copyReached = new Promise(resolve => { signalCopyReached = resolve })
  let outputPath
  const cleanup = []
  const record = (kind, call) => cleanup.push({
    kind,
    argv: [...call.argv],
    options: call.options,
    abortedAtCall: call.options.signal?.aborted,
    originalSignal: call.options.signal === controller.signal,
    isAbortSignal: call.options.signal instanceof AbortSignal,
  })
  let dirAttempts = 0
  const fx = guestVmrun({
    copy: async (target, call) => {
      outputPath = target
      await writeFile(target, VALID_GUEST_OUTPUT)
      signalCopyReached()
      const signal = call.options.signal
      return await new Promise(resolve => {
        const finish = () => resolve({ ok: false, timedOut: false, aborted: true })
        if (signal?.aborted) finish()
        else signal.addEventListener('abort', finish, { once: true })
      })
    },
    removeFile: async call => {
      record('deleteFileInGuest', call)
      return { ok: true }
    },
    removeDir: async call => {
      record('deleteDirectoryInGuest', call)
      dirAttempts += 1
      return dirAttempts === 1 ? { ok: false, category: 'vmrun' } : { ok: true }
    },
  })
  const pending = guestMetrics(fx.vmrun, { vmx: GUEST_VMX, guestFamily: 'linux' }, { timeoutMs: 5000, signal: controller.signal })
  await copyReached
  assert.equal(controller.signal.aborted, false)
  assert.equal(await pathExists(outputPath), true, '取消前本地已生成部分结果文件')
  controller.abort()
  const result = await pending

  assert.equal(controller.signal.aborted, true, '原始 signal 应保持自己的已取消状态')
  assert.deepEqual(result, { ok: false, reason: 'unconfirmed', cleaned: true })
  const guestDir = fx.run('createDirectoryInGuest')[0].argv[2]
  const layout = guestLayout('linux', guestDir)
  assert.deepEqual(fx.calls.slice(0, 3).map(call => call.argv[0]), ['createDirectoryInGuest', 'runScriptInGuest', 'CopyFileFromGuestToHost'])
  for (const call of fx.calls.slice(0, 3)) {
    assert.equal(call.options.signal, controller.signal, '开始清理前客户机调用应保留调用方原始 signal')
  }
  assert.deepEqual(cleanup.map(call => call.kind), ['deleteFileInGuest', 'deleteDirectoryInGuest', 'deleteFileInGuest', 'deleteDirectoryInGuest'])
  for (const call of cleanup) {
    assert.notEqual(call.options.signal, controller.signal, '清理不得复用已取消的原始 signal')
    assert.equal(call.isAbortSignal, true)
    assert.equal(call.originalSignal, false)
    assert.equal(call.abortedAtCall, false, '传给 vmrun 的清理 signal 在调用时不应已取消')
    if (call.kind === 'deleteFileInGuest') {
      assert.deepEqual(call.argv, ['deleteFileInGuest', GUEST_VMX, layout.guestFile])
      assert.ok(call.options.timeoutMs > 0 && call.options.timeoutMs <= 600)
    } else {
      assert.deepEqual(call.argv, ['deleteDirectoryInGuest', GUEST_VMX, guestDir])
      assert.ok(call.options.timeoutMs > 0 && call.options.timeoutMs <= 1200)
    }
  }
  await assertPathGone(outputPath)
  await assertPathGone(path.dirname(outputPath))
})

test('guestMetrics 清理耗尽独立的 3 秒预算时返回 cleaned false，但仍删除本地临时文件', async () => {
  let outputPath
  let dirAttempts = 0
  const localDuringTombstone = []
  const signalsAtCall = []
  const fx = guestVmrun({
    copy: async target => {
      outputPath = target
      return await writeGuestResult(target)
    },
    removeDir: async call => {
      dirAttempts += 1
      localDuringTombstone.push(await pathExists(outputPath))
      signalsAtCall.push({ isAbortSignal: call.options.signal instanceof AbortSignal, aborted: call.options.signal?.aborted })
      return await waitForVmrunTimeout(call.options)
    },
  })
  const started = Date.now()
  const result = await guestMetrics(fx.vmrun, { vmx: GUEST_VMX, guestFamily: 'linux' }, { timeoutMs: 5000 })
  const elapsed = Date.now() - started

  assert.equal(result.ok, true)
  assert.equal(result.cpuPercent, 25)
  assert.equal(result.cleaned, false, '目录 tombstone 始终未成功时应如实报告 cleaned false')
  const guestDir = fx.run('createDirectoryInGuest')[0].argv[2]
  const layout = guestLayout('linux', guestDir)
  const dirs = fx.run('deleteDirectoryInGuest')
  assert.ok(dirs.length >= 2 && dirs.length <= 4, `独立预算内应按重试上限尝试目录 tombstone 至少两次（实际 ${dirs.length} 次）`)
  assert.equal(dirAttempts, dirs.length)
  assert.equal(localDuringTombstone.length, dirs.length)
  for (const call of dirs) {
    assert.deepEqual(call.argv, ['deleteDirectoryInGuest', GUEST_VMX, guestDir])
    assert.ok(call.options.timeoutMs > 0 && call.options.timeoutMs <= 1200, '每次目录 tombstone 尝试不得超过 1.2 秒')
  }
  assert.ok(signalsAtCall.every(signal => signal.isAbortSignal && signal.aborted === false), '每次 tombstone 调用时传入的独立 signal 尚未取消')
  for (const call of fx.run('deleteFileInGuest')) {
    assert.deepEqual(call.argv, ['deleteFileInGuest', GUEST_VMX, layout.guestFile])
    assert.ok(call.options.timeoutMs > 0 && call.options.timeoutMs <= 600, '删除结果文件每次最多占 600ms')
  }
  assert.ok(localDuringTombstone.every(Boolean), '每次 tombstone 尝试时本地临时结果仍应存在，清理结束后才移除')
  assert.ok(elapsed >= 2700, `清理应使用自己的约 3 秒预算，而不是被 5 秒采集预算或已取消信号截断（实际 ${elapsed}ms）`)
  assert.ok(elapsed < 7000, `清理不应显著超出约 3 秒预算（实际 ${elapsed}ms）`)
  await assertPathGone(outputPath)
  await assertPathGone(path.dirname(outputPath))
})

test('guestMetrics 尚未开始执行（已取消或预算耗尽）时 cleaned true 且不调用任何客户机 run 命令', async () => {
  const controller = new AbortController()
  controller.abort()
  let runs = 0
  const unusedVmrun = {
    supports: async () => true,
    run: async () => {
      runs += 1
      throw new Error('vmrun.run must not be called before collection starts')
    },
  }
  const cancelled = await guestMetrics(unusedVmrun, { vmx: GUEST_VMX, guestFamily: 'linux' }, { timeoutMs: 5000, signal: controller.signal })
  assert.equal(runs, 0, '取消发生在开始时：连 createDirectoryInGuest 也不应调用，更不应调用删除')
  assert.deepEqual(cancelled, { ok: false, reason: 'unconfirmed', cleaned: true })

  for (const timeoutMs of [0, -50]) {
    let zeroBudgetRuns = 0
    let supports = 0
    const vmrun = {
      supports: async () => { supports += 1; return true },
      run: async () => {
        zeroBudgetRuns += 1
        throw new Error('vmrun.run must not be called after the deadline')
      },
    }
    const result = await guestMetrics(vmrun, { vmx: GUEST_VMX, guestFamily: 'windows' }, { timeoutMs })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'unconfirmed')
    assert.equal(result.cleaned, true)
    assert.equal(zeroBudgetRuns, 0, `timeoutMs=${timeoutMs} 时未开始执行`)
    assert.ok(supports > 0, '能力检查先于执行预算判定')
  }
})

test('guestMetrics 结果验证失败时仍删除结果文件及目录 tombstone，并移除本地临时目录', async () => {
  for (const scenario of [
    { label: '数值越界', content: '101\n512\n128\n2048\n1024', message: /Invalid guest metrics/ },
    { label: '超过 1 KiB', content: 'x'.repeat(1025), message: /Unexpected guest metrics format/ },
  ]) {
    let outputPath
    let localPresentDuringTombstone
    const fx = guestVmrun({
      copy: async target => {
        outputPath = target
        await writeFile(target, scenario.content)
        return { ok: true }
      },
      removeDir: async () => {
        localPresentDuringTombstone = await pathExists(outputPath)
        return { ok: true }
      },
    })
    await assert.rejects(
      guestMetrics(fx.vmrun, { vmx: GUEST_VMX, guestFamily: 'linux' }, { timeoutMs: 5000 }),
      scenario.message,
      scenario.label,
    )
    const guestDir = fx.run('createDirectoryInGuest')[0].argv[2]
    const layout = guestLayout('linux', guestDir)
    assert.deepEqual(fx.calls.map(call => call.argv[0]), [
      'createDirectoryInGuest', 'runScriptInGuest', 'CopyFileFromGuestToHost', 'deleteFileInGuest', 'deleteDirectoryInGuest',
    ], scenario.label)
    assert.deepEqual(fx.run('deleteFileInGuest')[0].argv, ['deleteFileInGuest', GUEST_VMX, layout.guestFile])
    assert.deepEqual(fx.run('deleteDirectoryInGuest')[0].argv, ['deleteDirectoryInGuest', GUEST_VMX, guestDir])
    assert.equal(localPresentDuringTombstone, true, `${scenario.label}：tombstone 发生时本地临时结果仍存在`)
    await assertPathGone(outputPath)
    await assertPathGone(path.dirname(outputPath))
  }
})
/** 真实 vmrun `listSnapshots <vmx> showTree` 的文本形状：头部计数 + 每层 3 空格缩进 + (current)。 */
function renderSnapshotTree(rows) {
  return [
    `Total snapshots: ${rows.length}`,
    ...rows.map(row => `${'   '.repeat(row.depth)}${row.name}${row.current ? ' (current)' : ''}`),
  ].join('\n') + '\n'
}

async function setupSnapshotInventory(t, { rows = [], createOk = true, deleteOk = true, treeOk = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'vm-v150-state-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dataDir = path.join(dir, 'data')
  const root = path.join(dir, 'vms')
  const folder = path.join(root, 'lab')
  const vmx = path.join(folder, 'lab.vmx')
  await mkdir(folder, { recursive: true })
  await writeFile(vmx, ['displayName = "Lab VM"', 'guestOS = "ubuntu-64"'].join('\n'))
  const store = new Store({ dir: dataDir, roots: [root] })
  const state = {
    rows: rows.map(row => ({ ...row })),
    calls: [],
    createOk,
    deleteOk,
    treeOk,
    treeOutput: '',
  }
  const vmrun = {
    probe: async () => ({ found: true, commands: [] }),
    list: async () => ({ ok: true, vms: [], error: undefined }),
    createSnapshot: async (vmxPath, name) => {
      state.calls.push({ op: 'createSnapshot', args: [vmxPath, name] })
      if (!state.createOk) return { ok: false, category: 'vmrun' }
      if (!state.rows.some(row => row.name === name)) state.rows.push({ name, depth: 0 })
      return { ok: true }
    },
    snapshots: async (vmxPath, options = {}) => {
      const { tree = true, signal } = options
      state.calls.push({ op: 'snapshots', args: [vmxPath], tree, signal })
      if (!state.treeOk) return { ok: false, snapshots: [], error: { category: 'vmrun' } }
      state.treeOutput = renderSnapshotTree(state.rows)
      return { ok: true, snapshots: parseSnapshots(state.treeOutput, { tree }), error: undefined }
    },
    deleteSnapshot: async (vmxPath, name, options = {}) => {
      state.calls.push({ op: 'deleteSnapshot', args: [vmxPath, name], children: options.children, signal: options.signal })
      if (!state.deleteOk) return { ok: false, category: 'vmrun' }
      return { ok: true }
    },
  }
  const inventory = new Inventory({ store, vmrun, trashDir: path.join(dataDir, 'trash'), metrics: false })
  return { dir, dataDir, root, vmx, store, inventory, state, vmrun }
}

const note = (text, second = 0) => ({ note: text, at: `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z` })

async function seedLabVm(store, vmx, snapshots) {
  return store.put({ vmx, name: 'Lab VM', tags: ['lab'], notes: 'vm-level note', snapshots })
}

/** 用全新的 Store 从磁盘重新读出，确认备注确实持久化而非只改了内存缓存。 */
async function readPersisted(dataDir, root, vmx) {
  const fresh = new Store({ dir: dataDir, roots: [root] })
  const record = await fresh.get(vmx)
  assert.ok(record, '重新打开的 Store 应能读到虚拟机记录')
  return record
}

const notesOf = record => Object.fromEntries(Object.entries(record.snapshots).map(([name, meta]) => [name, meta.note]))

test('快照备注：新建带备注会持久化，同名再建有备注覆盖旧备注且保留其他备注', async t => {
  const fx = await setupSnapshotInventory(t, { rows: [{ name: 'keep', depth: 0 }] })
  const keep = note('保留的备注', 1)
  await seedLabVm(fx.store, fx.vmx, { keep })

  const first = await fx.inventory.createSnapshot(fx.vmx, 'nightly', { description: '第一晚' })
  assert.equal(first.ok, true)
  assert.equal(first.snapshots.find(item => item.name === 'nightly')?.note, '第一晚')
  let persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.equal(persisted.snapshots.nightly.note, '第一晚')
  assert.ok(!Number.isNaN(Date.parse(persisted.snapshots.nightly.at)), '新备注应带有可解析的 ISO 时间')
  assert.deepEqual(persisted.snapshots.keep, keep)
  assert.deepEqual(persisted.tags, ['lab'])
  assert.equal(persisted.notes, 'vm-level note')

  const second = await fx.inventory.createSnapshot(fx.vmx, 'nightly', { description: '第二晚' })
  assert.equal(second.ok, true)
  assert.equal(second.snapshots.find(item => item.name === 'nightly')?.note, '第二晚')
  persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(notesOf(persisted), { keep: '保留的备注', nightly: '第二晚' })
  assert.deepEqual(persisted.snapshots.keep, keep)
  assert.deepEqual(persisted.tags, ['lab'])
  assert.equal(persisted.notes, 'vm-level note')
})

test('快照备注：同名重建不带备注会清掉旧备注，仅新建其他名字不影响旧备注', async t => {
  const fx = await setupSnapshotInventory(t, {
    rows: [{ name: 'nightly', depth: 0 }, { name: 'keep', depth: 0 }],
  })
  const keep = note('保留的备注', 1)
  await seedLabVm(fx.store, fx.vmx, { nightly: note('过期的旧备注', 0), keep })

  const freshSnapshot = await fx.inventory.createSnapshot(fx.vmx, 'fresh')
  assert.equal(freshSnapshot.ok, true)
  let persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(notesOf(persisted), { nightly: '过期的旧备注', keep: '保留的备注' })
  assert.equal(Object.hasOwn(persisted.snapshots, 'fresh'), false, '无备注的新快照不应凭空生成备注')
  assert.deepEqual(persisted.snapshots.keep, keep)

  const recreated = await fx.inventory.createSnapshot(fx.vmx, 'nightly')
  assert.equal(recreated.ok, true)
  persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(notesOf(persisted), { keep: '保留的备注' })
  assert.equal(Object.hasOwn(persisted.snapshots, 'nightly'), false)
  assert.deepEqual(persisted.snapshots.keep, keep)
  assert.equal(recreated.snapshots.find(item => item.name === 'nightly')?.note, '')
  assert.equal(recreated.snapshots.find(item => item.name === 'nightly')?.createdAt, '')
  assert.equal(recreated.snapshots.find(item => item.name === 'fresh')?.note, '')
})

test('快照备注：单删只清除被删快照的备注，其他备注与记录元数据保留', async t => {
  const fx = await setupSnapshotInventory(t, {
    rows: [{ name: 'base', depth: 0 }, { name: 'child', depth: 1 }, { name: 'other', depth: 0 }],
  })
  await seedLabVm(fx.store, fx.vmx, { base: note('基线', 0), child: note('子快照', 1), other: note('无关', 2) })

  const result = await fx.inventory.deleteSnapshot(fx.vmx, 'base')
  assert.equal(result.ok, true)
  const deleteCall = fx.state.calls.find(call => call.op === 'deleteSnapshot')
  assert.deepEqual(deleteCall.args, [fx.vmx, 'base'])
  assert.equal(deleteCall.children, false)
  let persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(notesOf(persisted), { child: '子快照', other: '无关' })
  assert.deepEqual(persisted.snapshots.child, note('子快照', 1))
  assert.deepEqual(persisted.snapshots.other, note('无关', 2))
  assert.deepEqual(persisted.tags, ['lab'])
  assert.equal(persisted.notes, 'vm-level note')

  const ghost = await fx.inventory.deleteSnapshot(fx.vmx, 'ghost')
  assert.equal(ghost.ok, true)
  persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(notesOf(persisted), { child: '子快照', other: '无关' }, '删除本来没有备注的快照不应影响其他备注')
})

test('快照备注：children 删除只清目标子树备注，保留无关备注及另一存活分支的同名备注', async t => {
  // 实际 showTree 的缩进树：release 位于中间分支；shared 同时出现在被删子树和前后两条存活分支上。
  const rows = [
    { name: 'rootA', depth: 0 },
    { name: 'shared', depth: 1 },
    { name: 'onlyA', depth: 2 },
    { name: 'release', depth: 0 },
    { name: 'shared', depth: 1 },
    { name: 'doomed', depth: 2 },
    { name: 'rootC', depth: 0 },
    { name: 'shared', depth: 1 },
    { name: 'keepC', depth: 2, current: true },
    { name: 'tail', depth: 0 },
  ]
  const fx = await setupSnapshotInventory(t, { rows })
  const initial = {
    rootA: note('保留 rootA', 0),
    onlyA: note('仅 rootA 子树', 1),
    release: note('将被递归删除的目标根', 2),
    shared: note('另一个存活分支同名 shared', 3),
    doomed: note('仅存在于 release 子树', 4),
    rootC: note('保留 rootC', 5),
    keepC: note('保留 keepC', 6),
    tail: note('保留 tail', 7),
  }
  await seedLabVm(fx.store, fx.vmx, initial)
  const controller = new AbortController()

  const result = await fx.inventory.deleteSnapshot(fx.vmx, 'release', { children: true, signal: controller.signal })
  assert.equal(result.ok, true)

  const treeCall = fx.state.calls.find(call => call.op === 'snapshots')
  assert.ok(treeCall, '递归删除前应通过 vmrun 读取缩进树')
  assert.equal(treeCall.tree, true)
  assert.equal(treeCall.signal, controller.signal)
  assert.equal(fx.state.treeOutput,
    'Total snapshots: 10\n'
    + 'rootA\n   shared\n      onlyA\n'
    + 'release\n   shared\n      doomed\n'
    + 'rootC\n   shared\n      keepC (current)\n'
    + 'tail\n')
  assert.deepEqual(parseSnapshots(fx.state.treeOutput, { tree: true }).map(({ name, depth, current }) => [name, depth, current]), [
    ['rootA', 0, false], ['shared', 1, false], ['onlyA', 2, false],
    ['release', 0, false], ['shared', 1, false], ['doomed', 2, false],
    ['rootC', 0, false], ['shared', 1, false], ['keepC', 2, true], ['tail', 0, false],
  ])
  const deleteCall = fx.state.calls.find(call => call.op === 'deleteSnapshot')
  assert.deepEqual(deleteCall.args, [fx.vmx, 'release'])
  assert.equal(deleteCall.children, true)
  assert.equal(deleteCall.signal, controller.signal)

  const persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(notesOf(persisted), {
    rootA: '保留 rootA',
    onlyA: '仅 rootA 子树',
    shared: '另一个存活分支同名 shared',
    rootC: '保留 rootC',
    keepC: '保留 keepC',
    tail: '保留 tail',
  })
  assert.equal(Object.hasOwn(persisted.snapshots, 'release'), false, '目标子树根备注应清除')
  assert.equal(Object.hasOwn(persisted.snapshots, 'doomed'), false, '仅属于目标子树的备注应清除')
  for (const name of ['rootA', 'onlyA', 'shared', 'rootC', 'keepC', 'tail']) {
    assert.deepEqual(persisted.snapshots[name], initial[name], `${name} 的备注及时间应原样保留`)
  }
  assert.deepEqual(persisted.tags, ['lab'])
  assert.equal(persisted.notes, 'vm-level note')
})

test('快照备注：children 删除遇到重名目标无法唯一定位时拒绝删除并保留全部备注', async t => {
  const rows = [
    { name: 'dup', depth: 0 },
    { name: 'left', depth: 1 },
    { name: 'other', depth: 0 },
    { name: 'dup', depth: 1, current: true },
    { name: 'right', depth: 2 },
  ]
  const fx = await setupSnapshotInventory(t, { rows })
  const initial = { dup: note('重名目标备注', 0), left: note('左子树', 1), other: note('无关', 2), right: note('右子树', 3) }
  await seedLabVm(fx.store, fx.vmx, initial)

  await assert.rejects(
    fx.inventory.deleteSnapshot(fx.vmx, 'dup', { children: true }),
    /Snapshot missing or ambiguous/,
  )
  assert.equal(fx.state.calls.some(call => call.op === 'deleteSnapshot'), false, '重名目标无法唯一定位时不得调用删除')
  const persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(persisted.snapshots, initial)
})

test('快照备注：创建失败不写新备注也不覆盖或清除旧备注', async t => {
  const fx = await setupSnapshotInventory(t, { rows: [{ name: 'nightly', depth: 0 }], createOk: false })
  const initial = { nightly: note('旧备注', 0), keep: note('保留', 1) }
  await seedLabVm(fx.store, fx.vmx, initial)

  const overwrite = await fx.inventory.createSnapshot(fx.vmx, 'nightly', { description: '失败时不应写入' })
  assert.equal(overwrite.ok, false)
  assert.deepEqual(overwrite.snapshots, [])
  let persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(persisted.snapshots, initial)

  const freshName = await fx.inventory.createSnapshot(fx.vmx, 'brand-new', { description: '失败时不应新建备注' })
  assert.equal(freshName.ok, false)
  persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(persisted.snapshots, initial)
  assert.equal(Object.hasOwn(persisted.snapshots, 'brand-new'), false)
})

test('快照备注：单删或递归删除执行失败时保留全部备注；无法核实树时拒绝递归删除且不清理', async t => {
  const rows = [
    { name: 'release', depth: 0 },
    { name: 'doomed', depth: 1 },
    { name: 'other', depth: 0 },
  ]
  const fx = await setupSnapshotInventory(t, { rows, deleteOk: false })
  const initial = { release: note('目标备注', 0), doomed: note('子备注', 1), other: note('无关备注', 2) }
  await seedLabVm(fx.store, fx.vmx, initial)

  const single = await fx.inventory.deleteSnapshot(fx.vmx, 'release')
  assert.equal(single.ok, false)
  let persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(persisted.snapshots, initial, '单删失败不得清理任何备注')

  const recursive = await fx.inventory.deleteSnapshot(fx.vmx, 'release', { children: true })
  assert.equal(recursive.ok, false)
  persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(persisted.snapshots, initial, '递归删除失败不得清理任何备注，包括已算出属于子树的备注')

  fx.state.deleteOk = true
  fx.state.treeOk = false
  fx.state.calls.length = 0
  await assert.rejects(
    fx.inventory.deleteSnapshot(fx.vmx, 'release', { children: true }),
    /Cannot verify snapshot tree before recursive deletion/,
  )
  assert.equal(fx.state.calls.some(call => call.op === 'deleteSnapshot'), false, '树无法核实时不得调用删除')
  persisted = await readPersisted(fx.dataDir, fx.root, fx.vmx)
  assert.deepEqual(persisted.snapshots, initial, '树核实失败仍应保留全部备注')
})

// —— 浏览器端：SSH 导入面板 ——

async function loadInstrumentedClient() {
  const original = await readFile(CLIENT_FILE, 'utf8')
  const marker = "    return {\n      inject: ['slots'],"
  assert.equal(original.split(marker).length - 1, 1, 'client.js 应保留可供测试内存注入的唯一工厂返回点')
  const source = original.replace(marker, "    return {\n      __stateTest: { SshImportPanel },\n      inject: ['slots'],")
  const serialized = []
  let factory
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load({ id, factory: created }) {
          assert.equal(id, 'dsh-vm-control')
          factory = created
        },
      },
      confirm: () => true,
    },
    document: { documentElement: { lang: 'zh-CN' }, visibilityState: 'visible' },
    console,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    // 只观察：记录 JSON.stringify 实际拿到的对象与同步生成的字符串，供断言清理发生在序列化之后。
    __recordSerialized(value, out) {
      serialized.push({ value, out })
    },
  }
  createContext(sandbox)
  runInContext(
    '(() => { const stringify = JSON.stringify; JSON.stringify = function (value, ...rest) {'
    + ' const out = stringify.call(JSON, value, ...rest); globalThis.__recordSerialized(value, out); return out } })()',
    sandbox,
    { filename: 'v150-state-serialize-hook.js' },
  )
  runInContext(source, sandbox, { filename: 'client.js' })
  assert.equal(typeof factory, 'function')
  return { factory, serialized, sandbox }
}

const clientRuntime = await loadInstrumentedClient()

function okResponse(value, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: name => (name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
    json: async () => value,
  }
}

function sameDeps(previous, next) {
  return Array.isArray(previous) && Array.isArray(next)
    && previous.length === next.length && previous.every((item, index) => Object.is(item, next[index]))
}

function elementText(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(elementText).join('')
  if (node !== null && typeof node === 'object') return (node.children ?? []).map(elementText).join('')
  return ''
}

function findElements(tree, predicate) {
  const found = []
  const visit = node => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (node === null || typeof node !== 'object') return
    if (predicate(node)) found.push(node)
    if (Array.isArray(node.children)) for (const child of node.children) visit(child)
  }
  visit(tree)
  return found
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * 极简 hooks 运行时：直接挂载 SshImportPanel，驱动真实的 useState/useCallback/useEffect/onChange/onClick。
 * 每次挂载重新调用 VM 里的 factory，拿到尚未导出过的真实组件。
 */
function mountSshPanel(t, { plan, hosts = [] }) {
  const serializedStart = clientRuntime.serialized.length
  const requests = []
  let saveSettled = false
  let settleSave
  const saveGate = new Promise((resolve, reject) => { settleSave = { resolve, reject } })
  saveGate.catch(() => {})

  const fetchImpl = (url, init = {}) => {
    const request = { url, method: init.method, headers: init.headers, body: init.body }
    requests.push(request)
    if (url === 'ssh-vault/list') return Promise.resolve(okResponse({ ok: true, value: { version: 'test-1.0', hosts } }))
    if (url === 'vm-control/sshPlan') return Promise.resolve(okResponse({ ok: true, value: { plan } }))
    if (url === 'ssh-vault/save') return saveGate
    throw new Error('unexpected fetch in fixture: ' + url)
  }
  clientRuntime.sandbox.fetch = fetchImpl

  let hooks = []
  let cursor = 0
  let pendingEffects = []
  let tree = null
  let renderError = null
  let renderCount = 0
  let renderQueued = false
  let disposed = false

  const scheduleRender = () => {
    if (disposed || renderQueued) return
    renderQueued = true
    queueMicrotask(() => {
      renderQueued = false
      if (!disposed) render()
    })
  }

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    createContext: value => ({ __defaultValue: value }),
    useContext: context => context?.__defaultValue ?? null,
    useState(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = hooks[index]
      const setState = next => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        scheduleRender()
      }
      return [slot.value, setState]
    },
    useCallback(fn, deps) {
      const index = cursor++
      const previous = hooks[index]
      if (previous !== undefined && sameDeps(previous.deps, deps)) return previous.fn
      hooks[index] = { fn, deps }
      return fn
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = { current: initial }
      return hooks[index]
    },
    useEffect(effect, deps) {
      const index = cursor++
      const previous = hooks[index]
      if (previous !== undefined && sameDeps(previous.deps, deps)) return
      const slot = { deps, effect }
      hooks[index] = slot
      pendingEffects.push(slot)
    },
  }
  const client = clientRuntime.factory(name => {
    assert.equal(name, 'react')
    return React
  })
  const Component = client.__stateTest?.SshImportPanel
  assert.equal(typeof Component, 'function')
  const props = { entry: { id: 'lab-vm-1', name: 'Lab VM', state: 'running' }, knownHost: '', onClose: () => {} }

  function render() {
    cursor = 0
    pendingEffects = []
    try {
      tree = Component(props)
    } catch (error) {
      renderError = error
      return
    }
    renderCount += 1
    for (const slot of pendingEffects) {
      try {
        const cleanup = slot.effect()
        if (typeof cleanup === 'function') slot.cleanup = cleanup
      } catch (error) {
        renderError = error
      }
    }
    pendingEffects = []
  }

  async function waitFor(predicate, label, timeoutMs = 2000) {
    const started = Date.now()
    for (;;) {
      if (renderError) throw renderError
      const value = predicate()
      if (value) return value
      if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`)
      await sleep(2)
    }
  }

  const elements = type => findElements(tree, node => node.type === type)
  const methods = {
    requests,
    serializedStart,
    waitFor,
    text: () => elementText(tree),
    renders: () => renderCount,
    inputs: () => elements('input'),
    selects: () => elements('select'),
    error: () => null,
    secretInput() {
      const passwordInputs = methods.inputs().filter(node => node.props.type === 'password')
      assert.equal(passwordInputs.length, 1, '当前认证方式下应恰好有一个口令类输入框')
      return passwordInputs[0]
    },
    saveButton() {
      const buttons = findElements(tree, node => node.type === 'button' && node.props['data-variant'] === 'primary')
      assert.equal(buttons.length, 1, 'SSH 面板应恰有一个主操作（导入）按钮')
      return buttons[0]
    },
    async setValue(input, value) {
      assert.equal(typeof input.props.onChange, 'function')
      const before = renderCount
      input.props.onChange({ target: { value } })
      await waitFor(() => renderCount > before, `受控输入更新为 ${value}`)
    },
    async changeSelect(select, value) {
      assert.equal(typeof select.props.onChange, 'function')
      const before = renderCount
      select.props.onChange({ target: { value } })
      await waitFor(() => renderCount > before, `下拉框切换为 ${value}`)
    },
    submit() {
      const button = methods.saveButton()
      assert.equal(button.props.disabled, false, '导入按钮应可用')
      assert.equal(typeof button.props.onClick, 'function')
      return button.props.onClick()
    },
    settleSave(response) {
      saveSettled = true
      settleSave.resolve(response)
    },
    failSave(error) {
      saveSettled = true
      settleSave.reject(error)
    },
    dispose() {
      disposed = true
      if (clientRuntime.sandbox.fetch === fetchImpl) clientRuntime.sandbox.fetch = undefined
      for (const slot of hooks) {
        if (typeof slot?.cleanup === 'function') {
          try { slot.cleanup() } catch { /* 清理失败不应覆盖测试结果 */ }
        }
      }
      if (!saveSettled) {
        saveSettled = true
        settleSave.reject(new Error('test disposed before save settled'))
      }
    },
  }
  render()
  t.after(() => methods.dispose())
  return methods
}

function sshPlan(overrides = {}) {
  return {
    alias: 'lab',
    host: '192.168.10.20',
    port: 22,
    username: 'tester',
    authType: 'password',
    privateKeyPath: '',
    description: 'Lab VM import',
    tags: ['lab', 'prod'],
    importAllowed: true,
    sshCommand: 'ssh tester@192.168.10.20',
    ...overrides,
  }
}

async function mountReadySshPanel(t, options = {}) {
  const harness = mountSshPanel(t, options)
  await harness.waitFor(() => {
    try {
      return harness.saveButton().props.disabled === false
    } catch {
      return false
    }
  }, 'SSH 面板加载计划并可用')
  return harness
}

const savedPayloadKeys = (plan, authType) => {
  const keys = ['alias', 'host', 'port', 'username', 'shell', 'description', 'tags', 'authType']
  if (authType === 'key') keys.push('privateKeyPath')
  return keys
}

test('SSH 密码保存：提交后立即从表单和序列化源 payload 清除密码，成功响应后仍保持为空', async t => {
  const before = clientRuntime.serialized.length
  const harness = await mountReadySshPanel(t, { plan: sshPlan({ authType: 'password' }) })
  const secret = 'pw-for-vault-only'
  assert.equal(harness.secretInput().props.value, '')
  await harness.setValue(harness.secretInput(), secret)
  assert.equal(harness.secretInput().props.value, secret)

  const rendersBefore = harness.renders()
  const pending = harness.submit()
  const saveRequest = await harness.waitFor(
    () => harness.requests.find(request => request.url === 'ssh-vault/save'),
    '发出 ssh-vault/save',
  )
  await harness.waitFor(() => harness.renders() > rendersBefore, '提交后的表单重渲染')

  assert.equal(saveRequest.method, 'POST')
  assert.equal(harness.secretInput().props.value, '', '请求尚未返回时表单密码就应被清空')
  assert.equal(harness.secretInput().props.disabled, true, '保存进行中密码输入应禁用')
  const savedBody = JSON.parse(saveRequest.body)
  assert.deepEqual(savedBody, {
    alias: 'lab',
    host: '192.168.10.20',
    port: 22,
    username: 'tester',
    shell: 'bash',
    description: 'Lab VM import',
    tags: ['lab', 'prod'],
    authType: 'password',
    password: secret,
  }, '同步序列化发出的请求应仍携带本次密码，且不含 passphrase 或白名单外字段')
  const serializedSave = clientRuntime.serialized.slice(before).find(entry => entry.out === saveRequest.body)
  assert.ok(serializedSave, '应能观察到 save 请求的同步 JSON.stringify 副本')
  assert.equal(Object.hasOwn(serializedSave.value, 'password'), false, '序列化完成后应从源 payload 对象删除 password')
  assert.equal(Object.hasOwn(serializedSave.value, 'passphrase'), false)
  assert.deepEqual(Object.keys(serializedSave.value).sort(), savedPayloadKeys(sshPlan(), 'password').sort())
  assert.notEqual(serializedSave.value.password, secret)

  harness.settleSave(okResponse({ ok: true, value: { created: true, alias: 'lab' } }))
  await pending
  await harness.waitFor(() => harness.text().includes('已导入到 SSH 保险库：lab'), '成功提示')
  assert.equal(harness.secretInput().props.value, '', '保存成功后密码输入仍为空')
  assert.equal(harness.secretInput().props.disabled, false)
  assert.equal(harness.text().includes(secret), false, '界面任何提示都不应泄露密码')
  const saveRequests = harness.requests.filter(request => request.url === 'ssh-vault/save')
  assert.equal(saveRequests.length, 1, '一次提交只应发出一个保存请求')
  assert.equal(JSON.parse(saveRequests[0].body).password, secret, '只有发送时序列化出的请求副本曾携带密码')
  assert.equal(Object.hasOwn(serializedSave.value, 'password'), false)
})

test('SSH 密钥口令保存失败：提交即清空口令和源 payload，失败后表单仍为空并显示错误', async t => {
  const before = clientRuntime.serialized.length
  const plan = sshPlan({ authType: 'key', privateKeyPath: 'C:\\keys\\lab_ed25519' })
  const harness = await mountReadySshPanel(t, { plan })
  const passphrase = 'passphrase-for-vault-only'
  await harness.setValue(harness.secretInput(), passphrase)
  assert.equal(harness.secretInput().props.value, passphrase)

  const rendersBefore = harness.renders()
  const pending = harness.submit()
  const saveRequest = await harness.waitFor(
    () => harness.requests.find(request => request.url === 'ssh-vault/save'),
    '发出 ssh-vault/save',
  )
  await harness.waitFor(() => harness.renders() > rendersBefore, '提交后的表单重渲染')

  assert.equal(harness.secretInput().props.value, '', '保存尚未返回时表单口令就应清空')
  assert.equal(harness.secretInput().props.disabled, true)
  assert.deepEqual(JSON.parse(saveRequest.body), {
    alias: 'lab',
    host: '192.168.10.20',
    port: 22,
    username: 'tester',
    shell: 'bash',
    description: 'Lab VM import',
    tags: ['lab', 'prod'],
    authType: 'key',
    privateKeyPath: 'C:\\keys\\lab_ed25519',
    passphrase,
  }, '密钥认证只发送口令和私钥路径，不应带 password')
  const serializedSave = clientRuntime.serialized.slice(before).find(entry => entry.out === saveRequest.body)
  assert.ok(serializedSave)
  assert.equal(Object.hasOwn(serializedSave.value, 'passphrase'), false, '序列化完成后应从源 payload 对象删除 passphrase')
  assert.equal(Object.hasOwn(serializedSave.value, 'password'), false)
  assert.deepEqual(Object.keys(serializedSave.value).sort(), savedPayloadKeys(plan, 'key').sort())
  assert.equal(Object.values(serializedSave.value).includes(passphrase), false)

  harness.settleSave(okResponse({ ok: false, error: { message: 'vault locked' } }))
  await pending
  await harness.waitFor(() => harness.text().includes('导入失败：vault locked'), '失败提示')
  assert.equal(harness.secretInput().props.value, '', '导入失败后口令输入仍为空')
  assert.equal(harness.secretInput().props.disabled, false, '失败后口令输入应恢复可用')
  assert.equal(harness.text().includes('已导入'), false)
  assert.equal(harness.text().includes(passphrase), false, '失败提示不应回显口令')
})

test('SSH 请求本身被拒绝（网络失败）：密码仍从表单和源 payload 清空并显示错误', async t => {
  const before = clientRuntime.serialized.length
  const harness = await mountReadySshPanel(t, { plan: sshPlan({ authType: 'password' }) })
  const secret = 'pw-network-failure'
  await harness.setValue(harness.secretInput(), secret)
  const rendersBefore = harness.renders()
  const pending = harness.submit()
  const saveRequest = await harness.waitFor(
    () => harness.requests.find(request => request.url === 'ssh-vault/save'),
    '发出 ssh-vault/save',
  )
  await harness.waitFor(() => harness.renders() > rendersBefore, '提交后的表单重渲染')
  assert.equal(harness.secretInput().props.value, '')
  assert.equal(JSON.parse(saveRequest.body).password, secret)
  const serializedSave = clientRuntime.serialized.slice(before).find(entry => entry.out === saveRequest.body)
  assert.ok(serializedSave)
  assert.deepEqual(Object.keys(serializedSave.value).sort(), savedPayloadKeys(sshPlan(), 'password').sort())

  harness.failSave(new Error('socket closed'))
  await pending
  await harness.waitFor(() => harness.text().includes('导入失败：socket closed'), '网络失败提示')
  assert.equal(harness.secretInput().props.value, '', '网络异常后密码仍应为空')
  assert.equal(harness.secretInput().props.disabled, false)
  assert.equal(harness.text().includes('已导入'), false)
  assert.equal(harness.text().includes(secret), false)
})

test('SSH 认证方式切换会清空已输入的密码与后续口令', async t => {
  const harness = await mountReadySshPanel(t, { plan: sshPlan({ authType: 'password' }) })
  await harness.setValue(harness.secretInput(), 'first-password')
  assert.equal(harness.secretInput().props.value, 'first-password')
  assert.equal(harness.selects()[0].props.value, 'password')

  await harness.changeSelect(harness.selects()[0], 'key')
  assert.equal(harness.selects()[0].props.value, 'key')
  assert.equal(harness.secretInput().props.value, '', '从密码切到密钥认证后旧密码必须清空')
  await harness.setValue(harness.secretInput(), 'second-passphrase')
  assert.equal(harness.secretInput().props.value, 'second-passphrase')

  await harness.changeSelect(harness.selects()[0], 'password')
  assert.equal(harness.selects()[0].props.value, 'password')
  assert.equal(harness.secretInput().props.value, '', '从密钥认证切回密码认证后旧口令必须清空')
  await harness.setValue(harness.secretInput(), 'third-password')
  await harness.changeSelect(harness.selects()[0], 'key')
  assert.equal(harness.secretInput().props.value, '', '再次切换认证方式仍应清空口令')
  assert.equal(harness.requests.some(request => request.url === 'ssh-vault/save'), false, '仅切换认证方式不应发送保存请求')
})
