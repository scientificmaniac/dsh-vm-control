import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseVmx, clearVmxCache, infoFromEntries } from './vmx.js'
import { decodeVmText } from './encoding.js'
import { backupGuard, blockedBackup, inside, inspect, requireNewDirectory, replaceFile } from './files.js'
import { vmxKey } from './store.js'
import { scheduledBackups } from './schedules.js'

export const LOCAL_TRASH = '.dsh-vm-control-trash'

function siblingTrash(vmx) {
  return path.join(path.dirname(path.dirname(vmx)), LOCAL_TRASH)
}

// A sidecar outside the VM folder keeps the original location and plugin metadata
// separate from guest-controlled files. Old (pre-manifest) entries need an explicit target.
export async function moveToTrash(inventory, item, entry) {
  const folder = path.dirname(item.vmx)
  if (!(await inspect(item.vmx))?.isFile() || !(await inspect(folder))?.isDirectory()
    || inside(folder, inventory.store.dir) || inside(inventory.trashDir, folder)) throw new Error('Unsafe VM directory')
  await mkdir(inventory.trashDir, { recursive: true })
  const deletedAt = new Date().toISOString()
  const id = entry.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 60) + '-' + deletedAt.replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8)
  // rename cannot cross volumes. Keep the directory on its own filesystem and only
  // store metadata in dataDir. Never copy/delete a partially transferred VM.
  const local = (await stat(folder)).dev !== (await stat(inventory.trashDir)).dev
    || path.parse(folder).root.toLowerCase() !== path.parse(inventory.trashDir).root.toLowerCase()
  const parent = local ? siblingTrash(item.vmx) : inventory.trashDir
  if (local) await mkdir(parent, { recursive: true, mode: 0o700 })
  if (!(await inspect(parent))?.isDirectory()) throw new Error('Invalid trash root')
  const dest = path.join(parent, id)
  const manifest = path.join(inventory.trashDir, id + '.json')
  const record = { ...item.record, vmx: item.vmx, name: entry.name }
  await writeFile(manifest, JSON.stringify({ record, deletedAt, local }), { flag: 'wx', mode: 0o600 })
  try {
    if (await inspect(dest)) throw new Error('Trash entry exists')
    await rename(folder, dest)
  } catch (e) {
    await rm(manifest, { force: true })
    throw e
  }
  return dest
}

async function trashEntry(inventory, id) {
  if (!id || typeof id !== 'string' || /[\\/:\0]/.test(id) || id === '.' || id === '..' || /[ .]$/.test(id)) {
    throw new Error('Invalid trash id')
  }
  const manifest = path.join(inventory.trashDir, id + '.json')
  let metadata = {}
  if ((await inspect(manifest))?.isFile()) metadata = JSON.parse(await readFile(manifest, 'utf8'))
  const { record, deletedAt, local } = metadata
  const parent = local ? siblingTrash(record.vmx) : inventory.trashDir
  if (!(await inspect(parent))?.isDirectory()) throw new Error('Invalid trash root')
  const folder = path.join(parent, id)
  if (!(await inspect(folder))?.isDirectory()) throw new Error('Invalid trash directory')
  const vms = (await readdir(folder, { withFileTypes: true })).filter(f => f.isFile() && /\.vmx$/i.test(f.name))
  if (vms.length !== 1) throw new Error('Expected one VMX in trash')
  if (record && (!path.isAbsolute(record.vmx) || path.basename(record.vmx) !== vms[0].name)) throw new Error('Invalid manifest')
  const original = record?.vmx ?? ''
  const info = { trashId: id, name: record?.name ?? path.parse(vms[0].name).name, original, deletedAt, legacy: !record }
  return { info, folder, manifest, record, file: vms[0].name }
}

export async function listTrash(inventory) {
  const rows = []
  if (!await inspect(inventory.trashDir)) return rows
  const ids = new Set()
  for (const dir of await readdir(inventory.trashDir, { withFileTypes: true })) {
    if (dir.isDirectory()) ids.add(dir.name)
    if (dir.isFile() && dir.name.endsWith('.json')) ids.add(dir.name.slice(0, -5))
  }
  for (const id of ids) {
    try {
      const { info } = await trashEntry(inventory, id)
      if (inventory.visible(info.original)) rows.push(info)
    } catch {
      if (inventory.visible('')) rows.push({ trashId: id, invalid: true })
    }
  }
  return rows.sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''))
}

