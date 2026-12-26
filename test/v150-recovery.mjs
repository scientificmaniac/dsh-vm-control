import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Inventory } from '../lib/inventory.js'
import { Store } from '../lib/store.js'
import { Vmrun, WORKSTATION_COMMANDS } from '../lib/vmrun.js'
import { readVmx, writeVmx } from '../lib/vmx.js'
import { scopes } from '../lib/catalog.js'
import { createOperations } from '../lib/operations.js'
import { History } from '../lib/history.js'
import { backupInfo, protectDiskBackups, reviewBackups } from '../lib/recovery.js'
import { backupGuard, blockedBackup, inspect, replaceFile } from '../lib/files.js'
import { changeDisk } from '../lib/disks.js'
import { createScheduler, scheduledBackups } from '../lib/schedules.js'

const sample = ['displayName = "My VM"', 'guestOS = "ubuntu-64"', 'numvcpus = "2"', 'memsize = "512"',
  'scsi0:0.fileName = "base.vmdk"', 'sharedFolder0.guestName = "demo"', 'sharedFolder0.hostPath = "lab"'].join('\n')
const permissions = Object.fromEntries(scopes.map(scope => [scope, true]))
const diskArgs = { device: 'scsi0:1', diskName: 'data.vmdk', diskAdapter: 'lsilogic', capacityGB: 1 }
const defaultArchiveName = /^box\.vmx\.dsh-vm-control\.bak\.\d{13}-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.invalid$/
const TRAP = 'fixture: transient stop failure after guard creation'

async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'vm-v150-recovery-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const dataDir = path.join(dir, 'data')
  const root = path.join(dir, 'vms')
  const folder = path.join(root, 'box')
  const vmx = path.join(folder, 'box.vmx')
  await mkdir(folder, { recursive: true })
  await writeFile(vmx, sample)
  const store = new Store({ dir: dataDir, roots: [root] })
  const vmrun = new Vmrun()
  const state = { running: false, tools: 'running', ip: '127.0.0.1', unsupported: '' }
  vmrun.probe = async () => ({ found: true, commands: WORKSTATION_COMMANDS.filter(k => k !== state.unsupported) })
  vmrun.run = async (args) => {
    const [key] = args
    return { ok: true, code: 0, stdout: {
      list: state.running ? 'Total running VMs: 1\n' + vmx : 'Total running VMs: 0', getGuestIPAddress: state.ip, checkToolsState: state.tools, listSnapshots: 'Total snapshots: 1\nbase',
      listPortForwardings: '', readVariable: '',
    }[key] ?? '' }
  }
  const history = new History(dataDir)
  const opts = { store, vmrun, history, metrics: false, trashDir: path.join(dataDir, 'trash') }
  const inventory = new Inventory(opts)
  const config = { exchangeRoot: dir }
  const operations = createOperations({ inventory, permissions, config })
  const run = (key, body = {}, signal) => operations(key, { vm: vmx, confirm: true, ...body }, signal)
  return { dir, dataDir, root, vmx, folder, state, run, inventory, history, config }
}

async function attachManagedDisk(f, bytes = 'data-disk-fixture') {
  const created = await changeDisk(f.inventory, f.vmx, 'createDisk', diskArgs, {}, 'fixture', async (_, argv) => {
    await writeFile(argv.at(-1), bytes)
    return { code: 0 }
  })
  assert.equal(created.ok, true)
  const diskFile = path.join(f.folder, 'data.vmdk')
  const registry = path.join(f.dataDir, 'managed-disks')
  const names = await readdir(registry)
  assert.equal(names.length, 1)
  const { identity } = JSON.parse(await readFile(path.join(registry, names[0]), 'utf8'))
  const diskStat = await lstat(diskFile, { bigint: true })
  assert.equal(identity, [diskStat.dev, diskStat.ino, diskStat.birthtimeNs].join('/'))
  return { created, diskFile, identity, bytes: Buffer.from(bytes), registry }
}

function schedulerFor(f, keep) {
  f.config.schedules = [{ vm: f.vmx, kind: 'backup', intervalMinutes: 2, keep }]
  return createScheduler({ inventory: f.inventory, config: f.config, permissions: { schedule: true, retention: true } })
}

async function scheduleItems(f) {
  return (await f.run('schedules')).schedules.backup.items
}

async function listTree(root) {
  const out = []
  async function walk(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else out.push(full)
    }
  }
  await walk(root)
  return out.sort()
}

const guardsUnder = async root => (await listTree(root)).filter(file => file.endsWith('.blocked'))

async function digestTree(root) {
  const map = new Map()
  for (const file of await listTree(root)) {
    map.set(path.relative(root, file), createHash('sha256').update(await readFile(file)).digest('hex'))
  }
  return map
}

function rowKey(row) {
  return [row.backupId ?? null, row.file, row.status, row.invalidated ?? null, row.restorable ?? null,
    row.archive ?? null, (row.missingDisks ?? []).join('|')]
}

// Throw only once, after writeVmx has detached the disk and guards have been written.
// The rollback's own requireStopped call passes through this one-shot trap.
function trapBeforeUnlink(f, expectedVmx) {
  const original = f.inventory.requireStopped
  const state = { tripped: false, folderGuardsAtTrip: [], scheduledGuardsAtTrip: [] }
  f.inventory.requireStopped = async function (target, signal) {
    if (!state.tripped && target === f.vmx) {
      const current = await readFile(f.vmx).catch(() => null)
      if (!current || !current.equals(expectedVmx)) {
        state.tripped = true
        state.folderGuardsAtTrip = (await readdir(f.folder)).filter(name => name.endsWith('.blocked')).sort()
        state.scheduledGuardsAtTrip = (await guardsUnder(path.join(f.dataDir, 'scheduled'))).map(file => path.basename(file)).sort()
        throw new Error(TRAP)
      }
    }
    return original.call(this, target, signal)
  }
  return {
    state,
    restore() { f.inventory.requireStopped = original },
  }
}

