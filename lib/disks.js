import path from 'node:path'
import { createHash } from 'node:crypto'
import { constants, copyFile, mkdir, mkdtemp, link, lstat, readFile, rm, rmdir, unlink } from 'node:fs/promises'
import { inspect, replaceFile } from './files.js'
import { decodeVmText } from './encoding.js'
import { deviceSlot, hardwareUpdates } from './hardware.js'
import { parseVmx, infoFromEntries, writeVmx } from './vmx.js'
import { integer } from './readiness.js'
import { runProcess } from './vmrun.js'
import { storageInfo } from './storage.js'
import { vmxKey } from './store.js'
import { reviewBackups } from './recovery.js'

async function identity(file) {
  const stat = await lstat(file, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) throw new Error('Expected a single local disk file')
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/')
}

async function checkReferences(inventory, entry, file, opts) {
  const { vmx, folder } = entry
  const same = (dir, name) => vmxKey(path.resolve(dir, name)) === vmxKey(file)
  const listed = await inventory.vmrun.snapshots(vmx, { signal: opts.signal, tree: false })
  const info = await storageInfo(entry, opts.signal)
  if (!listed.ok || info.skipped || info.truncated || listed.snapshots.length !== info.snapshots.length ||
      info.snapshots.some(s => !s.disks.length || s.disks.some(d => same(folder, d))) ||
      info.disks.some(d => d.parent && same(path.dirname(path.resolve(folder, d.file)), d.parent))) {
    throw new Error('Cannot exclude a snapshot or child disk reference')
  }
  const known = await inventory.list({ refresh: true, includeMetrics: false })
  for (const other of known.entries) {
    if (vmxKey(other.vmx) === vmxKey(vmx) || other.state === 'missing') continue
    const dir = path.dirname(other.vmx)
    const { entries } = parseVmx(decodeVmText(await readFile(other.vmx)).text)
    if (Object.entries(entries).some(([key, name]) => /\.filename$/i.test(key) && same(dir, name))) {
      throw new Error('Another VM references this disk')
    }
  }
}

function registryPath(inventory, vmx, device, diskName) {
  const id = createHash('sha256').update(JSON.stringify([vmxKey(vmx), device, diskName])).digest('hex')
  return path.join(path.dirname(inventory.trashDir), 'managed-disks', id + '.json')
}

// vdiskmanager can replace the file during expansion. Refresh only if the
// input was already managed, and only after the native tool succeeds.
export async function trackMaintenance(inventory, vmx, device, file) {
  const record = registryPath(inventory, vmx, device, path.basename(file))
  if (path.dirname(file) !== path.dirname(vmx) || !(await inspect(record))?.isFile()) return
  if (JSON.parse(await readFile(record, 'utf8')).identity !== await identity(file)) return
  return async () => replaceFile(record, JSON.stringify({ identity: await identity(file) }))
}

// Caller holds the VM lock. Ownership is stored outside the user-editable VM folder.
export async function changeDisk(inventory, vmx, action, args, opts, executable, run = runProcess) {
  const { device, diskName, diskAdapter, capacityGB } = args
  const { bus, c } = deviceSlot(device)
  if (!/^[\p{L}\p{N}_][\p{L}\p{N} _.-]{0,119}\.vmdk$/iu.test(diskName) ||
      /^(?:con|aux|prn|nul|com\d|lpt\d)\.|-(?:\d{6}|[sf]\d+|flat|delta|sesparse)\.vmdk$/i.test(diskName)) {
    throw new Error('Invalid diskName. Use a simple new .vmdk filename')
  }
  const folder = path.dirname(vmx)
  const file = path.join(folder, diskName)
  const expected = await readFile(vmx)
  const { entries } = parseVmx(decodeVmText(expected).text)
  const entry = { ...infoFromEntries(entries, { vmxPath: vmx }), folder, vmx }
  const record = registryPath(inventory, vmx, device, diskName)
  const slotKeys = Object.keys(entries).filter(key => key.toLowerCase().startsWith(device + '.'))
  const references = Object.entries(entries).filter(([key, value]) => /\.filename$/i.test(key) && vmxKey(path.resolve(folder, value)) === vmxKey(file))
  if (action === 'createDisk') {
    integer(capacityGB, 1, 65536, 'capacityGB')
    if (slotKeys.length || references.length || await inspect(file)) throw new Error('Disk name or device slot already in use')
    if (!executable) throw new Error('Configure vdiskmanagerPath')
    const temp = await mkdtemp(path.join(folder, '.dsh-create-'))
    const staged = path.join(temp, diskName)
    try {
      const result = await run(executable, ['-c', '-s', capacityGB + 'GB', '-a', diskAdapter, '-t', '0', staged], opts)
      if (result.timedOut || result.aborted) return { ok: false, reason: 'unconfirmed', file: staged }
      if (result.code !== 0) throw new Error('vmware-vdiskmanager failed (' + result.code + ') ' + result.stderr?.trim())
      await identity(staged)
      await inventory.requireStopped(vmx, opts.signal)
      // Same-volume link publishes the completed file atomically and never overwrites an existing disk.
      try { await link(staged, file) } catch (e) {
        if (!['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS'].includes(e.code)) throw e
        await copyFile(staged, file, constants.COPYFILE_EXCL)
      }
      await unlink(staged)
    } finally {
      await rmdir(temp).catch(() => {})
    }
    try {
      await mkdir(path.dirname(record), { recursive: true, mode: 0o700 })
      await replaceFile(record, JSON.stringify({ identity: await identity(file) }))
      const updates = await hardwareUpdates(entry, { device, media: 'attach', hostPath: file })
      if (bus === 'scsi' && !entries[bus + c + '.virtualDev']) updates[bus + c + '.virtualDev'] = diskAdapter === 'buslogic' ? 'buslogic' : 'lsilogic'
      const saved = await writeVmx(vmx, updates, { expected })
      inventory.invalidate()
      return { ok: true, device, file, capacityGB, ...saved }
    } catch (e) {
      throw new Error('Created disk retained at ' + file + '. Attach failed: ' + e.message)
    }
  }
  if (action !== 'deleteDisk') throw new Error('Unsupported disk action')
  const owned = (await inspect(record))?.isFile() && JSON.parse(await readFile(record, 'utf8'))
  if (!owned || owned.identity !== await identity(file)) throw new Error('Only the original disk created by createDisk at this slot can be deleted')
  const attached = slotKeys.length > 0
  if (attached ? references.length !== 1 || references[0][0].toLowerCase() !== device + '.filename' || references[0][1] !== diskName : references.length) {
    throw new Error('Disk name or device slot mismatch')
  }
  await checkReferences(inventory, entry, file, opts)
  await inventory.requireStopped(vmx, opts.signal)
  if (!(await readFile(vmx)).equals(expected)) throw new Error('VMX changed during the operation')
  const saved = attached ? await writeVmx(vmx, {}, { expected, removeDevice: device }) : {}
  inventory.invalidate()
  if (owned.identity !== await identity(file)) throw new Error('Disk changed during the operation')
  await unlink(file)
  // The disk is already gone. Report cleanup issues without inviting another deletion.
  const review = await reviewBackups(inventory, vmx, { apply: true, disk: file })
  const result = { ok: true, device, file, deleted: true, ...saved, backups: review.backups }
  if (review.archivePaths.length) {
    result.backupStatus = 'invalidated'
    result.backupPath = review.archivePaths[0]
  }
  if (!review.ok) result.backupStatus = 'archive-failed'
  try { await rm(record, { force: true }) } catch { result.recordCleanupFailed = true }
  return result
}