export async function restoreTrash(inventory, { trashId, destination, name }) {
  const { info, folder, manifest, record, file } = await trashEntry(inventory, trashId)
  if (!inventory.visible(info.original)) throw new Error('VM not allowed')
  if (info.original) inventory.assertWritable(info.original)
  const dir = destination || (info.original && path.dirname(info.original))
  await requireNewDirectory(dir, inventory)
  const vmx = path.join(dir, file)
  inventory.assertWritable(vmx)
  const display = name?.trim() || info.name
  if (await inventory.store.get(vmx)) throw new Error('VM already registered')
  await inventory.checkName(display, vmx)
  await inventory.verifyStopped(path.join(folder, file))
  await rename(folder, dir)
  inventory.invalidate()
  try {
    await inventory.store.put({ ...record, name: display, vmx, pausedAt: '' })
  } catch (e) {
    if (!(await inspect(folder))) await rename(dir, folder)
    inventory.invalidate()
    throw e
  }
  if (record) await rm(manifest, { force: true }).catch(() => {})
  return { ok: true, vmx, name: display }
}

// Never send raw VMX, encryption metadata, variables or arbitrary extraConfig to the client.
const PUBLIC = /^(?:displayName|guestOS|firmware|numvcpus|memsize|virtualHW\.version|cpuid\.coresPerSocket|tools\.syncTime|(?:bios|efi)\.bootOrder|vhv\.enable|svga\.vramSize|mks\.enable3d|(?:ethernet\d+|(?:sata|scsi|nvme|ide)\d+(?::\d+)?|sound|usb|serial\d+)\.(?:fileName|present|deviceType|connectionType|networkName|vnet|startConnected|virtualDev))$/i

// Reserve invalidations under the VM lock before unlink. If archival fails or
// the process exits after unlink, restoration still sees the marker.
export async function protectDiskBackups(inventory, vmx, disk, identity, guards) {
  const candidates = [{ file: vmx + '.dsh-vm-control.bak' }, ...await scheduledBackups(inventory, vmx)]
  for (const { file } of candidates) {
    const stat = await inspect(file)
    if (!stat) continue
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Cannot inspect backup before deletion')
    const guard = await backupGuard(file)
    if (await inspect(guard)) continue
    const { entries } = parseVmx(decodeVmText(await readFile(file)).text)
    const referencesDisk = Object.entries(entries).some(([key, name]) =>
      /^(?:scsi|sata|nvme|ide)\d+:\d+\.filename$/i.test(key) &&
      vmxKey(path.resolve(path.dirname(vmx), name)) === vmxKey(disk))
    if (!referencesDisk) continue
    const marker = await open(guard, 'wx', 0o600)
    guards.push(guard)
    try {
      await marker.writeFile(JSON.stringify({ disk: path.basename(disk), identity }))
      await marker.sync()
    } finally { await marker.close() }
    if (await backupGuard(file) !== guard) throw new Error('Backup changed during disk deletion')
  }
}

async function archiveBackup(file, stat, scheduled) {
  const target = scheduled ? file + '.invalid' : file + '.' + Date.now() + '-' + randomUUID() + '.invalid'
  if (await inspect(target)) throw new Error('Archive already exists')
  const current = await inspect(file)
  if (!current || current.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs || current.size !== stat.size) {
    throw new Error('VMX backup changed during review')
  }
  const guard = await backupGuard(file)
  await rename(file, target)
  // The archive extension now permanently blocks restoration.
  await rm(guard, { force: true }).catch(() => {})
  return target
}

// An invalid archive must remain visible to read-only reviews after the
// original .bak (and the apply result that renamed it) is gone.
async function archivedBackupRows(vmx, { id, file }, signal) {
  const archives = id ? [file + '.invalid'] : await invalidBackupArchives(file)
  const rows = []
  for (const archive of archives) {
    if (!await inspect(archive)) continue
    const row = { backupId: id, file, archive }
    try {
      const info = await backupInfo(vmx, false, archive)
      if (!info.available) throw new Error('Backup changed')
      row.missingDisks = info.missingDisks
      row.status = 'invalidated'
      row.invalidated = true
      row.restorable = false
    } catch (error) {
      signal?.throwIfAborted()
      row.status = 'error'
      row.error = error.code || error.message
    }
    rows.push(row)
  }
  return rows
}

