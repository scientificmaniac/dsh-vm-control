import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, rename, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Inventory } from '../lib/inventory.js'
import { Store } from '../lib/store.js'
import { Vmrun, WORKSTATION_COMMANDS } from '../lib/vmrun.js'
import { History } from '../lib/history.js'
import { createOperations } from '../lib/operations.js'
import { createScheduler, manageSchedule, scheduledBackups, scheduledFile } from '../lib/schedules.js'
import { backupGuard } from '../lib/files.js'

const SAMPLE = [
  'displayName = "My VM"',
  'guestOS = "ubuntu-64"',
  'numvcpus = "2"',
  'memsize = "512"',
  'scsi0:0.fileName = "base.vmdk"',
].join('\n')

test('stopping during snapshot publication leaves pending intent and recovers without a duplicate', async t => {
  const { vmx, inventory, config, permissions, run, vm, tick } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'snapshot', intervalMinutes: 2 }]
  const controller = new AbortController()
  const original = inventory.createSnapshot.bind(inventory)
  inventory.createSnapshot = async (...args) => {
    const result = await original(...args)
    controller.abort()
    return result
  }
  await createScheduler({ inventory, config, permissions })(100000, controller.signal)
  const interrupted = (await run('schedules')).schedules.snapshot
  assert.equal(interrupted.pending, true)
  assert.equal(interrupted.lastSuccessAt, undefined)
  assert.equal(interrupted.lastFailureReason, 'interrupted')
  await tick(160000)
  assert.equal((await run('schedules')).schedules.snapshot.pending, false)
  assert.equal(vm.created.length, 1)
})

// 真实的 Store/Inventory/History/operations 和临时目录；只 mock 外部 VMware 的动作。
async function setup(t, { grants = { schedule: true, snapshot: true, retention: true }, policy } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'vm-v150-schedules-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const dataDir = path.join(dir, 'data')
  const root = path.join(dir, 'vms')
  const folder = path.join(root, 'box')
  const vmx = path.join(folder, 'box.vmx')
  await mkdir(folder, { recursive: true })
  await writeFile(vmx, SAMPLE)
  const store = new Store({ dir: dataDir, roots: [root] })
  const vm = {
    running: false, snapshots: [], failSnapshot: false, failDelete: false, throwAfterCreate: false,
    created: [], deleted: [], calls: [],
  }
  const vmrun = new Vmrun()
  vmrun.probe = async () => ({ found: true, commands: WORKSTATION_COMMANDS.slice() })
  vmrun.run = async (args, opts) => {
    vm.calls.push({ args: [...args], opts })
    const [key, , name] = args
    if (key === 'list') {
      return { ok: true, code: 0, stdout: vm.running ? 'Total running VMs: 1\n' + vmx : 'Total running VMs: 0' }
    }
    if (key === 'listSnapshots') {
      return { ok: true, code: 0, stdout: 'Total snapshots: ' + vm.snapshots.length + '\n' + vm.snapshots.join('\n') }
    }
    if (key === 'snapshot') {
      if (vm.failSnapshot) {
        return { ok: false, code: 1, command: key, stdout: '', stderr: 'snapshot failed', category: 'snapshot' }
      }
      vm.snapshots.push(name)
      vm.created.push(name)
      if (vm.throwAfterCreate) throw new Error('simulated interruption after snapshot creation')
      return { ok: true, code: 0, stdout: '', stderr: '' }
    }
    if (key === 'deleteSnapshot') {
      if (vm.failDelete) {
        return { ok: false, code: 1, command: key, stdout: '', stderr: 'delete failed', category: 'snapshot' }
      }
      const index = vm.snapshots.indexOf(name)
      if (index < 0) {
        return { ok: false, code: 1, command: key, stdout: '', stderr: 'missing snapshot', category: 'snapshot' }
      }
      vm.snapshots.splice(index, 1)
      vm.deleted.push({ name, children: args.includes('andDeleteChildren') })
      return { ok: true, code: 0, stdout: '', stderr: '' }
    }
    return { ok: false, code: 1, command: key, stdout: '', stderr: 'unexpected command: ' + key }
  }
  const history = new History(dataDir)
  const resolvedPolicy = typeof policy === 'function' ? policy(vmx) : policy
  const inventory = new Inventory({
    store, vmrun, history, metrics: false, trashDir: path.join(dataDir, 'trash'),
    ...(resolvedPolicy === undefined ? {} : { policy: resolvedPolicy }),
  })
  const config = {}
  const permissions = { ...grants }
  const operations = createOperations({ inventory, permissions, config })
  const run = (key, body = {}, signal) => operations(key, { vm: vmx, confirm: true, ...body }, signal)
  // 每次创建一个新的 scheduler 实例，模拟轮询只依赖落盘状态，无需进程内缓存。
  const tick = now => createScheduler({ inventory, config, permissions })(now)
  return { dir, dataDir, root, folder, vmx, inventory, config, permissions, run, tick, vm, vmrun, store, history }
}

