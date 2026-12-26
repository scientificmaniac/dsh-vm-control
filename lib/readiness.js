import { createConnection, isIP } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { vmxKey } from './store.js'
import { MAX_TIMEOUT_MS } from './vmrun.js'

export function integer(value, min, max, field) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(field + ' ∈ [' + min + ', ' + max + ']')
  return value
}

export function portNumber(value) {
  return integer(value, 1, 65535, 'TCP/UDP port')
}

function isOpen(host, port, timeout, signal) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port, signal })
    const finish = (ok) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeout)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
  })
}

export const STAGES = ['running', 'tools', 'ip', 'port']

export function validateReady(options = {}) {
  const { stage = 'ip', port = 22, timeoutMs = 240000, intervalMs = 2500, signal } = options
  if (!STAGES.includes(stage)) throw new Error('stage ∈ ' + STAGES.join(', '))
  portNumber(port)
  integer(timeoutMs, 1, MAX_TIMEOUT_MS, 'timeoutMs')
  integer(intervalMs, 10, 60000, 'intervalMs')
  return { stage, port, timeoutMs, intervalMs, signal }
}

// Each poll starts from a fresh list. A reboot must invalidate a previously observed IP.
export async function waitReady(inventory, ref, options = {}) {
  const { stage, port, timeoutMs, intervalMs, signal } = validateReady(options)
  const start = Date.now()
  const remaining = () => timeoutMs - (Date.now() - start)
  const controller = new AbortController()
  const stop = controller.signal
  const abort = () => controller.abort()
  const timer = setTimeout(abort, timeoutMs)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const vmrun = inventory.vmrun
  let observed = { reached: 'none' }
  const poll = async () => {
    const item = await inventory.resolve(ref)
    const staticIp = stage === 'port' && inventory.staticIps?.get(vmxKey(item.vmx))
    const commands = staticIp ? ['list'] : ['list', 'checkToolsState', 'getGuestIPAddress'].slice(0, STAGES.indexOf(stage) + 1)
    for (const command of commands) {
      if (vmrun.supports && !(await vmrun.supports(command))) throw new Error('vmrun unavailable: ' + command)
    }
    const opts = () => ({ signal: stop, timeoutMs: Math.max(1, Math.min(10000, remaining())) })
    while (!stop.aborted && remaining() > 0) {
      const list = await vmrun.list({ ...opts(), refresh: true })
      if (stop.aborted) return
      const record = await inventory.store.get(item.vmx)
      observed = { reached: 'none' }
      if (list.ok && !record?.pausedAt && list.vms.some(v => vmxKey(v) === vmxKey(item.vmx))) {
        observed.reached = 'running'
        if (stage === 'running') return
        if (staticIp) {
          observed.ip = staticIp
          observed.ipSource = 'static'
          if (await isOpen(staticIp, port, Math.max(1, Math.min(1500, remaining())), stop)) {
            observed.reached = 'port'
            return
          }
          await delay(Math.max(1, Math.min(intervalMs, remaining())), undefined, { signal: stop })
          continue
        }
        const tools = await vmrun.toolsState(item.vmx, opts())
        if (stop.aborted) return
        observed.tools = tools.ok ? tools.state : ''
        const running = /^running$/i.test(observed.tools.trim())
        // Some versions only report Installed. A valid IP returned by Tools is independent confirmation.
        if (running || /^installed$/i.test(observed.tools.trim())) {
          if (running) observed.reached = 'tools'
          if (stage === 'tools' && running) return
          const result = await vmrun.guestIp(item.vmx, opts())
          if (stop.aborted) return
          if (result.ok && isIP(result.ip)) {
            if (stage === 'tools') { observed.reached = 'tools'; return }
            observed.ip = result.ip
            observed.ipSource = 'tools'
            observed.reached = 'ip'
            if (stage === 'ip') return
            if (await isOpen(result.ip, port, Math.max(1, Math.min(1500, remaining())), stop)) {
              observed.reached = 'port'
              return
            }
          }
        }
      }
      await delay(Math.max(1, Math.min(intervalMs, remaining())), undefined, { signal: stop })
    }
  }
  let cancel
  try {
    // Discovery (including older vmrun versions) may not itself be cancellable.
    if (!stop.aborted) await Promise.race([poll(), new Promise(resolve => {
      cancel = resolve
      stop.addEventListener('abort', resolve, { once: true })
    })])
  } catch (error) {
    if (!stop.aborted) throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    if (cancel) stop.removeEventListener('abort', cancel)
  }
  const ok = observed.reached === stage && !stop.aborted
  return { ok, stage, ...observed, port: stage === 'port' ? port : undefined,
    elapsedMs: Date.now() - start, reason: ok ? 'ready' : signal?.aborted ? 'cancelled' : 'timeout' }
}
