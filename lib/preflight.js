import os from 'node:os'
import path from 'node:path'
import { stat, statfs } from 'node:fs/promises'
import { integer } from './readiness.js'
import { requireNewDirectory } from './files.js'
import { storageInfo } from './storage.js'

const MiB = 2 ** 20
const GiB = 2 ** 30
const scopes = { start: 'power', clone: 'clone', expand: 'disk', createDisk: 'disk', createVm: 'provision' }

// Advisory planning only. Memory is free at sampling time. A sparse disk can
// grow to its logical capacity, and backing memory can reside on a different volume.
export async function preflight(inventory, permissions, body, signal, probes = {}) {
  const { task, ids, destination, device, capacityGB } = body
  if (!Object.hasOwn(scopes, task)) throw new Error('Unknown preflight task')
  if (permissions?.[scopes[task]] !== true || inventory.readOnly) throw new Error('Permission denied: ' + scopes[task])
  const volumes = new Map()
  let memory = 0, incomplete = false, skipped = 0
  const addDisk = async (dir, bytes) => {
    const key = await stat(dir).then(s => s.dev || path.parse(dir).root).catch(() => dir)
    if (!volumes.has(key)) {
      const fs = await (probes.statfs ?? statfs)(dir).catch(() => null)
      volumes.set(key, { path: dir, freeBytes: fs ? fs.bavail * fs.bsize : null, requiredBytes: 0 })
    }
    const volume = volumes.get(key)
    if (bytes == null || volume.requiredBytes == null) volume.requiredBytes = null
    else volume.requiredBytes += bytes
  }
  if (task === 'start') {
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || ids.some(id => typeof id !== 'string')) throw new Error('Invalid VM selection')
    const list = await inventory.list({ refresh: true, includeMetrics: false, includeStopped: true })
    const selected = new Map(list.entries.map(e => [e.id, e]))
    incomplete = !list.runningOk
    for (const id of new Set(ids)) {
      signal?.throwIfAborted()
      const vm = selected.get(id)
      if (!vm || vm.readOnly || vm.missing) throw new Error('VM unavailable for start')
      if (!['stopped', 'suspended'].includes(vm.state)) { skipped++; continue }
      const bytes = vm.memoryMB > 0 ? vm.memoryMB * MiB : null
      if (!bytes) incomplete = true
      memory += bytes ?? 0
      await addDisk(vm.folder, bytes)
    }
  } else {
    if (task === 'clone' || task === 'createVm') await requireNewDirectory(destination, inventory)
    if (task === 'createVm') {
      memory = integer(body.memoryMB, 4, 131072, 'memoryMB') * MiB
      await addDisk(path.dirname(destination), integer(capacityGB, 1, 8192, 'capacityGB') * GiB)
    } else {
      const vm = await inventory.detail(body.id ?? body.vm)
      inventory.assertWritable(vm.vmx)
      if (task === 'createDisk') await addDisk(vm.folder, integer(capacityGB, 1, 65536, 'capacityGB') * GiB)
      else {
        const info = await storageInfo(vm, signal)
        const find = name => info.disks.find(d => path.resolve(vm.folder, d.file) === path.resolve(vm.folder, name))
        incomplete = !!(info.truncated || info.skipped)
        if (task === 'expand') {
          const attached = vm.disks.find(d => d.kind === 'disk' && d.present && d.device === device)
          if (!attached) throw new Error('Select an attached disk')
          const disk = find(attached.fileName)
          const target = integer(capacityGB, 1, 65536, 'capacityGB') * GiB
          if (disk?.capacityBytes >= target) throw new Error('New capacity must exceed current capacity')
          await addDisk(disk ? path.dirname(path.join(vm.folder, disk.file)) : vm.folder, disk?.capacityBytes ? target - disk.capacityBytes : null)
        } else {
          memory = vm.memoryMB * MiB
          const capacities = info.attached.map(file => find(file)?.capacityBytes)
          const known = capacities.length && capacities.every(Boolean)
          if (!memory || !known || body.cloneType === 'linked') incomplete = true
          await addDisk(path.dirname(destination), known ? capacities.reduce((a, b) => a + b, 0) : null)
        }
      }
    }
  }
  const status = row => ({ ...row, status: row.freeBytes == null || row.requiredBytes == null ? 'unknown'
    : row.freeBytes < row.requiredBytes ? 'low' : 'enough' })
  const ram = status({ freeBytes: (probes.freemem ?? os.freemem)(), requiredBytes: incomplete && !memory ? null : memory })
  const disks = [...volumes.values()].map(status)
  const rows = [ram, ...disks]
  return { task, memory: ram, disks, skipped, incomplete,
    status: rows.some(r => r.status === 'low') ? 'low' : incomplete || rows.some(r => r.status === 'unknown') ? 'unknown' : 'enough' }
}