async function exists(file) {
  try {
    await stat(file)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

const scheduledRoot = dataDir => path.join(dataDir, 'scheduled')

async function findFiles(root, name) {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const output = []
  for (const entry of entries) {
    const candidate = path.join(root, entry.name)
    if (entry.isDirectory()) output.push(...await findFiles(candidate, name))
    else if (entry.isFile() && entry.name === name) output.push(candidate)
  }
  return output
}

async function onlyFile(root, name) {
  const found = await findFiles(root, name)
  assert.equal(found.length, 1, 'expected exactly one ' + name + ', found ' + found.length)
  return found[0]
}

async function stateFile(dataDir, kind) {
  // The state intent is written before the first snapshot/backup is published,
  // so before the first success there is no index to derive its directory from.
  const state = await onlyFile(scheduledRoot(dataDir), kind + '.state.json')
  const root = scheduledRoot(dataDir)
  return path.join(root, path.relative(root, state))
}

test('manageSchedule saves, edits, pauses, resumes, removes and resets backup policy without touching config', async t => {
  const { vmx, config, inventory, dataDir, run, tick } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 10, keep: 2, missedPolicy: 'once' }]
  const original = structuredClone(config)
  const overrideFile = path.join(scheduledRoot(dataDir), 'overrides.json')
  const T0 = 5_000_000

  await tick(T0)
  let info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 1)
  const firstId = info.items[0].id
  const firstFile = await scheduledFile(inventory, vmx, firstId)
  assert.equal(await readFile(firstFile, 'utf8'), SAMPLE)
  assert.equal(await exists(overrideFile), false)

  let out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'save', intervalMinutes: 3, keep: 1, missedPolicy: 'skip' })
  assert.equal(out.schedules.backup.configured, true)
  assert.equal(out.schedules.backup.overridden, true)
  assert.equal(out.schedules.backup.paused, false)
  assert.equal(out.schedules.backup.enabled, true)
  assert.equal(out.schedules.backup.intervalMinutes, 3)
  assert.equal(out.schedules.backup.keep, 1)
  assert.equal(out.schedules.backup.missedPolicy, 'skip')
  assert.deepEqual(await readJson(overrideFile), [
    { vm: vmx, kind: 'backup', intervalMinutes: 3, keep: 1, missedPolicy: 'skip', paused: false },
  ])
  assert.deepEqual(config, original)

  out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'save', intervalMinutes: 4, keep: 2 })
  assert.equal(out.schedules.backup.intervalMinutes, 4)
  assert.equal(out.schedules.backup.keep, 2)
  assert.equal(out.schedules.backup.missedPolicy, 'skip')
  assert.deepEqual(await readJson(overrideFile), [
    { vm: vmx, kind: 'backup', intervalMinutes: 4, keep: 2, missedPolicy: 'skip', paused: false },
  ])
  assert.deepEqual(config, original)

  out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'reset' })
  assert.equal(out.schedules.backup.configured, true)
  assert.equal(out.schedules.backup.overridden, false)
  assert.equal(out.schedules.backup.paused, false)
  assert.equal(out.schedules.backup.enabled, true)
  assert.equal(out.schedules.backup.intervalMinutes, 10)
  assert.equal(out.schedules.backup.keep, 2)
  assert.equal(out.schedules.backup.missedPolicy, 'once')
  assert.equal(out.schedules.backup.items.length, 1)
  assert.deepEqual(await readJson(overrideFile), [])
  assert.ok(await exists(firstFile))
  assert.equal(await readFile(firstFile, 'utf8'), SAMPLE)
  assert.deepEqual(config, original)

  out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'pause' })
  assert.equal(out.schedules.backup.paused, true)
  assert.equal(out.schedules.backup.overridden, true)
  assert.equal(out.schedules.backup.enabled, false)
  assert.equal(out.schedules.backup.skipReason, 'paused')
  assert.equal(out.schedules.backup.nextRunAt, undefined)
  assert.deepEqual(await readJson(overrideFile), [{ vm: vmx, kind: 'backup', paused: true }])

  config.schedules[0].intervalMinutes = 7
  config.schedules[0].keep = 3
  config.schedules[0].missedPolicy = 'skip'
  const edited = structuredClone(config)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.overridden, true)
  assert.equal(info.paused, true)
  assert.equal(info.enabled, false)
  assert.equal(info.skipReason, 'paused')
  assert.equal(info.intervalMinutes, 7)
  assert.equal(info.keep, 3)
  assert.equal(info.missedPolicy, 'skip')
  assert.equal(info.nextRunAt, undefined)
  await tick(T0 + 10 * 60000)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 1)
  assert.equal(info.cleanup.lastSuccessAt, T0)

  out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'resume' })
  assert.equal(out.schedules.backup.paused, false)
  assert.equal(out.schedules.backup.overridden, true)
  assert.equal(out.schedules.backup.enabled, true)
  assert.equal(out.schedules.backup.skipReason, undefined)
  assert.equal(out.schedules.backup.intervalMinutes, 7)
  assert.equal(out.schedules.backup.nextDueAt, T0 + 7 * 60000)
  assert.equal(out.schedules.backup.nextRunAt, T0 + 7 * 60000)
  assert.deepEqual(await readJson(overrideFile), [{ vm: vmx, kind: 'backup', paused: false }])

  await tick(T0 + 7 * 60000)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 2)
  assert.equal(info.paused, false)
  const secondId = info.items[0].id
  assert.notEqual(secondId, firstId)
  const secondFile = await scheduledFile(inventory, vmx, secondId)
  assert.equal(await readFile(secondFile, 'utf8'), SAMPLE)
  assert.equal(info.nextDueAt, T0 + 14 * 60000)

  out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'remove' })
  assert.equal(out.schedules.backup.configured, false)
  assert.equal(out.schedules.backup.overridden, true)
  assert.equal(out.schedules.backup.enabled, false)
  assert.equal(out.schedules.backup.skipReason, 'disabled')
  assert.equal(out.schedules.backup.nextRunAt, undefined)
  assert.equal(out.schedules.backup.items.length, 2)
  assert.deepEqual(await readJson(overrideFile), [{ vm: vmx, kind: 'backup', removed: true }])
  assert.deepEqual(config, edited)
  assert.ok(await exists(firstFile))
  assert.ok(await exists(secondFile))
  const removedAttempts = out.schedules.backup.attempts.length
  await tick(T0 + 14 * 60000)
  await tick(T0 + 100_000_000)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.configured, false)
  assert.equal(info.items.length, 2)
  assert.equal(info.attempts.length, removedAttempts)
  assert.ok(await exists(firstFile))
  assert.ok(await exists(secondFile))

  out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'reset' })
  info = out.schedules.backup
  assert.equal(info.configured, true)
  assert.equal(info.overridden, false)
  assert.equal(info.paused, false)
  assert.equal(info.enabled, true)
  assert.equal(info.skipReason, undefined)
  assert.equal(info.intervalMinutes, 7)
  assert.equal(info.keep, 3)
  assert.equal(info.missedPolicy, 'skip')
  assert.equal(info.nextDueAt, T0 + 14 * 60000)
  assert.equal(info.items.length, 2)
  assert.deepEqual(await readJson(overrideFile), [])
  assert.deepEqual(config, edited)
  assert.ok(await exists(firstFile))
  assert.ok(await exists(secondFile))
})

test('local-only snapshot overrides survive pause/resume and removal/reset without deleting snapshots or editing config', async t => {
  const { vmx, config, dataDir, run, tick, vm } = await setup(t)
  config.schedules = []
  const original = structuredClone(config)
  const overrideFile = path.join(scheduledRoot(dataDir), 'overrides.json')

  let out = await run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'save', intervalMinutes: 2, keep: 2, missedPolicy: 'once' })
  assert.equal(out.schedules.snapshot.configured, true)
  assert.equal(out.schedules.snapshot.overridden, true)
  assert.equal(out.schedules.snapshot.paused, false)
  assert.equal(out.schedules.snapshot.enabled, true)
  assert.equal(out.schedules.snapshot.intervalMinutes, 2)
  assert.equal(out.schedules.snapshot.keep, 2)
  assert.deepEqual(await readJson(overrideFile), [
    { vm: vmx, kind: 'snapshot', intervalMinutes: 2, keep: 2, missedPolicy: 'once', paused: false },
  ])
  assert.deepEqual(config, original)

  out = await run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'pause' })
  assert.equal(out.schedules.snapshot.paused, true)
  assert.equal(out.schedules.snapshot.configured, true)
  assert.equal(out.schedules.snapshot.enabled, false)
  assert.equal(out.schedules.snapshot.skipReason, 'paused')
  assert.equal(out.schedules.snapshot.intervalMinutes, 2)
  assert.equal(out.schedules.snapshot.keep, 2)
  assert.equal(out.schedules.snapshot.missedPolicy, 'once')
  assert.deepEqual(await readJson(overrideFile), [
    { vm: vmx, kind: 'snapshot', intervalMinutes: 2, keep: 2, missedPolicy: 'once', paused: true },
  ])

  out = await run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'resume' })
  assert.equal(out.schedules.snapshot.paused, false)
  assert.equal(out.schedules.snapshot.enabled, true)
  assert.deepEqual(await readJson(overrideFile), [
    { vm: vmx, kind: 'snapshot', intervalMinutes: 2, keep: 2, missedPolicy: 'once', paused: false },
  ])

  const T0 = 6_000_000
  await tick(T0)
  let info = (await run('schedules')).schedules.snapshot
  assert.equal(info.items.length, 1)
  const snapshotId = info.items[0].id
  assert.deepEqual(vm.snapshots, [snapshotId])
  assert.equal(info.cleanup.lastSuccessAt, T0)

  out = await run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'remove' })
  info = out.schedules.snapshot
  assert.equal(info.configured, false)
  assert.equal(info.overridden, false)
  assert.equal(info.enabled, false)
  assert.equal(info.skipReason, 'disabled')
  assert.equal(info.items.length, 1)
  assert.equal(info.items[0].id, snapshotId)
  assert.deepEqual(await readJson(overrideFile), [])
  assert.deepEqual(config, original)
  assert.deepEqual(vm.snapshots, [snapshotId])

  out = await run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'save', intervalMinutes: 3, missedPolicy: 'skip' })
  assert.equal(out.schedules.snapshot.configured, true)
  assert.equal(out.schedules.snapshot.overridden, true)
  assert.equal(out.schedules.snapshot.intervalMinutes, 3)
  assert.equal(out.schedules.snapshot.missedPolicy, 'skip')
  assert.equal(out.schedules.snapshot.keep, undefined)
  assert.deepEqual(await readJson(overrideFile), [
    { vm: vmx, kind: 'snapshot', intervalMinutes: 3, missedPolicy: 'skip', paused: false },
  ])

  out = await run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'reset' })
  info = out.schedules.snapshot
  assert.equal(info.configured, false)
  assert.equal(info.overridden, false)
  assert.equal(info.enabled, false)
  assert.equal(info.skipReason, 'disabled')
  assert.equal(info.items.length, 1)
  assert.equal(info.items[0].id, snapshotId)
  assert.deepEqual(await readJson(overrideFile), [])
  assert.deepEqual(config, original)
  assert.deepEqual(vm.snapshots, [snapshotId])
})