test('guard is bound to backup generation: guarded default and scheduled backups stay invalid after the disk path returns', async t => {
  const f = await setup(t)
  await writeFile(path.join(f.folder, 'base.vmdk'), 'base-fixture')
  const tick = schedulerFor(f, 5)
  const start = Date.now()
  await tick(start)
  const disk = await attachManagedDisk(f)
  const referencingBytes = await readFile(f.vmx)
  assert.match(referencingBytes.toString('latin1'), /scsi0:1\.fileName = "data\.vmdk"/i)
  await writeVmx(f.vmx, { memsize: '1024' })
  await tick(start + 120000)
  const scheduled = await scheduledBackups(f.inventory, f.vmx)
  assert.equal(scheduled.length, 2)
  const [nonReferencing, referencing] = scheduled
  const defaultFile = f.vmx + '.dsh-vm-control.bak'
  const defaultBytes = await readFile(defaultFile)
  const nonReferencingBytes = await readFile(nonReferencing.file)
  const referencingBackupBytes = await readFile(referencing.file)
  assert.match(defaultBytes.toString('latin1'), /data\.vmdk/i)
  assert.match(referencingBackupBytes.toString('latin1'), /data\.vmdk/i)
  assert.doesNotMatch(nonReferencingBytes.toString('latin1'), /data\.vmdk/i)

  const guards = []
  await protectDiskBackups(f.inventory, f.vmx, disk.diskFile, disk.identity, guards)
  const defaultGuard = await backupGuard(defaultFile)
  const referencingGuard = await backupGuard(referencing.file)
  assert.deepEqual(guards.slice().sort(), [defaultGuard, referencingGuard].sort())
  for (const [guard, owner] of [[defaultGuard, defaultFile], [referencingGuard, referencing.file]]) {
    assert.equal(path.dirname(guard), path.dirname(owner))
    assert.equal(guard.startsWith(owner + '.'), true)
    assert.match(path.basename(guard), /\.bak\.[0-9a-f]{32}\.blocked$/)
    assert.ok((await inspect(guard))?.isFile())
    assert.deepEqual(JSON.parse(await readFile(guard, 'utf8')), { disk: 'data.vmdk', identity: disk.identity })
  }
  assert.equal(await inspect(await backupGuard(nonReferencing.file)), undefined)
  assert.equal(await blockedBackup(defaultFile), true)
  assert.equal(await blockedBackup(referencing.file), true)
  assert.equal(await blockedBackup(nonReferencing.file), false)
  assert.deepEqual(await guardsUnder(f.folder), [defaultGuard].sort())

  const defaultInfo = await backupInfo(f.vmx)
  assert.equal(defaultInfo.available, true)
  assert.equal(defaultInfo.invalidated, true)
  assert.equal(defaultInfo.restorable, false)
  assert.deepEqual(defaultInfo.missingDisks, [])
  const busyScheduled = await backupInfo(f.vmx, false, referencing.file)
  assert.equal(busyScheduled.invalidated, true)
  assert.equal(busyScheduled.restorable, false)
  assert.deepEqual(busyScheduled.missingDisks, [])
  const freeScheduled = await backupInfo(f.vmx, false, nonReferencing.file)
  assert.equal(freeScheduled.invalidated, false)
  assert.equal(freeScheduled.restorable, true)
  assert.equal((await f.run('backup')).invalidated, true)
  assert.equal((await f.run('backup', { backupId: referencing.id })).restorable, false)
  const scheduledRows = await scheduleItems(f)
  assert.equal(scheduledRows.find(item => item.id === referencing.id).invalidated, true)
  assert.equal(scheduledRows.find(item => item.id === nonReferencing.id).invalidated, undefined)
  await assert.rejects(f.run('restoreBackup'), /invalidated/)
  await assert.rejects(f.run('restoreBackup', { backupId: referencing.id }), /invalidated/)
  assert.equal((await readdir(f.folder)).some(name => name.includes('.before-restore-')), false)

  // The disk disappears and later reappears at the same pathname with the same bytes.
  await unlink(disk.diskFile)
  const missing = await backupInfo(f.vmx)
  assert.equal(missing.invalidated, true)
  assert.equal(missing.restorable, false)
  assert.deepEqual(missing.missingDisks, ['data.vmdk'])
  await writeFile(disk.diskFile, await readFile(disk.diskFile).catch(() => disk.bytes))
  assert.deepEqual(await readFile(disk.diskFile), disk.bytes)
  const returned = await backupInfo(f.vmx)
  assert.equal(returned.available, true)
  assert.equal(returned.invalidated, true)
  assert.equal(returned.restorable, false)
  assert.deepEqual(returned.missingDisks, [])
  const returnedScheduled = await backupInfo(f.vmx, false, referencing.file)
  assert.equal(returnedScheduled.invalidated, true)
  assert.equal(returnedScheduled.restorable, false)
  assert.deepEqual(returnedScheduled.missingDisks, [])
  assert.equal((await backupInfo(f.vmx, false, nonReferencing.file)).restorable, true)
  await assert.rejects(backupInfo(f.vmx, true), /invalidated/)
  await assert.rejects(backupInfo(f.vmx, true, referencing.file), /invalidated/)
  await assert.rejects(f.run('restoreBackup'), /invalidated/)
  await assert.rejects(f.run('restoreBackup', { backupId: referencing.id }), /invalidated/)
  assert.equal(await backupGuard(defaultFile), defaultGuard)
  assert.equal(await backupGuard(referencing.file), referencingGuard)
  assert.ok(await readFile(defaultGuard))
  assert.ok(await readFile(referencingGuard))
  assert.deepEqual(await readFile(defaultFile), defaultBytes)
  assert.deepEqual(await readFile(referencing.file), referencingBackupBytes)
  assert.deepEqual(await readFile(nonReferencing.file), nonReferencingBytes)
  assert.equal((await readFile(f.vmx)).toString('latin1').includes('memsize = "1024"'), true)
})

