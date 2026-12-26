import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { inspect, replaceFile } from './files.js'
import { integer } from './readiness.js'
import { vmxKey } from './store.js'

const validId = id => typeof id === 'string' && /^dsh-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
const baseDir = (inventory, vmx) => path.join(path.dirname(inventory.trashDir), 'scheduled',
  createHash('sha256').update(vmxKey(vmx)).digest('hex'))

async function records(dir, kind) {
  const file = path.join(dir, kind + '.json')
  const stat = await inspect(file)
  if (!stat) return []
  if (!stat.isFile()) throw new Error('Invalid schedule index')
  const items = JSON.parse(await readFile(file, 'utf8'))
  if (!Array.isArray(items) || !items.every(r => validId(r.id) && Number.isSafeInteger(r.at))) throw new Error('Invalid scheduled item')
  return items
}

export async function scheduledFile(inventory, vmx, id) {
  if (id === undefined) return undefined
  const dir = baseDir(inventory, vmx)
  if (!validId(id) || !(await records(dir, 'backup')).some(r => r.id === id)) throw new Error('Unknown scheduled backup')
  return path.join(dir, id + '.bak')
}

export async function scheduleInfo(inventory, vmx, config, permissions) {
  const dir = baseDir(inventory, vmx)
  const result = {}
  for (const kind of ['snapshot', 'backup']) {
    const job = config.schedules?.find(j => j.kind === kind && vmxKey(j.vm) === vmxKey(vmx))
    const items = await records(dir, kind)
    const enabled = !!job && permissions?.schedule === true && (kind !== 'snapshot' || permissions.snapshot === true)
      && inventory.writable(vmx)
    result[kind] = { enabled, intervalMinutes: job?.intervalMinutes, keep: permissions?.retention ? job?.keep : undefined, items: items.slice().reverse() }
  }
  return { schedules: result }
}

export function createScheduler({ inventory, config, permissions, logger }) {
  const jobs = config.schedules ?? []
  if (!Array.isArray(jobs)) throw new Error('schedules must be an array')
  const seen = new Set()
  for (const { vm, kind, intervalMinutes, keep } of jobs) {
    if (!path.isAbsolute(vm) || !/\.vmx$/i.test(vm) || !['snapshot', 'backup'].includes(kind)) throw new Error('Invalid schedule target or kind')
    integer(intervalMinutes, 1, 525600, 'intervalMinutes')
    if (keep !== undefined) integer(keep, 1, 10000, 'keep')
    const key = vmxKey(vm) + ':' + kind
    if (seen.has(key)) throw new Error('Duplicate schedule')
    seen.add(key)
  }
  let busy = false
  const retry = new Map()
  async function run(job, now, signal) {
    const { vm, kind, intervalMinutes, keep } = job
    if (kind === 'snapshot' && permissions.snapshot !== true) return
    if (retry.get(job) > now) return
    const dir = baseDir(inventory, vm)
    const index = path.join(dir, kind + '.json')
    const items = await records(dir, kind)
    if (items.length && now - items.at(-1).at < intervalMinutes * 60000) return
    const execute = async () => {
      const { vmx } = await inventory.resolve(vm)
      inventory.assertWritable(vmx)
      if (vmxKey(vmx) !== vmxKey(vm)) throw new Error('Schedule target mismatch')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const id = 'dsh-' + randomUUID()
      if (kind === 'snapshot') {
        const result = await inventory.createSnapshot(vmx, id, { signal })
        if (!result.ok) throw new Error('Snapshot failed')
      } else {
        await inventory.exclusive(vmx, async () => {
          await inventory.requireStopped(vmx, signal)
          await writeFile(path.join(dir, id + '.bak'), await readFile(vmx), { flag: 'wx', mode: 0o600 })
        })
      }
      items.push({ id, at: now })
      await replaceFile(index, JSON.stringify(items))
      // Never select by age or prefix alone. Only this VM's recorded items qualify.
      while (permissions.retention === true && keep && items.length > keep) {
        signal?.throwIfAborted()
        const oldest = items[0].id
        if (kind === 'snapshot') {
          const list = await inventory.snapshots(vmx)
          const matches = list.snapshots.filter(s => s.name === oldest)
          if (!list.ok || matches.length > 1) throw new Error('Cannot verify scheduled snapshot')
          if (matches.length && !(await inventory.deleteSnapshot(vmx, oldest, { children: false, signal })).ok) throw new Error('Snapshot cleanup failed')
        } else {
          const file = path.join(dir, oldest + '.bak')
          if ((await inspect(file))?.isFile()) await unlink(file)
        }
        items.shift()
        await replaceFile(index, JSON.stringify(items))
      }
    }
    if (inventory.history) await inventory.history.trace('schedule', kind, execute)
    else await execute()
  }
  return async (now = Date.now(), signal) => {
    if (busy || inventory.readOnly || permissions.schedule !== true) return
    busy = true
    try {
      for (const job of jobs) {
        if (signal?.aborted) return
        try { await run(job, now, signal) }
        catch {
          retry.set(job, now + Math.min(5, job.intervalMinutes) * 60000)
          logger?.warn?.('Scheduled ' + job.kind + ' failed. Check VM state, permissions and audit log.')
        }
      }
    } finally { busy = false }
  }
}