test('scheduleInfo, manageSchedule and scheduler enforce schedule, snapshot and retention grants', async t => {
  const { vmx, config, inventory, dataDir, permissions, run, tick, vm } = await setup(t)
  config.schedules = [
    { vm: vmx, kind: 'backup', intervalMinutes: 1, keep: 1, missedPolicy: 'once' },
    { vm: vmx, kind: 'snapshot', intervalMinutes: 1, keep: 1, missedPolicy: 'once' },
  ]
  const overrideFile = path.join(scheduledRoot(dataDir), 'overrides.json')

  Object.assign(permissions, { schedule: false, snapshot: true, retention: true })
  await assert.rejects(run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'pause' }), /schedule/i)
  await assert.rejects(manageSchedule(inventory, vmx, config, permissions, { scheduleKind: 'backup', scheduleAction: 'pause' }), /Requires schedule permission/)
  assert.equal(await exists(overrideFile), false)
  let all = (await run('schedules')).schedules
  for (const kind of ['backup', 'snapshot']) {
    assert.equal(all[kind].configured, true)
    assert.equal(all[kind].enabled, false)
    assert.equal(all[kind].skipReason, 'permission')
    assert.equal(all[kind].canManage, false)
    assert.equal(all[kind].nextRunAt, undefined)
    assert.equal(all[kind].keep, 1)
    assert.equal(all[kind].missedPolicy, 'once')
  }
  await tick(9_000_000)
  assert.deepEqual(vm.snapshots, [])
  assert.equal(await exists(scheduledRoot(dataDir)), false)

  Object.assign(permissions, { schedule: true, snapshot: false })
  await assert.rejects(run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'save', intervalMinutes: 2, keep: 1 }), /Requires snapshot permission/)
  await assert.rejects(run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'resume' }), /Requires snapshot permission/)
  await assert.rejects(run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'reset' }), /Requires snapshot permission/)
  await assert.rejects(run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'run' }), /Requires snapshot permission/)
  assert.equal(await exists(overrideFile), false)
  all = (await run('schedules')).schedules
  assert.equal(all.snapshot.skipReason, 'permission')
  assert.equal(all.snapshot.enabled, false)
  assert.equal(all.snapshot.canRun, false)
  assert.equal(all.snapshot.canManage, true)
  assert.equal(all.backup.enabled, true)
  assert.equal(all.backup.skipReason, undefined)

  await tick(9_000_000)
  all = (await run('schedules')).schedules
  assert.deepEqual(vm.snapshots, [])
  assert.equal(all.snapshot.items.length, 0)
  assert.equal(all.backup.items.length, 1)
  assert.equal(all.backup.enabled, true)
  assert.equal(all.backup.canRun, true)

  let out = await run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'pause' })
  assert.equal(out.schedules.snapshot.paused, true)
  assert.equal(out.schedules.snapshot.overridden, true)
  assert.deepEqual(await readJson(overrideFile), [{ vm: vmx, kind: 'snapshot', paused: true }])

  out = await run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'remove' })
  assert.equal(out.schedules.snapshot.configured, false)
  assert.equal(out.schedules.snapshot.overridden, true)
  assert.equal(out.schedules.snapshot.enabled, false)
  assert.equal(out.schedules.snapshot.skipReason, 'disabled')
  assert.deepEqual(await readJson(overrideFile), [{ vm: vmx, kind: 'snapshot', removed: true }])

  permissions.snapshot = true
  out = await run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'reset' })
  assert.equal(out.schedules.snapshot.configured, true)
  assert.equal(out.schedules.snapshot.overridden, false)
  assert.equal(out.schedules.snapshot.paused, false)
  assert.equal(out.schedules.snapshot.enabled, true)
  assert.equal(out.schedules.snapshot.canRun, true)
  assert.deepEqual(await readJson(overrideFile), [])

  Object.assign(permissions, { retention: false })
  const beforeOverride = await readFile(overrideFile, 'utf8')
  await assert.rejects(run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'save', intervalMinutes: 2, keep: 1 }), /Requires retention permission/)
  await assert.rejects(run('manageSchedule', { scheduleKind: 'snapshot', scheduleAction: 'save', intervalMinutes: 2, keep: 1 }), /Requires retention permission/)
  assert.equal(await readFile(overrideFile, 'utf8'), beforeOverride)

  out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'save', intervalMinutes: 4, missedPolicy: 'skip' })
  let backupInfo = out.schedules.backup
  assert.equal(backupInfo.intervalMinutes, 4)
  assert.equal(backupInfo.overridden, true)
  assert.equal(backupInfo.missedPolicy, 'skip')
  assert.equal(backupInfo.keep, undefined)
  assert.equal(backupInfo.retentionAllowed, false)
  assert.equal(backupInfo.cleanup.enabled, false)
  assert.equal(backupInfo.canRun, true)
  assert.equal(backupInfo.enabled, true)
  assert.equal(await exists(overrideFile), true)

  await tick(9_100_000)
  all = (await run('schedules')).schedules
  assert.equal(all.snapshot.items.length, 1)
  assert.equal(all.snapshot.keep, undefined)
  assert.equal(all.snapshot.retentionAllowed, false)
  assert.equal(all.snapshot.cleanup.enabled, false)
  assert.equal(all.snapshot.cleanup.pending, false)
  assert.equal(all.snapshot.canRun, true)
  assert.equal(all.snapshot.enabled, true)
  assert.deepEqual(vm.snapshots, [all.snapshot.items[0].id])

  await tick(9_160_000)
  all = (await run('schedules')).schedules
  assert.equal(all.snapshot.items.length, 2)
  assert.equal(vm.snapshots.length, 2)
  assert.equal(vm.deleted.length, 0)
  assert.equal(all.snapshot.cleanup.pending, false)
  assert.equal(all.snapshot.keep, undefined)
  assert.equal(all.backup.items.length, 1)
})