test('same pathname and identical bytes in a new backup file are a new generation and ignore the stale guard', async t => {
  const f = await setup(t)
  await writeFile(path.join(f.folder, 'base.vmdk'), 'base-fixture')
  const disk = await attachManagedDisk(f)
  await writeVmx(f.vmx, { memsize: '1024' })
  const defaultFile = f.vmx + '.dsh-vm-control.bak'
  const oldBytes = await readFile(defaultFile)
  assert.match(oldBytes.toString('latin1'), /memsize = "512"/)
  assert.match(oldBytes.toString('latin1'), /data\.vmdk/i)
  const oldStat = await lstat(defaultFile, { bigint: true })
  const oldGuard = await backupGuard(defaultFile)
  const guards = []
  await protectDiskBackups(f.inventory, f.vmx, disk.diskFile, disk.identity, guards)
  assert.deepEqual(guards, [oldGuard])
  assert.equal(await blockedBackup(defaultFile), true)

  // A new backup at the very same pathname with byte-for-byte identical content.
  // The previous generation's marker is deliberately left in place.
  await replaceFile(defaultFile, oldBytes)
  assert.deepEqual(await readFile(defaultFile), oldBytes)
  const newStat = await lstat(defaultFile, { bigint: true })
  const newGuard = await backupGuard(defaultFile)
  assert.notEqual(newGuard, oldGuard)
  assert.notEqual(newStat.ino, oldStat.ino)
  assert.ok(await inspect(oldGuard), 'stale guard file still exists')
  assert.equal(await inspect(newGuard), undefined)
  assert.equal(await blockedBackup(defaultFile), false)

  const info = await backupInfo(f.vmx)
  assert.equal(info.available, true)
  assert.equal(info.invalidated, false)
  assert.equal(info.restorable, true)
  assert.deepEqual(info.missingDisks, [])
  const preview = await f.run('backup')
  assert.equal(preview.invalidated, false)
  assert.equal(preview.restorable, true)
  const restored = await f.run('restoreBackup')
  assert.equal(restored.restored, true)
  assert.equal(restored.invalidated, false)
  assert.deepEqual(await readFile(f.vmx), oldBytes)
  assert.equal((await readVmx(f.vmx)).info.memoryMB, 512)
  assert.deepEqual(await readFile(defaultFile), oldBytes)
  assert.ok(await inspect(oldGuard), 'stale guard only covers the old file identity')
  assert.equal(await blockedBackup(defaultFile), false)
  assert.deepEqual(await readFile(disk.diskFile), disk.bytes)
})

test('reviewBackups apply archives guarded backups exactly once without losing bytes and keeps archives visible', async t => {
  const f = await setup(t)
  await writeFile(path.join(f.folder, 'base.vmdk'), 'base-fixture')
  const tick = schedulerFor(f, 5)
  const start = Date.now()
  await tick(start)
  const disk = await attachManagedDisk(f)
  await tick(start + 120000)
  const scheduled = await scheduledBackups(f.inventory, f.vmx)
  assert.equal(scheduled.length, 2)
  const [untouched, guardedScheduled] = scheduled
  await writeVmx(f.vmx, { memsize: '1024' })
  const defaultFile = f.vmx + '.dsh-vm-control.bak'
  const scheduledDir = path.dirname(guardedScheduled.file)
  const before = {
    default: await readFile(defaultFile),
    untouched: await readFile(untouched.file),
    scheduled: await readFile(guardedScheduled.file),
  }
  const defaultGuard = await backupGuard(defaultFile)
  const scheduledGuard = await backupGuard(guardedScheduled.file)
  const guards = []
  await protectDiskBackups(f.inventory, f.vmx, disk.diskFile, disk.identity, guards)
  assert.deepEqual(guards.slice().sort(), [defaultGuard, scheduledGuard].sort())
  assert.ok(await readFile(defaultGuard))
  assert.ok(await readFile(scheduledGuard))
  assert.equal(await inspect(await backupGuard(untouched.file)), undefined)

  // Hash only backup data files; markers and schedule metadata are not backup bytes.
  const backupHashes = async () => {
    const names = []
    for (const file of [...await listTree(f.folder), ...await listTree(scheduledDir)]) {
      const name = path.basename(file)
      const base = path.basename(defaultFile)
      const isDefault = name === base || (name.startsWith(base + '.') && name.endsWith('.invalid'))
      const isScheduled = /\.bak(?:\.invalid)?$/.test(name)
      if (isDefault || isScheduled) {
        names.push(createHash('sha256').update(await readFile(file)).digest('hex'))
      }
    }
    return names.sort()
  }
  const hashesBefore = await backupHashes()
  assert.equal(hashesBefore.length, 3)

  const first = await reviewBackups(f.inventory, f.vmx, { apply: true })
  assert.equal(first.ok, true)
  assert.equal(first.archived, 2)
  assert.equal(first.archivePaths.length, 2)
  assert.equal(first.backups.length, 3)
  const rowDefault = first.backups.find(row => row.file === defaultFile && row.backupId === undefined)
  const rowScheduled = first.backups.find(row => row.backupId === guardedScheduled.id)
  const rowUntouched = first.backups.find(row => row.backupId === untouched.id)
  assert.ok(rowDefault && rowScheduled && rowUntouched)
  assert.equal(rowDefault.status, 'invalidated')
  assert.equal(rowDefault.invalidated, true)
  assert.equal(rowDefault.restorable, false)
  assert.deepEqual(rowDefault.missingDisks, [])
  assert.match(path.basename(rowDefault.archive), defaultArchiveName)
  assert.equal(rowDefault.archive, first.archivePaths[0])
  assert.equal(rowScheduled.status, 'invalidated')
  assert.equal(rowScheduled.invalidated, true)
  assert.equal(rowScheduled.restorable, false)
  assert.deepEqual(rowScheduled.missingDisks, [])
  assert.equal(rowScheduled.archive, guardedScheduled.file + '.invalid')
  assert.equal(rowScheduled.archive, first.archivePaths[1])
  assert.equal(rowUntouched.status, 'valid')
  assert.equal(rowUntouched.invalidated, false)
  assert.equal(rowUntouched.restorable, true)
  assert.equal(rowUntouched.archive, undefined)

  // Bytes are moved, never dropped or rewritten; the unrelated backup stays in place.
  assert.equal(await inspect(defaultFile), undefined)
  assert.equal(await inspect(guardedScheduled.file), undefined)
  assert.deepEqual(await readFile(rowDefault.archive), before.default)
  assert.deepEqual(await readFile(rowScheduled.archive), before.scheduled)
  assert.deepEqual(await readFile(untouched.file), before.untouched)
  assert.equal(rowDefault.archive.startsWith(defaultFile + '.'), true)
  assert.deepEqual(await backupHashes(), hashesBefore)
  assert.equal(await inspect(defaultGuard), undefined)
  assert.equal(await inspect(scheduledGuard), undefined)
  assert.deepEqual(await guardsUnder(f.folder), [])
  assert.deepEqual(await guardsUnder(scheduledDir), [])
  assert.deepEqual(await readFile(rowDefault.archive), before.default)
  const folderAfterFirst = await digestTree(f.folder)
  const scheduledAfterFirst = await digestTree(scheduledDir)

  // A second apply must not archive again, touch bytes, or hide archived rows.
  const second = await reviewBackups(f.inventory, f.vmx, { apply: true })
  assert.equal(second.ok, true)
  assert.equal(second.archived, 0)
  assert.deepEqual(second.archivePaths, [])
  assert.deepEqual(second.backups.map(rowKey), first.backups.map(rowKey))
  assert.deepEqual(await digestTree(f.folder), folderAfterFirst)
  assert.deepEqual(await digestTree(scheduledDir), scheduledAfterFirst)
  for (const row of second.backups.filter(item => item.archive)) {
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.ok(await readFile(row.archive))
  }

  const readOnly = await reviewBackups(f.inventory, f.vmx)
  assert.equal(readOnly.ok, true)
  assert.equal(readOnly.archived, 0)
  assert.deepEqual(readOnly.archivePaths, [])
  assert.deepEqual(readOnly.backups.map(rowKey), first.backups.map(rowKey))
  const visited = await f.run('inspectBackups')
  assert.equal(visited.ok, true)
  assert.equal(visited.archived, 0)
  assert.deepEqual(visited.backups.map(rowKey), first.backups.map(rowKey))
  assert.deepEqual(await digestTree(f.folder), folderAfterFirst)
  assert.deepEqual(await digestTree(scheduledDir), scheduledAfterFirst)

  await assert.rejects(f.run('restoreBackup'), /invalidated/)
  await assert.rejects(f.run('restoreBackup', { backupId: guardedScheduled.id }), /invalidated/)
  await assert.rejects(backupInfo(f.vmx, true, rowDefault.archive), /invalidated/)
  assert.equal((await readFile(f.vmx)).toString('latin1').includes('memsize = "1024"'), true)
  assert.equal((await readdir(f.folder)).some(name => name.includes('.before-restore-')), false)
  assert.deepEqual(await digestTree(f.folder), folderAfterFirst)
  assert.deepEqual(await digestTree(scheduledDir), scheduledAfterFirst)

  // Recreating the disk pathname does not revive either archive.
  await unlink(disk.diskFile)
  const whileMissing = await f.run('inspectBackups')
  for (const row of whileMissing.backups.filter(item => item.archive)) {
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, ['data.vmdk'])
  }
  await writeFile(disk.diskFile, disk.bytes)
  const afterReturn = await f.run('inspectBackups')
  assert.equal(afterReturn.ok, true)
  assert.equal(afterReturn.archived, 0)
  for (const archive of [rowDefault.archive, rowScheduled.archive]) {
    const row = afterReturn.backups.find(item => item.archive === archive)
    assert.ok(row)
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, [])
  }
  assert.equal(afterReturn.backups.find(item => item.backupId === untouched.id).restorable, true)
  await assert.rejects(f.run('restoreBackup'), /invalidated/)
  await assert.rejects(f.run('restoreBackup', { backupId: guardedScheduled.id }), /invalidated/)
  assert.deepEqual(await readFile(rowDefault.archive), before.default)
  assert.deepEqual(await readFile(rowScheduled.archive), before.scheduled)
  assert.deepEqual(await readFile(untouched.file), before.untouched)
})

