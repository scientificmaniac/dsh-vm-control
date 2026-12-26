import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseVmx, clearVmxCache, infoFromEntries } from './vmx.js'
import { decodeVmText } from './encoding.js'
import { inside, inspect, requireNewDirectory, replaceFile } from './files.js'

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

export async function backupInfo(vmx, restore = false, file = vmx + '.dsh-vm-control.bak') {
  const stat = await inspect(file)
  if (!stat && !restore) return { available: false }
  if (!stat?.isFile() || stat.size > 4 * 1024 * 1024 || !(await inspect(vmx))?.isFile()) throw new Error('Invalid or missing VMX backup')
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
  const info = { available: true, file, modified: stat.mtime, bytes: stat.size, diff, missingDisks }
  if (restore) {
    if (missingDisks.length) throw new Error('VMX backup references missing disk(s): ' + missingDisks.join(', '))
    const rollback = vmx + '.before-restore-' + randomUUID() + '.bak'
    await writeFile(rollback, current, { flag: 'wx', mode: 0o600 })
    await replaceFile(vmx, backup)
    clearVmxCache(vmx)
    return { ...info, restored: true, rollback }
  }
  return info
}