test('readOnlyVms and global readOnly block scheduling while schedules info explains the read-only state', async t => {
  const local = await setup(t, { policy: vmx => ({ readOnlyVms: [vmx] }) })
  local.config.schedules = [
    { vm: local.vmx, kind: 'backup', intervalMinutes: 1, keep: 1 },
    { vm: local.vmx, kind: 'snapshot', intervalMinutes: 5, keep: 1 },
  ]
  let all = (await local.run('schedules')).schedules
  for (const kind of ['backup', 'snapshot']) {
    assert.equal(all[kind].configured, true)
    assert.equal(all[kind].enabled, false)
    assert.equal(all[kind].skipReason, 'readOnly')
    assert.equal(all[kind].canManage, false)
    assert.equal(all[kind].nextRunAt, undefined)
    assert.equal(all[kind].items.length, 0)
  }
  // The catalog's operations layer enforces inventory.assertWritable first,
  // so transport callers see the localized permission error instead.
  await assert.rejects(local.run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'pause' }), /permission|权限|禁止/i)
  await assert.rejects(manageSchedule(local.inventory, local.vmx, local.config, local.permissions, { scheduleKind: 'backup', scheduleAction: 'pause' }), /Requires schedule permission/)
  await local.tick(1_000_000)
  all = (await local.run('schedules')).schedules
  assert.equal(all.backup.items.length, 0)
  assert.equal(all.snapshot.items.length, 0)
  assert.deepEqual(local.vm.snapshots, [])
  assert.equal(await exists(scheduledRoot(local.dataDir)), false)

  const global = await setup(t, { policy: { readOnly: true } })
  global.config.schedules = [
    { vm: global.vmx, kind: 'backup', intervalMinutes: 1, keep: 1 },
    { vm: global.vmx, kind: 'snapshot', intervalMinutes: 5, keep: 1 },
  ]
  all = (await global.run('schedules')).schedules
  for (const kind of ['backup', 'snapshot']) {
    assert.equal(all[kind].configured, true)
    assert.equal(all[kind].enabled, false)
    assert.equal(all[kind].skipReason, 'readOnly')
    assert.equal(all[kind].canManage, false)
    assert.equal(all[kind].nextRunAt, undefined)
    assert.equal(all[kind].items.length, 0)
  }
  await assert.rejects(global.run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'pause' }), /permission|schedule|权限|禁止/i)
  await assert.rejects(manageSchedule(global.inventory, global.vmx, global.config, global.permissions, { scheduleKind: 'backup', scheduleAction: 'pause' }), /Requires schedule permission/)
  await global.tick(1_000_000)
  all = (await global.run('schedules')).schedules
  assert.equal(all.backup.items.length, 0)
  assert.equal(all.snapshot.items.length, 0)
  assert.deepEqual(global.vm.snapshots, [])
  assert.equal(await exists(scheduledRoot(global.dataDir)), false)
})

test('manual run executes immediately, applies retention and leaves the future slot unchanged until resumed', async t => {
  const { vmx, config, inventory, run, tick, vm } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 10, keep: 1, missedPolicy: 'once' }]
  const start = Date.now()
  await tick(start)
  let info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 1)
  assert.equal(info.nextDueAt, start + 600000)
  assert.equal(info.lastSuccessAt, start)
  assert.equal(info.cleanup.lastSuccessAt, start)
  assert.equal(info.cleanup.pending, false)
  const firstId = info.items[0].id
  const firstFile = await scheduledFile(inventory, vmx, firstId)
  assert.equal(await readFile(firstFile, 'utf8'), SAMPLE)

  const manual = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'run' })
  assert.equal(manual.ok, true)
  assert.equal(manual.created, 'ok')
  assert.equal(manual.cleaned, 'ok')
  const afterManual = manual.schedules.backup
  assert.equal(afterManual.items.length, 1)
  const secondId = afterManual.items[0].id
  assert.notEqual(secondId, firstId)
  assert.equal(afterManual.nextDueAt, start + 600000)
  assert.equal(afterManual.nextRunAt, start + 600000)
  assert.ok(afterManual.lastSuccessAt >= start)
  assert.ok(afterManual.cleanup.lastSuccessAt >= start)
  assert.equal(afterManual.cleanup.pending, false)
  assert.equal(afterManual.pending, false)
  assert.equal(await exists(firstFile), false)
  const secondFile = await scheduledFile(inventory, vmx, secondId)
  assert.equal(await readFile(secondFile, 'utf8'), SAMPLE)
  assert.deepEqual((await scheduledBackups(inventory, vmx)).map(row => row.id), [secondId])

  let out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'pause' })
  assert.equal(out.schedules.backup.paused, true)
  assert.equal(out.schedules.backup.enabled, false)
  assert.equal(out.schedules.backup.skipReason, 'paused')
  assert.equal(out.schedules.backup.nextRunAt, undefined)
  const pausedAttempts = out.schedules.backup.attempts.length
  await tick(start + 600000)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 1)
  assert.equal(info.items[0].id, secondId)
  assert.equal(info.attempts.length, pausedAttempts)
  assert.ok(await exists(secondFile))
  await assert.rejects(run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'run' }), /Schedule disabled or paused/)

  out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'resume' })
  assert.equal(out.schedules.backup.paused, false)
  assert.equal(out.schedules.backup.enabled, true)
  assert.equal(out.schedules.backup.skipReason, undefined)
  assert.equal(out.schedules.backup.nextRunAt, start + 600000)
  await tick(start + 600000)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 1)
  const thirdId = info.items[0].id
  assert.notEqual(thirdId, firstId)
  assert.notEqual(thirdId, secondId)
  assert.equal(info.nextDueAt, start + 1200000)
  assert.equal(info.lastSuccessAt, start + 600000)
  assert.equal(info.cleanup.lastSuccessAt, start + 600000)
  assert.equal(info.cleanup.pending, false)
  assert.equal(await exists(secondFile), false)
  const thirdFile = await scheduledFile(inventory, vmx, thirdId)
  assert.equal(await readFile(thirdFile, 'utf8'), SAMPLE)
  assert.equal(vm.deleted.length, 0)

  config.schedules = []
  const disabledAttempts = info.attempts.length
  await tick(start + 1200000)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.configured, false)
  assert.equal(info.enabled, false)
  assert.equal(info.skipReason, 'disabled')
  assert.equal(info.items.length, 1)
  assert.equal(info.items[0].id, thirdId)
  assert.equal(info.attempts.length, disabledAttempts)
  assert.ok(await exists(thirdFile))
  await assert.rejects(run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'run' }), /Schedule disabled or paused/)
})