test('deleteDisk archives only backups referencing the removed disk, clears guards, removes the old default backup, and leaves non-referencing and new backups valid', async t => {
  const f = await setup(t)
  await writeFile(path.join(f.folder, 'base.vmdk'), 'base-fixture')
  const tick = schedulerFor(f, 5)
  const start = Date.now()
  await tick(start)
  const disk = await attachManagedDisk(f)
  const beforeAttachEdit = await readFile(f.vmx)
  assert.match(beforeAttachEdit.toString('latin1'), /data\.vmdk/i)
  await tick(start + 120000)
  await writeVmx(f.vmx, { memsize: '1024' })
  const defaultFile = f.vmx + '.dsh-vm-control.bak'
  const oldDefaultBytes = await readFile(defaultFile)
  assert.deepEqual(oldDefaultBytes, beforeAttachEdit)
  await tick(start + 240000)
  const scheduled = await scheduledBackups(f.inventory, f.vmx)
  assert.equal(scheduled.length, 3)
  const [baseOnly, firstReferencing, secondReferencing] = scheduled
  const baseOnlyBytes = await readFile(baseOnly.file)
  const firstReferencingBytes = await readFile(firstReferencing.file)
  const secondReferencingBytes = await readFile(secondReferencing.file)
  assert.doesNotMatch(baseOnlyBytes.toString('latin1'), /data\.vmdk/i)
  assert.match(firstReferencingBytes.toString('latin1'), /data\.vmdk/i)
  assert.match(secondReferencingBytes.toString('latin1'), /data\.vmdk/i)
  assert.match(secondReferencingBytes.toString('latin1'), /memsize = "1024"/)
  const expectedBeforeDelete = await readFile(f.vmx)
  assert.equal(expectedBeforeDelete.equals(oldDefaultBytes), false)
  assert.deepEqual(await readFile(defaultFile), oldDefaultBytes)
  await writeFile(path.join(f.folder, 'box.vmsd'), 'snapshot0.displayName = "base"\nsnapshot0.disk0.fileName = "base.vmdk"')

  const removed = await f.run('deleteDisk', diskArgs)
  assert.equal(removed.ok, true)
  assert.equal(removed.deleted, true)
  assert.equal(removed.backupStatus, 'invalidated')
  assert.equal(removed.previousBackupPath, undefined)
  assert.equal(removed.backups.length, 3)
  const [removedDefault, removedFirst, removedSecond] = removed.backups
  assert.equal(removedDefault.archive, removed.backupPath)
  assert.equal(removedDefault.backupId, undefined)
  assert.match(path.basename(removedDefault.archive), defaultArchiveName)
  assert.equal(removedFirst.backupId, firstReferencing.id)
  assert.equal(removedFirst.archive, firstReferencing.file + '.invalid')
  assert.equal(removedSecond.backupId, secondReferencing.id)
  assert.equal(removedSecond.archive, secondReferencing.file + '.invalid')
  for (const row of removed.backups) {
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, ['data.vmdk'])
  }
  assert.equal(await inspect(disk.diskFile), undefined)
  // The archived default backup is the generation written by this deletion;
  // the older default copy kept for rollback is cleaned up after success.
  assert.deepEqual(await readFile(removedDefault.archive), expectedBeforeDelete)
  assert.deepEqual(await readFile(removedFirst.archive), firstReferencingBytes)
  assert.deepEqual(await readFile(removedSecond.archive), secondReferencingBytes)
  assert.equal(await inspect(defaultFile), undefined)
  assert.equal(await inspect(firstReferencing.file), undefined)
  assert.equal(await inspect(secondReferencing.file), undefined)
  const folderNames = await readdir(f.folder)
  assert.equal(folderNames.some(name => name.includes('.before-delete-')), false)
  assert.deepEqual(await guardsUnder(f.folder), [])
  assert.deepEqual(await guardsUnder(path.dirname(baseOnly.file)), [])
  const detachedVmx = await readFile(f.vmx)
  assert.doesNotMatch(detachedVmx.toString('latin1'), /data\.vmdk/i)
  assert.equal((await readVmx(f.vmx)).info.memoryMB, 1024)

  // The non-referencing scheduled backup was neither guarded nor archived.
  assert.deepEqual(await readFile(baseOnly.file), baseOnlyBytes)
  assert.equal(await inspect(baseOnly.file + '.invalid'), undefined)
  const reviewed = await f.run('inspectBackups')
  assert.equal(reviewed.ok, true)
  assert.equal(reviewed.archived, 0)
  for (const archive of [removedDefault.archive, removedFirst.archive, removedSecond.archive]) {
    const row = reviewed.backups.find(item => item.archive === archive)
    assert.ok(row)
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, ['data.vmdk'])
  }
  const untouchedRow = reviewed.backups.find(row => row.backupId === baseOnly.id)
  assert.equal(untouchedRow.status, 'valid')
  assert.equal(untouchedRow.invalidated, false)
  assert.equal(untouchedRow.restorable, true)
  assert.equal(untouchedRow.archive, undefined)
  assert.deepEqual(untouchedRow.missingDisks, [])
  const rowsAfterDelete = await scheduleItems(f)
  assert.equal(rowsAfterDelete.find(item => item.id === baseOnly.id).invalidated, undefined)
  assert.equal(rowsAfterDelete.find(item => item.id === firstReferencing.id).invalidated, true)
  assert.equal(rowsAfterDelete.find(item => item.id === secondReferencing.id).invalidated, true)
  await assert.rejects(f.run('restoreBackup'), /missing disk|invalidated/i)
  await assert.rejects(f.run('restoreBackup', { backupId: firstReferencing.id }), /missing disk|invalidated/i)
  await assert.rejects(f.run('restoreBackup', { backupId: secondReferencing.id }), /missing disk|invalidated/i)
  assert.deepEqual(await readFile(removedDefault.archive), expectedBeforeDelete)
  // Recreating the pathname after a real deletion still refuses the archives
  // specifically because they are invalidated, not merely because a disk is absent.
  await writeFile(disk.diskFile, disk.bytes)
  await assert.rejects(f.run('restoreBackup'), /invalidated/)
  await assert.rejects(f.run('restoreBackup', { backupId: firstReferencing.id }), /invalidated/)
  await assert.rejects(f.run('restoreBackup', { backupId: secondReferencing.id }), /invalidated/)

  // A new scheduled backup after deletion is a fresh valid generation.
  await tick(start + 360000)
  const afterNew = await scheduledBackups(f.inventory, f.vmx)
  assert.equal(afterNew.length, 4)
  const freshScheduled = afterNew[3]
  assert.notEqual(freshScheduled.id, secondReferencing.id)
  const freshBytes = await readFile(freshScheduled.file)
  assert.deepEqual(freshBytes, detachedVmx)
  assert.equal(await blockedBackup(freshScheduled.file), false)
  const freshInfo = await backupInfo(f.vmx, false, freshScheduled.file)
  assert.equal(freshInfo.invalidated, false)
  assert.equal(freshInfo.restorable, true)
  assert.deepEqual(freshInfo.missingDisks, [])
  assert.deepEqual(await readFile(baseOnly.file), baseOnlyBytes)
  assert.deepEqual(await readFile(removedFirst.archive), firstReferencingBytes)

  // A new default backup at the canonical pathname is valid as well, while
  // the old default archive stays visible and invalidated beside it.
  await replaceFile(defaultFile, detachedVmx)
  assert.equal(await blockedBackup(defaultFile), false)
  assert.equal(await inspect(await backupGuard(defaultFile)), undefined)
  const freshDefault = await backupInfo(f.vmx)
  assert.equal(freshDefault.available, true)
  assert.equal(freshDefault.invalidated, false)
  assert.equal(freshDefault.restorable, true)
  assert.deepEqual(freshDefault.missingDisks, [])
  const withFresh = await f.run('inspectBackups')
  assert.equal(withFresh.ok, true)
  assert.equal(withFresh.archived, 0)
  const freshRow = withFresh.backups.find(row => row.file === defaultFile && row.archive === undefined)
  assert.equal(freshRow.status, 'valid')
  assert.equal(freshRow.invalidated, false)
  assert.equal(freshRow.restorable, true)
  const oldDefaultRow = withFresh.backups.find(row => row.archive === removedDefault.archive)
  assert.equal(oldDefaultRow.status, 'invalidated')
  assert.equal(oldDefaultRow.invalidated, true)
  assert.equal(oldDefaultRow.restorable, false)
  assert.equal(withFresh.backups.find(row => row.backupId === freshScheduled.id).restorable, true)

  // The original non-referencing scheduled backup is still genuinely restorable.
  const restoredOld = await f.run('restoreBackup', { backupId: baseOnly.id })
  assert.equal(restoredOld.restored, true)
  assert.equal(restoredOld.invalidated, false)
  assert.deepEqual(await readFile(f.vmx), baseOnlyBytes)
})