// Only inspect the standard backup and IDs from this VM's schedule index.
// A failed item remains in place and can be retried independently.
export async function reviewBackups(inventory, vmx, { apply = false, disk, signal } = {}) {
  const candidates = [{ file: vmx + '.dsh-vm-control.bak' }]
  const backups = []
  const archivePaths = []
  try {
    for (const item of await scheduledBackups(inventory, vmx)) candidates.push(item)
  } catch {
    backups.push({ status: 'error', source: 'schedule-index' })
  }
  for (const { id, file } of candidates) {
    signal?.throwIfAborted()
    const row = { backupId: id, file }
    let archived = []
    let hadArchive = false
    try {
      const stat = await inspect(file)
      archived = await archivedBackupRows(vmx, { id, file }, signal)
      hadArchive = archived.length > 0
      if (disk) archived = archived.filter(item => item.missingDisks?.some(name => vmxKey(path.resolve(path.dirname(vmx), name)) === vmxKey(disk)))
      if (!stat) {
        backups.push(...archived)
        if (id && !hadArchive) backups.push({ ...row, status: 'missing-file' })
        continue
      }
      const info = await backupInfo(vmx, false, file)
      if (!info.available) throw new Error('Backup changed')
      const missing = info.missingDisks
      if (disk && !missing.some(name => vmxKey(path.resolve(path.dirname(vmx), name)) === vmxKey(disk))) {
        backups.push(...archived)
        continue
      }
      row.missingDisks = missing
      row.status = info.invalidated ? 'invalidated' : missing.length ? 'missing-disks' : 'valid'
      row.invalidated = info.invalidated
      row.restorable = info.restorable
      if (apply && (info.invalidated || missing.length)) {
        // A linked or non-regular disk is blocked for restore, but is not evidence of deletion.
        const targets = info.invalidated ? [] : missing.map(name => path.resolve(path.dirname(vmx), name))
        for (const target of targets) {
          if (await inspect(target)) throw new Error('Disk path exists. Inspect the backup manually.')
        }
        signal?.throwIfAborted()
        row.archive = await archiveBackup(file, stat, !!id)
        row.status = 'invalidated'
        row.invalidated = true
        row.restorable = false
        archivePaths.push(row.archive)
      }
      backups.push(row, ...archived)
    } catch (error) {
      signal?.throwIfAborted()
      row.status = 'error'
      row.error = error.code || error.message
      backups.push(...archived)
      backups.push(row)
    }
  }
  const ok = !backups.some(row => row.status === 'error' || row.status === 'missing-file')
  return { ok, backups, archived: archivePaths.length, archivePaths }
}

async function invalidBackupArchives(file) {
  const prefix = path.basename(file) + '.'
  const names = await readdir(path.dirname(file))
  return names.filter(name => name.startsWith(prefix) &&
    /^\d{13}-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.invalid$/.test(name.slice(prefix.length)))
    .sort().map(name => path.join(path.dirname(file), name))
}

async function latestInvalidBackup(file) {
  return (await invalidBackupArchives(file)).at(-1)
}

export async function backupInfo(vmx, restore = false, scheduled) {
  let file = scheduled ?? vmx + '.dsh-vm-control.bak'
  let stat = await inspect(file)
  let invalidated = file.endsWith('.invalid')
  if (!stat && !scheduled) {
    const archive = await latestInvalidBackup(file)
    if (archive) {
      file = archive
      stat = await inspect(archive)
      invalidated = true
    }
  }
  if (!stat && !restore) return { available: false }
  if (!stat?.isFile() || stat.size > 4 * 1024 * 1024 || !(await inspect(vmx))?.isFile()) throw new Error('Invalid or missing VMX backup')
  invalidated ||= await blockedBackup(file)
  const backup = await readFile(file)
  const current = await readFile(vmx)
  const before = parseVmx(decodeVmText(current).text).entries
  const after = parseVmx(decodeVmText(backup).text).entries
  if (!Object.keys(after).some(k => PUBLIC.test(k)) || backup.includes(0)) throw new Error('Invalid VMX backup content')
  if (before['uuid.bios'] && after['uuid.bios'] && before['uuid.bios'] !== after['uuid.bios']) throw new Error('VMX UUID mismatch')
  const diff = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(key => PUBLIC.test(key) && before[key] !== after[key])
    .map(key => ({ key, current: before[key] ?? null, backup: after[key] ?? null }))
  const missingDisks = []
  for (const disk of infoFromEntries(after).disks) {
    if (disk.kind !== 'disk' || !/\.vmdk$/i.test(disk.fileName)) continue
    const target = path.resolve(path.dirname(vmx), disk.fileName)
    if (!(await inspect(target))?.isFile()) missingDisks.push(disk.fileName)
  }
  const info = { available: true, file, modified: stat.mtime, bytes: stat.size, diff, missingDisks,
    invalidated, restorable: !invalidated && missingDisks.length === 0 }
  if (restore) {
    if (missingDisks.length) throw new Error('VMX backup references missing disk(s): ' + missingDisks.join(', '))
    if (invalidated) throw new Error('VMX backup was invalidated by disk deletion. Select a valid backup.')
    const rollback = vmx + '.before-restore-' + randomUUID() + '.bak'
    await writeFile(rollback, current, { flag: 'wx', mode: 0o600 })
    await replaceFile(vmx, backup)
    clearVmxCache(vmx)
    return { ...info, restored: true, rollback }
  }
  return info
}
