// Public Cordis service. Only opaque inventory keys cross the plugin boundary.
// A VMX path identifies a slot. Its UUID also has to match before reusing a link.
import { createHash } from 'node:crypto'
import { BlockList, isIP } from 'node:net'
import { vmxKey } from './store.js'
import { readVmx } from './vmx.js'

const digest = text => createHash('sha256').update(text).digest('hex')
export const sshVmKey = vmx => digest(vmxKey(vmx))
export function sshInstance(uuid) {
  const normalized = String(uuid ?? '').replace(/[\s-]/g, '').toLowerCase()
  return normalized ? digest(normalized) : ''
}

const excluded = { 4: new BlockList(), 6: new BlockList() }
for (const [ip, bits] of [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 3]]) {
  excluded[4].addSubnet(ip, bits)
}
for (const [ip, bits] of [['::', 96], ['fe80::', 10], ['ff00::', 8], ['::ffff:0:0', 96]]) {
  excluded[6].addSubnet(ip, bits, 'ipv6')
}

export function guestAddress(ip) {
  const family = typeof ip === 'string' && !ip.includes('%') && isIP(ip)
  if (!family || excluded[family].check(ip, family === 6 ? 'ipv6' : 'ipv4')) return ''
  return family === 6 ? new URL('http://[' + ip + ']').hostname.slice(1, -1) : ip
}

async function readTools(vmrun, vmx, signal) {
  try {
    signal?.throwIfAborted()
    const result = await vmrun.toolsState(vmx, { signal, timeoutMs: 3500 })
    if (result.ok) {
      const state = String(result.state).trim().toLowerCase()
      if (['running', 'installed', 'notinstalled', 'notrunning'].includes(state)) return state
    }
  } catch { signal?.throwIfAborted() }
  return 'unavailable'
}

// A stale lock, display name, previously observed IP or client-supplied host
// must never become a network target. Do not start a VM or run guest commands.
export function createSshTargetService(inventory, permissions) {
  const samples = new Map()
  const { vmrun } = inventory
  const running = async signal => {
    signal?.throwIfAborted()
    const result = await vmrun.list({ refresh: true, signal, timeoutMs: 4500 }).catch(() => null)
    signal?.throwIfAborted()
    return result?.ok ? new Set(result.vms.map(vmxKey)) : null
  }
  const describe = async (key, { live = false, signal } = {}) => {
    signal?.throwIfAborted()
    const [item] = await inventory.sshItems([key])
    if (!item) return
    const { vmx, record } = item
    const file = await readVmx(vmx, { fresh: true }).catch(() => null)
    const base = {
      key, instance: sshInstance(file?.info.uuid),
      writable: permissions.config === true && inventory.writable(vmx),
    }
    if (!file) return { ...base, state: 'missing' }
    if (!live) return base
    const active = await running(signal)
    if (!active?.has(vmxKey(vmx)) || record?.pausedAt) {
      samples.delete(key)
      return { ...base, state: !active ? 'unavailable' : record?.pausedAt ? 'paused' : 'stopped' }
    }
    const tools = await readTools(vmrun, vmx, signal)
    signal?.throwIfAborted()
    samples.set(key, { tools, at: Date.now() })
    const result = { ...base, state: 'running', tools }
    const fixed = inventory.staticIps.get(vmxKey(vmx))
    if (fixed) return { ...result, source: 'static', address: guestAddress(fixed) }
    if (!['installed', 'running'].includes(tools)) return result
    const guest = await vmrun.guestIp(vmx, { signal, timeoutMs: 5000 }).catch(() => null)
    signal?.throwIfAborted()
    return { ...result, source: 'tools', address: guest?.ok ? guestAddress(guest.ip) : '' }
  }

  // The settings list never waits on Tools. One separate, bounded request
  // samples only running inventory entries and never queries SSH endpoints.
  const tools = async (keys, signal) => {
    signal?.throwIfAborted()
    const items = await inventory.sshItems(keys)
    signal?.throwIfAborted()
    const result = []
    const pending = []
    const now = Date.now()
    for (const [key, sample] of samples) if (now - sample.at >= 30000) samples.delete(key)
    for (const { key, vmx, record } of items) {
      if (record?.pausedAt) continue
      const sample = samples.get(key)
      if (sample) result.push({ key, tools: sample.tools })
      else pending.push({ key, vmx })
    }
    if (!pending.length) return result
    const active = await running(signal)
    if (!active) return result
    const poll = async () => {
      while (pending.length) {
        const { key, vmx } = pending.shift()
        if (!active.has(vmxKey(vmx))) continue
        const tools = await readTools(vmrun, vmx, signal)
        signal?.throwIfAborted()
        samples.set(key, { tools, at: Date.now() })
        result.push({ key, tools })
      }
    }
    await Promise.all([poll(), poll(), poll()])
    return result
  }
  return {
    tools,
    invalidate(vmx) { samples.delete(sshVmKey(vmx)) },
    service: Object.freeze({
      version: 1, describe,
      visible: async keys => (await inventory.sshItems(keys)).map(({ key }) => key),
    }),
  }
}