test('deleteDisk failure after guard creation rolls back VMX, restores old default backup bytes at the canonical path, removes only this attempt markers and keeps the disk', async t => {
  const f = await setup(t)
  await writeFile(path.join(f.folder, 'base.vmdk'), 'base-fixture')
  await writeFile(path.join(f.folder, 'box.vmsd'), 'snapshot0.displayName = "base"\nsnapshot0.disk0.fileName = "base.vmdk"')
  const tick = schedulerFor(f, 5)
  const start = Date.now()
  const disk = await attachManagedDisk(f)
  await tick(start)
  await writeVmx(f.vmx, { memsize: '1024' })
  const defaultFile = f.vmx + '.dsh-vm-control.bak'
  const oldDefaultBytes = await readFile(defaultFile)
  await tick(start + 120000)
  const scheduled = await scheduledBackups(f.inventory, f.vmx)
  assert.equal(scheduled.length, 2)
  const [preexisting, newlyGuarded] = scheduled
  const preexistingBytes = await readFile(preexisting.file)
  const newlyGuardedBytes = await readFile(newlyGuarded.file)
  assert.match(oldDefaultBytes.toString('latin1'), /memsize = "512"/)
  assert.match(oldDefaultBytes.toString('latin1'), /data\.vmdk/i)
  const expectedVmx = await readFile(f.vmx)
  assert.equal(expectedVmx.equals(oldDefaultBytes), false)
  assert.deepEqual(await readFile(defaultFile), oldDefaultBytes)

  // Simulate a marker that already existed before this attempt.
  const preexistingGuard = await backupGuard(preexisting.file)
  const preexistingMarker = Buffer.from(JSON.stringify({ disk: 'data.vmdk', identity: disk.identity, note: 'pre-existing' }))
  await writeFile(preexistingGuard, preexistingMarker)
  assert.equal(await blockedBackup(preexisting.file), true)
  const newScheduledGuard = await backupGuard(newlyGuarded.file)
  assert.equal(await inspect(newScheduledGuard), undefined)
  const registryBefore = await digestTree(disk.registry)
  const diskStatBefore = await lstat(disk.diskFile, { bigint: true })

  const trap = trapBeforeUnlink(f, expectedVmx)
  try {
    await assert.rejects(f.run('deleteDisk', diskArgs), error => {
      assert.equal(error.message, TRAP)
      return true
    })
  } finally {
    trap.restore()
  }
  assert.equal(trap.state.tripped, true)
  // Guards for this attempt really were on disk before the failure.
  assert.equal(trap.state.folderGuardsAtTrip.length, 1)
  assert.match(trap.state.folderGuardsAtTrip[0], /\.blocked$/)
  assert.deepEqual(trap.state.scheduledGuardsAtTrip, [path.basename(preexistingGuard), path.basename(newScheduledGuard)].sort())

  // VMX and the old default backup are back byte-for-byte at their canonical paths.
  assert.deepEqual(await readFile(f.vmx), expectedVmx)
  assert.equal((await readVmx(f.vmx)).info.memoryMB, 1024)
  assert.match((await readFile(f.vmx)).toString('latin1'), /scsi0:1\.fileName = "data\.vmdk"/i)
  assert.deepEqual(await readFile(defaultFile), oldDefaultBytes)
  assert.equal(await blockedBackup(defaultFile), false)
  const folderNames = await readdir(f.folder)
  assert.equal(folderNames.some(name => name.includes('.before-delete-')), false)
  assert.equal(folderNames.some(name => name.includes('.before-restore-')), false)
  assert.equal(folderNames.some(name => name.endsWith('.blocked')), false)
  assert.equal(folderNames.some(name => name.endsWith('.invalid')), false)
  assert.deepEqual(await guardsUnder(f.folder), [])
  const defaultInfo = await backupInfo(f.vmx)
  assert.equal(defaultInfo.available, true)
  assert.equal(defaultInfo.invalidated, false)
  assert.equal(defaultInfo.restorable, true)
  assert.deepEqual(defaultInfo.missingDisks, [])
  assert.deepEqual(await readFile(defaultFile), oldDefaultBytes)

  // Only markers created by this attempt are gone; the pre-existing one survives.
  assert.equal(await inspect(newScheduledGuard), undefined)
  assert.ok((await inspect(preexistingGuard))?.isFile())
  assert.deepEqual(await readFile(preexistingGuard), preexistingMarker)
  assert.equal(await blockedBackup(preexisting.file), true)
  assert.equal(await blockedBackup(newlyGuarded.file), false)
  assert.deepEqual(await readFile(preexisting.file), preexistingBytes)
  assert.deepEqual(await readFile(newlyGuarded.file), newlyGuardedBytes)
  assert.equal(await inspect(preexisting.file + '.invalid'), undefined)
  assert.equal(await inspect(newlyGuarded.file + '.invalid'), undefined)
  assert.deepEqual(await guardsUnder(path.dirname(preexisting.file)), [preexistingGuard].sort())
  const preexistingInfo = await backupInfo(f.vmx, false, preexisting.file)
  assert.equal(preexistingInfo.invalidated, true)
  assert.equal(preexistingInfo.restorable, false)
  const recoveredInfo = await backupInfo(f.vmx, false, newlyGuarded.file)
  assert.equal(recoveredInfo.invalidated, false)
  assert.equal(recoveredInfo.restorable, true)
  const rowsAfterFailure = await scheduleItems(f)
  assert.equal(rowsAfterFailure.find(item => item.id === preexisting.id).invalidated, true)
  assert.equal(rowsAfterFailure.find(item => item.id === newlyGuarded.id).invalidated, undefined)
  const preexistingPreview = await f.run('backup', { backupId: preexisting.id })
  assert.equal(preexistingPreview.invalidated, true)
  assert.equal(preexistingPreview.restorable, false)
  await assert.rejects(backupInfo(f.vmx, true, preexisting.file), /invalidated/)
  await assert.rejects(f.run('restoreBackup', { backupId: preexisting.id }), /invalidated/)

  // The managed disk itself and its ownership record are untouched.
  const diskStatAfter = await lstat(disk.diskFile, { bigint: true })
  assert.equal([diskStatAfter.dev, diskStatAfter.ino, diskStatAfter.birthtimeNs].join('/'), disk.identity)
  assert.equal(diskStatAfter.ino, diskStatBefore.ino)
  assert.deepEqual(await readFile(disk.diskFile), disk.bytes)
  assert.deepEqual(await digestTree(disk.registry), registryBefore)

  // The rolled-back state is still operable: retrying deletion succeeds and
  // archives all three backups, clearing every marker including the old one.
  const removed = await f.run('deleteDisk', diskArgs)
  assert.equal(removed.ok, true)
  assert.equal(removed.deleted, true)
  assert.equal(removed.backupStatus, 'invalidated')
  assert.equal(removed.backups.length, 3)
  assert.equal(await inspect(disk.diskFile), undefined)
  assert.deepEqual(await guardsUnder(f.folder), [])
  assert.deepEqual(await guardsUnder(path.dirname(preexisting.file)), [])
  assert.equal(await inspect(preexistingGuard), undefined)
  for (const row of removed.backups) {
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, ['data.vmdk'])
    assert.ok(await readFile(row.archive))
  }
  assert.equal(await readFile(preexisting.file + '.invalid').then(bytes => bytes.equals(preexistingBytes)), true)
  assert.equal(await readFile(newlyGuarded.file + '.invalid').then(bytes => bytes.equals(newlyGuardedBytes)), true)
  await assert.rejects(f.run('restoreBackup'), /missing disk|invalidated/i)
  await assert.rejects(f.run('restoreBackup', { backupId: preexisting.id }), /missing disk|invalidated/i)
})