test('missedPolicy once merges several missed periods into one catch-up after the grace window', async t => {
  const { vmx, config, run, tick, vm } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'snapshot', intervalMinutes: 5, missedPolicy: 'once' }]
  const T0 = 10_000_000

  await tick(T0)
  let info = (await run('schedules')).schedules.snapshot
  assert.equal(info.items.length, 1)
  const first = vm.snapshots[0]
  assert.equal(info.nextDueAt, T0 + 300000)
  assert.equal(info.lastMissedAt, undefined)
  assert.equal(info.lastSkippedAt, undefined)
  assert.equal(info.missedRuns, undefined)
  assert.deepEqual(info.attempts.map(a => [a.phase, a.outcome]), [['create', 'ok']])

  const inGrace = T0 + 300000 + 59000
  await tick(inGrace)
  info = (await run('schedules')).schedules.snapshot
  assert.equal(info.items.length, 2)
  const second = vm.snapshots[1]
  assert.notEqual(second, first)
  assert.equal(info.lastMissedAt, undefined)
  assert.equal(info.lastSkippedAt, undefined)
  assert.equal(info.missedRuns, undefined)
  assert.equal(info.nextDueAt, T0 + 600000)
  assert.deepEqual(info.attempts.map(a => [a.phase, a.outcome]), [['create', 'ok'], ['create', 'ok']])

  const far = T0 + 1620000
  await tick(far)
  info = (await run('schedules')).schedules.snapshot
  assert.equal(vm.created.length, 3)
  assert.equal(vm.snapshots.length, 3)
  assert.equal(info.items.length, 3)
  const third = vm.snapshots[2]
  assert.deepEqual(info.items.map(row => row.id), [third, second, first])
  assert.equal(info.lastMissedAt, far)
  assert.equal(info.lastSkippedAt, undefined)
  assert.equal(info.missedRuns, 4)
  assert.equal(info.nextDueAt, T0 + 1800000)
  assert.equal(info.nextRunAt, T0 + 1800000)
  assert.equal(info.lastSuccessAt, far)
  assert.deepEqual(info.attempts.map(a => [a.phase, a.outcome]), [['create', 'ok'], ['create', 'ok'], ['create', 'ok']])
  assert.deepEqual(info.attempts.map(a => a.at), [far, inGrace, T0])
})

test('missedPolicy skip drops missed periods beyond grace and runs the next persisted slot', async t => {
  const { vmx, config, run, tick, vm } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'snapshot', intervalMinutes: 2, missedPolicy: 'skip' }]
  const T0 = 20_000_000

  await tick(T0)
  let info = (await run('schedules')).schedules.snapshot
  assert.equal(info.items.length, 1)
  const first = vm.snapshots[0]
  assert.equal(info.nextDueAt, T0 + 120000)

  const inGrace = T0 + 179000
  await tick(inGrace)
  info = (await run('schedules')).schedules.snapshot
  assert.equal(info.items.length, 2)
  const second = vm.snapshots[1]
  assert.equal(info.lastMissedAt, undefined)
  assert.equal(info.lastSkippedAt, undefined)
  assert.equal(info.missedRuns, undefined)
  assert.equal(info.nextDueAt, T0 + 240000)

  const skippedAt = T0 + 550000
  await tick(skippedAt)
  info = (await run('schedules')).schedules.snapshot
  assert.equal(vm.created.length, 2)
  assert.deepEqual(vm.snapshots, [first, second])
  assert.equal(info.items.length, 2)
  assert.equal(info.attempts.length, 2)
  assert.equal(info.lastSuccessAt, inGrace)
  assert.equal(info.lastMissedAt, skippedAt)
  assert.equal(info.lastSkippedAt, skippedAt)
  assert.equal(info.missedRuns, 3)
  assert.equal(info.nextDueAt, T0 + 600000)
  assert.equal(info.nextRunAt, T0 + 600000)
  assert.equal(info.enabled, true)

  const stillBefore = T0 + 570000
  await tick(stillBefore)
  info = (await run('schedules')).schedules.snapshot
  assert.equal(vm.created.length, 2)
  assert.equal(info.attempts.length, 2)
  assert.equal(info.lastMissedAt, skippedAt)
  assert.equal(info.lastSkippedAt, skippedAt)
  assert.equal(info.missedRuns, 3)
  assert.equal(info.nextDueAt, T0 + 600000)

  const nextSlot = T0 + 600000
  await tick(nextSlot)
  info = (await run('schedules')).schedules.snapshot
  assert.equal(vm.created.length, 3)
  assert.equal(info.items.length, 3)
  const third = vm.snapshots[2]
  assert.deepEqual(info.items.map(row => row.id), [third, second, first])
  assert.equal(info.lastSuccessAt, nextSlot)
  assert.equal(info.lastMissedAt, skippedAt)
  assert.equal(info.lastSkippedAt, skippedAt)
  assert.equal(info.missedRuns, 3)
  assert.equal(info.nextDueAt, T0 + 720000)
  assert.equal(info.attempts.length, 3)
  assert.equal(info.attempts[0].outcome, 'ok')
  assert.equal(info.attempts[0].at, nextSlot)
})

test('missedPolicy skip still retries a failed create after several missed periods and resumes skipping later', async t => {
  const { vmx, config, dataDir, run, tick, vm } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'snapshot', intervalMinutes: 2, missedPolicy: 'skip' }]
  const T0 = 25_000_000

  vm.failSnapshot = true
  await tick(T0)
  let info = (await run('schedules')).schedules.snapshot
  assert.equal(vm.snapshots.length, 0)
  assert.equal(info.items.length, 0)
  assert.equal(info.pending, true)
  assert.equal(info.lastFailureReason, 'snapshot')
  assert.equal(info.lastFailureAt, T0)
  assert.equal(info.consecutiveFailures, 1)
  assert.equal(info.retryAt, T0 + 120000)
  assert.equal(info.lastSuccessAt, undefined)
  assert.equal(info.lastMissedAt, undefined)
  assert.equal(info.lastSkippedAt, undefined)
  assert.equal(info.missedRuns, undefined)
  assert.deepEqual(info.attempts.map(a => [a.phase, a.outcome]), [['create', 'snapshot']])
  const pendingId = (await readJson(await stateFile(dataDir, 'snapshot'))).pending.id
  assert.match(pendingId, /^dsh-/)

  await tick(T0 + 60000)
  info = (await run('schedules')).schedules.snapshot
  assert.equal(info.pending, true)
  assert.equal(info.retryAt, T0 + 120000)
  assert.equal(info.attempts.length, 1)
  assert.equal(vm.created.length, 0)

  vm.failSnapshot = false
  const retryAt = T0 + 530000
  await tick(retryAt)
  info = (await run('schedules')).schedules.snapshot
  assert.deepEqual(vm.snapshots, [pendingId])
  assert.deepEqual(vm.created, [pendingId])
  assert.deepEqual(info.items.map(row => row.id), [pendingId])
  assert.equal(info.pending, false)
  assert.equal(info.retryAt, undefined)
  assert.equal(info.consecutiveFailures, 0)
  assert.equal(info.lastFailureReason, 'snapshot')
  assert.equal(info.lastSuccessAt, retryAt)
  assert.equal(info.lastSkippedAt, undefined)
  assert.equal(info.lastMissedAt, undefined)
  assert.equal(info.missedRuns, undefined)
  assert.equal(info.nextDueAt, T0 + 600000)
  assert.equal(info.nextRunAt, T0 + 600000)
  assert.deepEqual(info.attempts.map(a => [a.phase, a.outcome]), [['create', 'ok'], ['create', 'snapshot']])
  assert.equal(info.attempts[0].at, retryAt)

  const laterSkip = T0 + 910000
  await tick(laterSkip)
  info = (await run('schedules')).schedules.snapshot
  assert.equal(vm.created.length, 1)
  assert.equal(info.items.length, 1)
  assert.equal(info.attempts.length, 2)
  assert.equal(info.lastSkippedAt, laterSkip)
  assert.equal(info.lastMissedAt, laterSkip)
  assert.equal(info.missedRuns, 3)
  assert.equal(info.nextDueAt, T0 + 960000)
  assert.equal(info.nextRunAt, T0 + 960000)
})

