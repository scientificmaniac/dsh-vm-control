import { isIP } from 'node:net'
import { vmxKey } from './store.js'

export function guestBinding(config, item) {
  const local = item.record?.guestProfile
  if (local) return local.mode === 'bound' ? local : undefined
  const bindings = config.guestCredentials ?? {}
  if (Object.hasOwn(bindings, item.vmx)) return bindings[item.vmx]
  if (process.platform === 'win32') return Object.entries(bindings).find(([key]) => vmxKey(key) === vmxKey(item.vmx))?.[1]
}

export async function toolsHealth(inventory, item, config, signal) {
  const { vmrun } = inventory
  const binding = guestBinding(config, item)
  const profile = item.record?.guestProfile
  const report = {
    credentials: binding?.username && binding.credentialRef ? (profile ? 'bound' : 'configured') : profile?.mode ?? 'missing',
    // Health checks never resolve a credential or try a guest login.
    authenticated: false,
  }
  const list = await vmrun.list({ refresh: true, signal })
  if (!list.ok) return { ...report, health: 'unknown' }
  if (!list.vms.some(file => vmxKey(file) === vmxKey(item.vmx)) || item.record?.pausedAt) return { ...report, health: 'offline' }
  const state = await vmrun.toolsState(item.vmx, { signal, timeoutMs: 10000 })
  if (state.error?.category === 'tools-outdated') return { ...report, health: 'outdated' }
  if (!state.ok) return { ...report, health: state.error?.category === 'unsupported' ? 'unsupported' : 'unknown' }
  const tools = state.state.trim()
  if (/^notInstalled$/i.test(tools)) return { ...report, health: 'notInstalled' }
  if (/^notRunning$/i.test(tools)) return { ...report, health: 'notRunning' }
  if (!/^(running|installed)$/i.test(tools)) return { ...report, health: 'unknown' }
  const address = await vmrun.guestIp(item.vmx, { signal, timeoutMs: 10000 })
  if (address.error?.category === 'tools-outdated') return { ...report, tools, health: 'outdated' }
  const ip = address.ok && isIP(address.ip) ? address.ip : undefined
  return { ...report, tools, ip, health: ip ? 'healthy' : /^running$/i.test(tools) ? 'noIp' : 'unverified' }
}