test('deleteDisk failure without a prior default backup restores the VMX and removes the temporary default backup and markers', async t => {
  const f = await setup(t)
  await writeFile(path.join(f.folder, 'base.vmdk'), 'base-fixture')
  await writeFile(path.join(f.folder, 'box.vmsd'), 'snapshot0.displayName = "base"\nsnapshot0.disk0.fileName = "base.vmdk"')
  const disk = await attachManagedDisk(f)
  const defaultFile = f.vmx + '.dsh-vm-control.bak'
  assert.ok(await readFile(defaultFile), 'createDisk leaves a default backup')
  await rm(defaultFile)
  assert.equal(await inspect(defaultFile), undefined)
  assert.deepEqual(await scheduledBackups(f.inventory, f.vmx), [])
  const expectedVmx = await readFile(f.vmx)
  assert.match(expectedVmx.toString('latin1'), /data\.vmdk/i)
  const registryBefore = await digestTree(disk.registry)
  const diskStatBefore = await lstat(disk.diskFile, { bigint: true })

  const trap = trapBeforeUnlink(f, expectedVmx)
  try {
    await assert.rejects(f.run('deleteDisk', diskArgs), error => {
      assert.equal(error.message, TRAP)
      return true
    })
  } finally {
    trap.restore()
  }
  assert.equal(trap.state.tripped, true)
  assert.equal(trap.state.folderGuardsAtTrip.length, 1)
  assert.match(trap.state.folderGuardsAtTrip[0], /\.blocked$/)
  assert.deepEqual(trap.state.scheduledGuardsAtTrip, [])

  assert.deepEqual(await readFile(f.vmx), expectedVmx)
  assert.equal((await readVmx(f.vmx)).info.memoryMB, 512)
  assert.match((await readFile(f.vmx)).toString('latin1'), /scsi0:1\.fileName = "data\.vmdk"/i)
  assert.equal(await inspect(defaultFile), undefined)
  const names = await readdir(f.folder)
  assert.equal(names.some(name => name.includes('.before-delete-')), false)
  assert.equal(names.some(name => name.includes('.before-restore-')), false)
  assert.equal(names.some(name => name.endsWith('.blocked')), false)
  assert.equal(names.some(name => name.endsWith('.invalid')), false)
  assert.equal(names.some(name => name.endsWith('.tmp')), false)
  assert.deepEqual(await backupInfo(f.vmx), { available: false })

  const diskStatAfter = await lstat(disk.diskFile, { bigint: true })
  assert.equal([diskStatAfter.dev, diskStatAfter.ino, diskStatAfter.birthtimeNs].join('/'), disk.identity)
  assert.equal(diskStatAfter.ino, diskStatBefore.ino)
  assert.deepEqual(await readFile(disk.diskFile), disk.bytes)
  assert.deepEqual(await digestTree(disk.registry), registryBefore)

  // Retrying from the restored state works and archives the freshly guarded copy.
  const removed = await f.run('deleteDisk', diskArgs)
  assert.equal(removed.ok, true)
  assert.equal(removed.deleted, true)
  assert.equal(removed.backupStatus, 'invalidated')
  assert.equal(removed.backups.length, 1)
  assert.match(path.basename(removed.backups[0].archive), defaultArchiveName)
  assert.deepEqual(await readFile(removed.backups[0].archive), expectedVmx)
  assert.equal(await inspect(disk.diskFile), undefined)
  assert.deepEqual(await guardsUnder(f.folder), [])
  await assert.rejects(f.run('restoreBackup'), /missing disk|invalidated/i)
})