test('retention cleanup survives a failed create, retries after restart and only prunes committed snapshots', async t => {
  const { vmx, config, dataDir, run, tick, vm } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'snapshot', intervalMinutes: 2, keep: 1, missedPolicy: 'once' }]
  const T0 = 30_000_000
  const T1 = T0 + 120000
  const T2 = T1 + 120000
  const T3 = T2 + 120000

  await tick(T0)
  let info = (await run('schedules')).schedules.snapshot
  assert.equal(info.items.length, 1)
  const s1 = info.items[0].id
  assert.deepEqual(vm.snapshots, [s1])
  assert.equal(info.cleanup.pending, false)
  assert.equal(info.cleanup.lastSuccessAt, T0)
  assert.equal(info.nextDueAt, T1)

  vm.failDelete = true
  await tick(T1)
  info = (await run('schedules')).schedules.snapshot
  assert.equal(info.items.length, 2)
  const s2 = info.items[0].id
  assert.notEqual(s2, s1)
  assert.deepEqual(info.items.map(row => row.id), [s2, s1])
  assert.deepEqual(vm.snapshots, [s1, s2])
  assert.equal(info.lastSuccessAt, T1)
  assert.equal(info.lastFailureReason, undefined)
  assert.equal(info.cleanup.pending, true)
  assert.equal(info.cleanup.enabled, true)
  assert.equal(info.cleanup.consecutiveFailures, 1)
  assert.equal(info.cleanup.lastFailureAt, T1)
  assert.equal(info.cleanup.lastFailureReason, 'snapshot')
  assert.equal(info.cleanup.retryAt, T2)
  assert.equal(info.cleanup.lastSuccessAt, T0)
  assert.equal(info.nextDueAt, T2)
  const persisted = await readJson(await stateFile(dataDir, 'snapshot'))
  assert.equal(persisted.cleanup.pending, true)
  assert.equal(persisted.cleanup.retryAt, T2)

  vm.failDelete = false
  vm.failSnapshot = true
  await tick(T2)
  info = (await run('schedules')).schedules.snapshot
  assert.deepEqual(vm.snapshots, [s2])
  assert.deepEqual(info.items.map(row => row.id), [s2])
  assert.equal(info.pending, true)
  assert.equal(info.lastFailureReason, 'snapshot')
  assert.equal(info.lastFailureAt, T2)
  assert.equal(info.consecutiveFailures, 1)
  assert.equal(info.retryAt, T3)
  assert.equal(info.lastSuccessAt, T1)
  assert.equal(info.nextDueAt, T2)
  assert.equal(info.nextRunAt, T3)
  assert.equal(info.cleanup.pending, false)
  assert.equal(info.cleanup.lastSuccessAt, T2)
  assert.equal(info.cleanup.lastFailureAt, T1)
  assert.equal(info.cleanup.lastFailureReason, 'snapshot')
  assert.equal(info.cleanup.consecutiveFailures, 0)
  assert.equal(info.cleanup.retryAt, undefined)
  const crashed = await readJson(await stateFile(dataDir, 'snapshot'))
  assert.match(crashed.pending.id, /^dsh-/)
  const pendingId = crashed.pending.id

  vm.failSnapshot = false
  await tick(T3)
  info = (await run('schedules')).schedules.snapshot
  assert.deepEqual(vm.snapshots, [pendingId])
  assert.deepEqual(info.items.map(row => row.id), [pendingId])
  assert.equal(info.pending, false)
  assert.equal(info.retryAt, undefined)
  assert.equal(info.consecutiveFailures, 0)
  assert.equal(info.lastSuccessAt, T3)
  assert.equal(info.nextDueAt, T0 + 480000)
  assert.equal(info.cleanup.pending, false)
  assert.equal(info.cleanup.lastSuccessAt, T3)
  assert.deepEqual(vm.created, [s1, s2, pendingId])
  assert.deepEqual(vm.deleted, [{ name: s1, children: false }, { name: s2, children: false }])
  const finalState = await readJson(await stateFile(dataDir, 'snapshot'))
  assert.equal(finalState.pending, undefined)
})

test('backup retention skips invalidated archives and only prunes usable owned backups', async t => {
  const { vmx, config, inventory, dataDir, run, tick } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 10, keep: 1, missedPolicy: 'once' }]
  const T0 = 40_000_000
  const period = 600000
  const V1 = SAMPLE
  const V2 = SAMPLE + '\n# generation 2'
  const V3 = SAMPLE + '\n# generation 3'
  const V4 = SAMPLE + '\n# generation 4'

  await tick(T0)
  let info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 1)
  const b1 = info.items[0].id
  const f1 = await scheduledFile(inventory, vmx, b1)
  const dir = path.dirname(f1)
  assert.equal(await readFile(f1, 'utf8'), V1)
  const archive1 = f1 + '.invalid'
  await rename(f1, archive1)

  await writeFile(vmx, V2)
  await tick(T0 + period)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 2)
  const b2 = info.items[0].id
  const f2 = path.join(dir, b2 + '.bak')
  assert.notEqual(b2, b1)
  assert.equal(await readFile(f2, 'utf8'), V2)
  assert.equal(await readFile(archive1, 'utf8'), V1)
  assert.equal(await scheduledFile(inventory, vmx, b1), archive1)
  let byId = Object.fromEntries(info.items.map(row => [row.id, row]))
  assert.equal(byId[b1].invalidated, true)
  assert.equal(byId[b2].invalidated, undefined)

  const guard = await backupGuard(f2)
  await writeFile(guard, 'blocked marker')
  info = (await run('schedules')).schedules.backup
  byId = Object.fromEntries(info.items.map(row => [row.id, row]))
  assert.equal(byId[b1].invalidated, true)
  assert.equal(byId[b2].invalidated, true)

  await writeFile(vmx, V3)
  await tick(T0 + 2 * period)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 3)
  const b3 = info.items[0].id
  const f3 = path.join(dir, b3 + '.bak')
  assert.equal(await readFile(f3, 'utf8'), V3)

  await writeFile(vmx, V4)
  await tick(T0 + 3 * period)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 3)
  const b4 = info.items[0].id
  const f4 = path.join(dir, b4 + '.bak')
  assert.deepEqual(info.items.map(row => row.id), [b4, b2, b1])
  byId = Object.fromEntries(info.items.map(row => [row.id, row]))
  assert.equal(byId[b4].invalidated, undefined)
  assert.equal(byId[b2].invalidated, true)
  assert.equal(byId[b1].invalidated, true)
  assert.equal(await exists(f1), false)
  assert.equal(await readFile(archive1, 'utf8'), V1)
  assert.equal(await readFile(f2, 'utf8'), V2)
  assert.equal(await readFile(guard, 'utf8'), 'blocked marker')
  assert.equal(await exists(f3), false)
  assert.equal(await readFile(f4, 'utf8'), V4)
  assert.deepEqual(await readJson(path.join(dir, 'backup.json')).then(rows => rows.map(row => row.id)), [b1, b2, b4])
  assert.deepEqual((await scheduledBackups(inventory, vmx)).map(row => row.id), [b1, b2, b4])
  assert.equal(info.cleanup.pending, false)
  assert.equal(info.cleanup.lastSuccessAt, T0 + 3 * period)
})

