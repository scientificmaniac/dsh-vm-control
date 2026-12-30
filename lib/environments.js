import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { inspect, replaceFile } from './files.js'
import { t } from './i18n.js'
import { vmxKey } from './store.js'

// Ordered, overlapping groups of VMX references. Membership does not register
// a VM, modify its tags or grant any access to the VM.
const writes = new Map()
const maxBytes = 4 * 1024 * 1024
const validId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
const validName = name => typeof name === 'string' && name.length > 0 && name.length <= 64
  && name === name.trim() && !/[\x00-\x1f\x7f]/.test(name)
const validMembers = members => Array.isArray(members) && members.length > 0 && members.length <= 1000
  && members.every(file => typeof file === 'string' && path.isAbsolute(file) && /\.vmx$/i.test(file) && !/[\0\r\n]/.test(file))
  && new Set(members.map(vmxKey)).size === members.length
const filename = inventory => path.join(inventory.store.dir, 'environments.json')
const visible = (inventory, row) => row.members.every(vmx => inventory.visible(vmx))

async function read(file) {
  try {
    const meta = await inspect(file)
    if (!meta) return []
    if (!meta.isFile() || meta.size > maxBytes) throw new Error()
    const data = JSON.parse(await readFile(file, 'utf8'))
    if (data?.version !== 1 || !Array.isArray(data.environments)) throw new Error()
    const ids = new Set()
    return data.environments.map(({ id, revision, name, members }) => {
      if (!validId(id) || ids.has(id) || !validId(revision) || !validName(name) || !validMembers(members)) throw new Error()
      ids.add(id)
      return { id, revision, name, members }
    })
  } catch { throw new Error(t('env.storage')) }
}

export async function environments(inventory) {
  // Never expose a partial group or let a restricted view overwrite hidden members.
  return (await read(filename(inventory))).filter(row => visible(inventory, row))
}

export const isEnvironmentTask = action => ['startEnvironment', 'stopEnvironment', 'snapshotEnvironment'].includes(action)

// Never infer additional targets from a group. The reviewed subset and order
// must agree with the current revision before we accept the task.
export async function planEnvironment(inventory, action, args) {
  const row = (await environments(inventory)).find(group => group.id === args.environmentId)
  if (!row || args.environmentRevision !== row.revision || !validMembers(args.members)) throw new Error(t('env.stale'))
  const selected = new Set(args.members)
  const files = row.members.filter(file => selected.has(file))
  if (action === 'stopEnvironment') files.reverse()
  if (files.length !== selected.size || files.some((file, i) => file !== args.members[i])) throw new Error(t('env.stale'))
  const known = await inventory.knownVmPaths()
  for (const file of files) {
    if (!known.has(file) || !(await inspect(file))?.isFile()) throw new Error(t('env.member'))
    inventory.assertWritable(file)
  }
  return { environmentName: row.name, members: files.map(vmx => ({ vmx, status: 'pending' })) }
}

export async function runEnvironment(inventory, action, group, args, { signal, checkpoint }, { passwordFor, onPower }) {
  const snapshot = action === 'snapshotEnvironment'
  const power = action === 'startEnvironment' ? 'start' : 'stop'
  for (const [index, { vmx }] of group.members.entries()) {
    signal.throwIfAborted()
    const item = await inventory.resolve(vmx).catch(() => null)
    if (item?.vmx !== vmx || !inventory.writable(vmx) || !(await inspect(vmx))?.isFile()) {
      await checkpoint(index, 'failed')
      return { ok: false, reason: 'vm-state' }
    }
    if (snapshot) {
      const existing = await inventory.snapshots(vmx)
      if (!existing.ok || existing.snapshots.some(s => s.name === args.name.trim())) {
        await checkpoint(index, 'failed')
        return { ok: false, reason: 'snapshot' }
      }
    }
    await checkpoint(index, 'running')
    signal.throwIfAborted()
    let outcome
    try {
      if (snapshot) {
        outcome = await inventory.createSnapshot(vmx, args.name.trim(), { signal })
        if (outcome.ok && outcome.snapshots?.filter(s => s.name === args.name.trim()).length !== 1) {
          outcome = { ok: false, reason: 'unconfirmed' }
        }
      } else {
        try { outcome = await inventory.power(vmx, power, { mode: 'soft', signal, passwordFor }) }
        finally { onPower?.(vmx) }
      }
    } catch (error) {
      if (error.message === 'VM is busy') {
        await checkpoint(index, 'failed')
        return { ok: false, reason: 'busy' }
      }
      // A post-command inventory failure can obscure a successful change.
      outcome = { ok: false, reason: 'unconfirmed' }
    }
    if (!outcome.ok) {
      const uncertain = outcome.reason === 'unconfirmed' || outcome.result?.timedOut || outcome.result?.aborted
        || outcome.result?.category === 'timeout' || signal.aborted
      await checkpoint(index, uncertain ? 'unknown' : 'failed')
      return { ok: false, reason: uncertain ? 'unconfirmed' : snapshot ? 'snapshot' : outcome.reason === 'state' ? 'vm-state' : 'tool',
        timedOut: !!outcome.result?.timedOut, aborted: signal.aborted }
    }
    await checkpoint(index, 'succeeded')
  }
  return { ok: true }
}

async function change(inventory, file, action, args, signal) {
  const rows = await read(file)
  const { environmentId: id, environmentRevision: revision } = args
  const remove = action === 'removeEnvironment'
  const current = rows.find(row => row.id === id)
  if (id || revision || remove) {
    if (!current || !visible(inventory, current) || current.revision !== revision) throw new Error(t('env.stale'))
  }
  let environment
  if (remove) {
    rows.splice(rows.indexOf(current), 1)
  } else {
    const name = args.name?.trim().normalize()
    if (!validName(name) || !validMembers(args.members)) throw new Error(t('env.invalid'))
    if (rows.some(row => row !== current && row.name.normalize().toLowerCase() === name.toLowerCase())) throw new Error(t('env.taken'))
    const previous = new Set(current?.members)
    const known = await inventory.knownVmPaths()
    for (const vmx of args.members) {
      signal?.throwIfAborted()
      if (!inventory.visible(vmx)) throw new Error(t('env.member'))
      // Preserve a temporarily unavailable member on rename. New additions
      // must resolve to the exact requested VM in the current inventory.
      if (!previous.has(vmx) && !known.has(vmx)) throw new Error(t('env.member'))
    }
    environment = { id: id ?? randomUUID(), revision: randomUUID(), name, members: [...args.members] }
    if (current) rows[rows.indexOf(current)] = environment
    else rows.push(environment)
  }
  const json = JSON.stringify({ version: 1, environments: rows }, null, 2)
  if (Buffer.byteLength(json) > maxBytes) throw new Error(t('env.storage'))
  signal?.throwIfAborted()
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await replaceFile(file, json)
  return remove ? { ok: true, removed: id } : { ok: true, environment }
}

export async function manageEnvironment(inventory, action, args, signal) {
  if (inventory.readOnly) throw new Error(t('vm.permissionDenied', { scope: 'config' }))
  const file = filename(inventory)
  const key = vmxKey(file)
  const update = () => change(inventory, file, action, args, signal)
  const write = (writes.get(key) ?? Promise.resolve()).then(update, update)
  writes.set(key, write)
  try { return await write } finally { if (writes.get(key) === write) writes.delete(key) }
}