test('scheduled backups already guarded are skipped by retention cleanup, unguarded expired copies are still removed, and archiving clears the guard', async t => {
  const f = await setup(t)
  await writeFile(path.join(f.folder, 'base.vmdk'), 'base-fixture')
  const disk = await attachManagedDisk(f)
  const start = Date.now()
  const period = 120000
  const tick = schedulerFor(f, 10)
  for (let i = 0; i < 4; i++) await tick(start + i * period)
  const scheduled = await scheduledBackups(f.inventory, f.vmx)
  assert.equal(scheduled.length, 4)
  const [oldest, second, guardedItem, third] = scheduled
  const bytes = new Map()
  for (const item of scheduled) bytes.set(item.id, await readFile(item.file))
  for (const item of scheduled) assert.match(bytes.get(item.id).toString('latin1'), /data\.vmdk/i)
  const scheduledDir = path.dirname(guardedItem.file)
  const guard = await backupGuard(guardedItem.file)
  const marker = Buffer.from(JSON.stringify({ disk: 'data.vmdk', identity: disk.identity, note: 'crash window' }))
  await writeFile(guard, marker)
  assert.equal(await blockedBackup(guardedItem.file), true)
  let rows = await scheduleItems(f)
  assert.equal(rows.find(item => item.id === guardedItem.id).invalidated, true)
  for (const item of [oldest, second, third]) assert.equal(rows.find(row => row.id === item.id).invalidated, undefined)

  // Shrink retention to one slot: the next tick creates one more backup and prunes.
  f.config.schedules[0].keep = 1
  await tick(start + 4 * period)
  const afterPrune = await scheduledBackups(f.inventory, f.vmx)
  assert.equal(afterPrune.length, 2)
  const [survivor, newest] = afterPrune
  assert.equal(survivor.id, guardedItem.id)
  for (const removed of [oldest, second, third]) {
    assert.equal(await inspect(removed.file), undefined)
    assert.equal(await inspect(removed.file + '.invalid'), undefined)
  }
  assert.equal(newest.id === third.id, false)
  assert.equal(await readFile(guardedItem.file).then(value => value.equals(bytes.get(guardedItem.id))), true)
  assert.deepEqual(await readFile(guard), marker)
  assert.equal(await blockedBackup(guardedItem.file), true)
  assert.deepEqual(await guardsUnder(scheduledDir), [guard])
  assert.equal(await inspect(guardedItem.file + '.invalid'), undefined)
  assert.deepEqual((await listTree(scheduledDir)).filter(file => file.endsWith('.invalid')), [])
  const newestBytes = await readFile(newest.file)
  assert.match(newestBytes.toString('latin1'), /data\.vmdk/i)
  rows = await scheduleItems(f)
  assert.deepEqual(rows.map(item => item.id), [newest.id, guardedItem.id])
  assert.equal(rows[0].invalidated, undefined)
  assert.equal(rows[1].invalidated, true)
  const reviewed = await f.run('inspectBackups')
  assert.equal(reviewed.ok, true)
  assert.equal(reviewed.archived, 0)
  const guardedRow = reviewed.backups.find(row => row.backupId === guardedItem.id)
  assert.equal(guardedRow.status, 'invalidated')
  assert.equal(guardedRow.invalidated, true)
  assert.equal(guardedRow.restorable, false)
  assert.deepEqual(guardedRow.missingDisks, [])
  assert.equal(reviewed.backups.find(row => row.backupId === newest.id).restorable, true)
  await assert.rejects(f.run('restoreBackup', { backupId: guardedItem.id }), /invalidated/)
  assert.equal(await readFile(guardedItem.file).then(value => value.equals(bytes.get(guardedItem.id))), true)

  // Explicit archival renames the guarded source once and removes its marker.
  const archived = await reviewBackups(f.inventory, f.vmx, { apply: true })
  assert.equal(archived.ok, true)
  assert.equal(archived.archived, 1)
  assert.deepEqual(archived.archivePaths, [guardedItem.file + '.invalid'])
  const archivedRow = archived.backups.find(row => row.backupId === guardedItem.id)
  assert.equal(archivedRow.archive, guardedItem.file + '.invalid')
  assert.equal(archivedRow.status, 'invalidated')
  assert.equal(archivedRow.invalidated, true)
  assert.equal(archivedRow.restorable, false)
  assert.deepEqual(archivedRow.missingDisks, [])
  assert.equal(await inspect(guardedItem.file), undefined)
  assert.equal(await readFile(guardedItem.file + '.invalid').then(value => value.equals(bytes.get(guardedItem.id))), true)
  assert.equal(await inspect(guard), undefined)
  assert.deepEqual(await guardsUnder(scheduledDir), [])
  assert.equal(await readFile(newest.file).then(value => value.equals(newestBytes)), true)
  await assert.rejects(f.run('restoreBackup', { backupId: guardedItem.id }), /invalidated/)

  // Archived backups no longer consume retention slots and are never deleted by prune.
  await tick(start + 5 * period)
  const afterArchiveTick = await scheduledBackups(f.inventory, f.vmx)
  assert.equal(afterArchiveTick.length, 2)
  assert.equal(afterArchiveTick[0].id, guardedItem.id)
  const latest = afterArchiveTick[1]
  assert.notEqual(latest.id, newest.id)
  assert.equal(await inspect(newest.file), undefined)
  assert.equal(await inspect(newest.file + '.invalid'), undefined)
  const latestBytes = await readFile(latest.file)
  assert.match(latestBytes.toString('latin1'), /data\.vmdk/i)
  assert.equal(await readFile(guardedItem.file + '.invalid').then(value => value.equals(bytes.get(guardedItem.id))), true)
  assert.equal(await inspect(guard), undefined)
  const final = await f.run('inspectBackups')
  assert.equal(final.ok, true)
  assert.equal(final.archived, 0)
  const visibleArchive = final.backups.find(row => row.backupId === guardedItem.id)
  assert.equal(visibleArchive.archive, guardedItem.file + '.invalid')
  assert.equal(visibleArchive.status, 'invalidated')
  assert.equal(visibleArchive.invalidated, true)
  assert.equal(visibleArchive.restorable, false)
  assert.equal(final.backups.find(row => row.backupId === latest.id).status, 'valid')
  assert.equal(final.backups.find(row => row.backupId === latest.id).restorable, true)
  rows = await scheduleItems(f)
  assert.deepEqual(rows.map(item => item.id), [latest.id, guardedItem.id])
  assert.equal(rows[0].invalidated, undefined)
  assert.equal(rows[1].invalidated, true)
})