test('snapshot retention deletes only owned indexed snapshots and preserves manual snapshots', async t => {
  const { vmx, config, run, tick, vm } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'snapshot', intervalMinutes: 10, keep: 1, missedPolicy: 'once' }]
  const manual = ['manual', 'dsh-manual', 'dsh-22222222-2222-2222-2222-222222222222']
  vm.snapshots.push(...manual)
  const T0 = 50_000_000
  const T1 = T0 + 600000

  await tick(T0)
  let info = (await run('schedules')).schedules.snapshot
  assert.equal(info.items.length, 1)
  const s1 = info.items[0].id
  assert.deepEqual(vm.snapshots, [...manual, s1])
  assert.equal(info.cleanup.pending, false)
  assert.equal(info.cleanup.lastSuccessAt, T0)
  assert.deepEqual(vm.deleted, [])

  await tick(T1)
  info = (await run('schedules')).schedules.snapshot
  assert.equal(info.items.length, 1)
  const s2 = info.items[0].id
  assert.notEqual(s2, s1)
  assert.deepEqual(vm.snapshots, [...manual, s2])
  assert.deepEqual(vm.deleted, [{ name: s1, children: false }])
  assert.deepEqual(vm.created, [s1, s2])
  assert.deepEqual(vm.calls.filter(call => call.args[0] === 'deleteSnapshot').map(call => call.args), [['deleteSnapshot', vmx, s1]])
  assert.equal(info.cleanup.pending, false)
  assert.equal(info.cleanup.lastSuccessAt, T1)
  assert.equal(info.nextDueAt, T1 + 600000)
})

test('pending snapshot is recovered after interruption following VM creation without duplicating it', async t => {
  const { vmx, config, dataDir, run, tick, vm } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'snapshot', intervalMinutes: 2, missedPolicy: 'skip' }]
  const T0 = 60_000_000

  vm.throwAfterCreate = true
  await tick(T0)
  let info = (await run('schedules')).schedules.snapshot
  assert.equal(vm.snapshots.length, 1)
  const id = vm.snapshots[0]
  assert.match(id, /^dsh-/)
  assert.deepEqual(vm.created, [id])
  assert.equal(info.items.length, 0)
  assert.equal(info.pending, true)
  assert.equal(info.lastFailureReason, 'snapshot')
  assert.equal(info.lastFailureAt, T0)
  assert.equal(info.consecutiveFailures, 1)
  assert.equal(info.retryAt, T0 + 120000)
  assert.equal(info.lastSuccessAt, undefined)
  assert.equal(info.lastSkippedAt, undefined)
  assert.equal(info.lastMissedAt, undefined)
  assert.deepEqual(info.attempts.map(a => [a.phase, a.outcome]), [['create', 'snapshot']])
  const interrupted = await readJson(await stateFile(dataDir, 'snapshot'))
  assert.equal(interrupted.pending.id, id)

  vm.throwAfterCreate = false
  const now = T0 + 510000
  await tick(now)
  info = (await run('schedules')).schedules.snapshot
  assert.deepEqual(vm.snapshots, [id])
  assert.deepEqual(vm.created, [id])
  assert.equal(vm.deleted.length, 0)
  assert.equal(info.items.length, 1)
  assert.equal(info.items[0].id, id)
  assert.equal(info.items[0].at, now)
  assert.equal(info.pending, false)
  assert.equal(info.retryAt, undefined)
  assert.equal(info.consecutiveFailures, 0)
  assert.equal(info.lastSuccessAt, now)
  assert.equal(info.lastMissedAt, undefined)
  assert.equal(info.lastSkippedAt, undefined)
  assert.equal(info.missedRuns, undefined)
  assert.equal(info.nextDueAt, T0 + 600000)
  assert.equal(info.nextRunAt, T0 + 600000)
  assert.deepEqual(info.attempts.map(a => [a.phase, a.outcome]), [['create', 'ok'], ['create', 'snapshot']])
  assert.deepEqual(await readJson(await stateFile(dataDir, 'snapshot')).then(state => state.pending), undefined)
  assert.deepEqual(await readJson(path.join(path.dirname(await stateFile(dataDir, 'snapshot')), 'snapshot.json')).then(rows => rows.map(row => row.id)), [id])
})

test('pending snapshot already published to the index is reconciled without another VM snapshot', async t => {
  const { vmx, config, dataDir, run, tick, vm } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'snapshot', intervalMinutes: 2, missedPolicy: 'once' }]
  const T0 = 65_000_000
  const now = T0 + 120000

  await tick(T0)
  let info = (await run('schedules')).schedules.snapshot
  assert.equal(info.items.length, 1)
  const id = info.items[0].id
  assert.equal(info.nextDueAt, now)
  assert.deepEqual(vm.created, [id])
  const file = await stateFile(dataDir, 'snapshot')
  const state = await readJson(file)
  state.pending = { id, at: T0, due: T0 }
  await writeFile(file, JSON.stringify(state))

  await tick(now)
  info = (await run('schedules')).schedules.snapshot
  assert.deepEqual(vm.created, [id])
  assert.deepEqual(vm.snapshots, [id])
  assert.equal(vm.deleted.length, 0)
  assert.equal(info.items.length, 1)
  assert.equal(info.items[0].id, id)
  assert.equal(info.pending, false)
  assert.equal(info.lastSuccessAt, now)
  // The recovered attempt belongs to T0; a full interval after now (T0 + 120000)
  // advances to the slot at T0 + 240000, not to T0 + 360000.
  assert.equal(info.nextDueAt, T0 + 240000)
  assert.equal(info.nextRunAt, T0 + 240000)
  assert.deepEqual(info.attempts.map(a => [a.phase, a.outcome]), [['create', 'ok'], ['create', 'ok']])
  assert.deepEqual(info.attempts.map(a => a.at), [now, T0])
  assert.equal((await readJson(file)).pending, undefined)
})

test('pending backup on disk before index publication is published without rewriting bytes and stays protected in scheduledBackups', async t => {
  const { vmx, config, inventory, dataDir, run, tick, vm } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 2, missedPolicy: 'once' }]
  const T0 = 70_000_000
  const T1 = T0 + 120000
  const recoveredBytes = 'backup bytes written before simulated crash'

  await tick(T0)
  let info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 1)
  const b1 = info.items[0].id
  const f1 = await scheduledFile(inventory, vmx, b1)
  const dir = path.dirname(f1)
  const pendingId = 'dsh-' + randomUUID()
  const pendingFile = path.join(dir, pendingId + '.bak')
  const file = path.join(dir, 'backup.state.json')
  const state = await readJson(file)
  state.pending = { id: pendingId, at: T1, due: T1 }
  await writeFile(file, JSON.stringify(state))
  await writeFile(pendingFile, recoveredBytes)

  const protectedRows = await scheduledBackups(inventory, vmx)
  assert.deepEqual(protectedRows.map(row => row.id), [b1, pendingId])
  assert.equal(protectedRows.find(row => row.id === pendingId).file, pendingFile)
  const listCalls = vm.calls.filter(call => call.args[0] === 'list').length

  await tick(T1)
  info = (await run('schedules')).schedules.backup
  assert.equal(vm.calls.filter(call => call.args[0] === 'list').length, listCalls)
  assert.deepEqual(info.items.map(row => row.id), [pendingId, b1])
  assert.equal(info.pending, false)
  assert.equal(info.lastSuccessAt, T1)
  assert.equal(info.nextDueAt, T0 + 240000)
  assert.equal(info.nextRunAt, T0 + 240000)
  assert.equal(await readFile(pendingFile, 'utf8'), recoveredBytes)
  assert.equal(await readFile(f1, 'utf8'), SAMPLE)
  assert.equal(await scheduledFile(inventory, vmx, pendingId), pendingFile)
  assert.deepEqual((await scheduledBackups(inventory, vmx)).map(row => row.id), [b1, pendingId])
  assert.deepEqual(await readJson(path.join(dir, 'backup.json')).then(rows => rows.map(row => row.id)), [b1, pendingId])
  assert.equal((await readJson(file)).pending, undefined)
})