test('unguarded missing-disk backups still archive normally, and no marker is invented or required', async t => {
  const f = await setup(t)
  await writeFile(path.join(f.folder, 'base.vmdk'), 'base-fixture')
  const scratch = path.join(f.folder, 'scratch.vmdk')
  await writeFile(scratch, 'scratch-fixture')
  const backupText = sample + '\nscsi0:1.present = "TRUE"\nscsi0:1.fileName = "scratch.vmdk"\n'
  await writeFile(f.vmx, backupText)
  const defaultFile = f.vmx + '.dsh-vm-control.bak'
  await writeFile(defaultFile, backupText)
  const tick = schedulerFor(f, 5)
  await tick(Date.now())
  const scheduled = await scheduledBackups(f.inventory, f.vmx)
  assert.equal(scheduled.length, 1)
  const [item] = scheduled
  const scheduledDir = path.dirname(item.file)
  const defaultBytes = await readFile(defaultFile)
  const scheduledBytes = await readFile(item.file)
  assert.equal(await inspect(await backupGuard(defaultFile)), undefined)
  assert.equal(await inspect(await backupGuard(item.file)), undefined)
  await unlink(scratch)

  const preview = await reviewBackups(f.inventory, f.vmx)
  assert.equal(preview.ok, true)
  assert.equal(preview.archived, 0)
  assert.deepEqual(preview.archivePaths, [])
  assert.equal(preview.backups.length, 2)
  for (const row of preview.backups) {
    assert.equal(row.status, 'missing-disks')
    assert.equal(row.invalidated, false)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, ['scratch.vmdk'])
    assert.equal(row.archive, undefined)
  }
  assert.deepEqual(await guardsUnder(f.folder), [])
  assert.deepEqual(await guardsUnder(scheduledDir), [])

  const applied = await reviewBackups(f.inventory, f.vmx, { apply: true })
  assert.equal(applied.ok, true)
  assert.equal(applied.archived, 2)
  assert.equal(applied.archivePaths.length, 2)
  const defaultRow = applied.backups.find(row => row.backupId === undefined)
  const scheduledRow = applied.backups.find(row => row.backupId === item.id)
  assert.match(path.basename(defaultRow.archive), defaultArchiveName)
  assert.equal(defaultRow.archive, applied.archivePaths[0])
  assert.equal(scheduledRow.archive, item.file + '.invalid')
  assert.equal(scheduledRow.archive, applied.archivePaths[1])
  for (const row of [defaultRow, scheduledRow]) {
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, ['scratch.vmdk'])
  }
  assert.equal(await inspect(defaultFile), undefined)
  assert.equal(await inspect(item.file), undefined)
  assert.deepEqual(await readFile(defaultRow.archive), defaultBytes)
  assert.deepEqual(await readFile(scheduledRow.archive), scheduledBytes)
  assert.deepEqual(await guardsUnder(f.folder), [])
  assert.deepEqual(await guardsUnder(scheduledDir), [])
  const again = await reviewBackups(f.inventory, f.vmx, { apply: true })
  assert.equal(again.ok, true)
  assert.equal(again.archived, 0)
  assert.deepEqual(again.archivePaths, [])
  assert.deepEqual(again.backups.map(rowKey), applied.backups.map(rowKey))
  await assert.rejects(f.run('restoreBackup'), /invalidated|missing disk/i)
  await assert.rejects(f.run('restoreBackup', { backupId: item.id }), /invalidated|missing disk/i)
})