test('new scheduler resumes persisted next due time, local overrides and retention after restart', async t => {
  const { vmx, config, inventory, run, tick } = await setup(t)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 10, keep: 2, missedPolicy: 'once' }]
  const original = structuredClone(config)
  const T0 = 80_000_000
  const V1 = SAMPLE + '\n# after restart'
  const V2 = SAMPLE + '\n# after resume'

  let out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'save', intervalMinutes: 3, keep: 2, missedPolicy: 'skip' })
  assert.equal(out.schedules.backup.intervalMinutes, 3)
  assert.equal(out.schedules.backup.keep, 2)
  assert.equal(out.schedules.backup.missedPolicy, 'skip')
  assert.equal(out.schedules.backup.overridden, true)
  assert.deepEqual(config, original)

  await tick(T0)
  let info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 1)
  const b1 = info.items[0].id
  const f1 = await scheduledFile(inventory, vmx, b1)
  assert.equal(await readFile(f1, 'utf8'), SAMPLE)
  assert.equal(info.nextDueAt, T0 + 180000)
  assert.equal(info.lastSuccessAt, T0)
  assert.equal(info.cleanup.pending, false)

  await writeFile(vmx, V1)
  await tick(T0 + 120000)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 1)
  assert.equal(info.items[0].id, b1)
  assert.equal(info.nextDueAt, T0 + 180000)
  assert.equal(await readFile(f1, 'utf8'), SAMPLE)

  await tick(T0 + 180000)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 2)
  const b2 = info.items[0].id
  assert.notEqual(b2, b1)
  const f2 = await scheduledFile(inventory, vmx, b2)
  assert.equal(await readFile(f1, 'utf8'), SAMPLE)
  assert.equal(await readFile(f2, 'utf8'), V1)
  assert.equal(info.nextDueAt, T0 + 360000)
  assert.equal(info.lastSuccessAt, T0 + 180000)
  assert.equal(info.cleanup.pending, false)
  assert.equal(info.items[1].id, b1)

  out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'pause' })
  assert.equal(out.schedules.backup.paused, true)
  await tick(T0 + 360000)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.paused, true)
  assert.equal(info.enabled, false)
  assert.equal(info.items.length, 2)
  assert.equal(info.nextRunAt, undefined)

  out = await run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'resume' })
  assert.equal(out.schedules.backup.paused, false)
  assert.equal(out.schedules.backup.enabled, true)
  assert.equal(out.schedules.backup.nextRunAt, T0 + 360000)
  await writeFile(vmx, V2)
  await tick(T0 + 360000)
  info = (await run('schedules')).schedules.backup
  assert.equal(info.items.length, 2)
  const b3 = info.items[0].id
  assert.notEqual(b3, b2)
  assert.equal(info.items[1].id, b2)
  const f3 = await scheduledFile(inventory, vmx, b3)
  assert.equal(await exists(f1), false)
  assert.equal(await readFile(f2, 'utf8'), V1)
  assert.equal(await readFile(f3, 'utf8'), V2)
  assert.equal(info.nextDueAt, T0 + 540000)
  assert.equal(info.lastSuccessAt, T0 + 360000)
  assert.equal(info.cleanup.pending, false)
  assert.equal(info.cleanup.lastSuccessAt, T0 + 360000)
  assert.deepEqual(config, original)
})

test('corrupted schedule indexes report storage info for the UI without poisoning the other schedule', async t => {
  const { vmx, config, inventory, run, tick, vm } = await setup(t)
  config.schedules = [
    { vm: vmx, kind: 'backup', intervalMinutes: 5, keep: 2, missedPolicy: 'once' },
    { vm: vmx, kind: 'snapshot', intervalMinutes: 5, keep: 2, missedPolicy: 'once' },
  ]
  const T0 = 90_000_000
  await tick(T0)
  let all = (await run('schedules')).schedules
  assert.equal(all.backup.items.length, 1)
  assert.equal(all.snapshot.items.length, 1)
  const b1 = all.backup.items[0].id
  const s1 = all.snapshot.items[0].id
  assert.deepEqual(vm.snapshots, [s1])
  const backupFile = await scheduledFile(inventory, vmx, b1)
  assert.equal(await readFile(backupFile, 'utf8'), SAMPLE)
  const dir = path.dirname(backupFile)
  const backupIndex = path.join(dir, 'backup.json')
  const snapshotIndex = path.join(dir, 'snapshot.json')
  const badBackup = '{ not-json'
  await writeFile(backupIndex, badBackup)

  all = (await run('schedules')).schedules
  assert.equal(all.backup.configured, true)
  assert.equal(all.backup.enabled, false)
  assert.equal(all.backup.skipReason, 'storage')
  assert.equal(all.backup.canRun, false)
  assert.equal(all.backup.items.length, 0)
  assert.equal(all.backup.nextRunAt, undefined)
  assert.equal(all.snapshot.skipReason, undefined)
  assert.equal(all.snapshot.enabled, true)
  assert.equal(all.snapshot.canRun, true)
  assert.equal(all.snapshot.items.length, 1)
  assert.equal(all.snapshot.items[0].id, s1)
  assert.equal(all.snapshot.nextDueAt, T0 + 300000)
  // A corrupt index surfaces the JSON parse failure from records(); either way
  // the manual run must reject rather than report success.
  await assert.rejects(run('manageSchedule', { scheduleKind: 'backup', scheduleAction: 'run' }), /JSON|Invalid schedule index/)

  const badSnapshot = JSON.stringify([{ id: '../not-owned', at: 1 }])
  await writeFile(snapshotIndex, badSnapshot)
  all = (await run('schedules')).schedules
  for (const kind of ['backup', 'snapshot']) {
    assert.equal(all[kind].configured, true)
    assert.equal(all[kind].enabled, false)
    assert.equal(all[kind].skipReason, 'storage')
    assert.equal(all[kind].canRun, false)
    assert.equal(all[kind].items.length, 0)
    assert.equal(all[kind].nextRunAt, undefined)
  }
  assert.equal(await readFile(backupIndex, 'utf8'), badBackup)
  assert.equal(await readFile(snapshotIndex, 'utf8'), badSnapshot)
  assert.equal(await readFile(backupFile, 'utf8'), SAMPLE)
  assert.deepEqual(vm.snapshots, [s1])
  assert.equal(vm.deleted.length, 0)
})
