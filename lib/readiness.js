import { createConnection, isIP } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { vmxKey } from './store.js'
import { MAX_TIMEOUT_MS } from './vmrun.js'
import { t } from './i18n.js'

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

export const STAGES = ['running', 'tools', 'ip', 'port', 'guest']

export function validateReady(options = {}) {
  const { stage = 'ip', port = 22, ipMode = 'auto', timeoutMs = 240000, intervalMs = 2500, signal } = options
  if (!STAGES.includes(stage)) throw new Error('stage ∈ ' + STAGES.join(', '))
  if (!['auto', 'tools', 'static'].includes(ipMode)) throw new Error('Invalid ipMode')
  portNumber(port)
  integer(timeoutMs, 1, MAX_TIMEOUT_MS, 'timeoutMs')
  integer(intervalMs, 10, 60000, 'intervalMs')
  return { stage, port, ipMode, timeoutMs, intervalMs, signal }
}

// Each poll starts from a fresh list. A reboot must invalidate a previously observed IP.
export async function waitReady(inventory, ref, options = {}) {
  const { stage, port, ipMode, timeoutMs, intervalMs, signal } = validateReady(options)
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
  let toolsOutdated = false
  const poll = async () => {
    const item = await inventory.resolve(ref)
    const usesAddress = ['guest', 'ip', 'port'].includes(stage)
    const staticIp = usesAddress && ipMode !== 'tools' && inventory.staticIps?.get(vmxKey(item.vmx))
    if (usesAddress && ipMode === 'static' && !staticIp) throw new Error('Configure staticIps for this VM first')
    const supported = async cmd => !vmrun.supports || await vmrun.supports(cmd)
    if (!await supported('list')) throw new Error('vmrun unavailable: list')
    const staticOnly = staticIp && (ipMode === 'static' || stage === 'port')
    const needsIp = stage === 'ip' || stage === 'port'
    const canCheckTools = stage !== 'running' && !staticOnly && await supported('checkToolsState')
    const canGetIp = canCheckTools && await supported('getGuestIPAddress')
    if (!staticIp && stage !== 'running' && !canCheckTools) throw new Error('vmrun unavailable: checkToolsState')
    if (!staticIp && needsIp && !canGetIp) throw new Error('vmrun unavailable: getGuestIPAddress')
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
          // 静态地址是已知配置：先记录目标，再探测端口。如果超时或取消恰好发生在
          // TCP 探测期间，结果仍能说明等待的是哪个 IP 与端口，而不是只剩 reached。
          Object.assign(observed, { ip: staticIp, ipSource: 'static', port, portOpen: false })
          const open = await isOpen(staticIp, port, Math.max(1, Math.min(1500, remaining())), stop)
          if (stop.aborted) return
          observed.portOpen = open
          if (open) {
            observed.reached = stage
            observed.readyVia = 'tcp'
            return
          }
          if (toolsOutdated || !canCheckTools || (needsIp && !canGetIp)) {
            await delay(Math.max(1, Math.min(intervalMs, remaining())), undefined, { signal: stop })
            continue
          }
        }
        const tools = await vmrun.toolsState(item.vmx, opts())
        if (stop.aborted) return
        // An explicit version error cannot be fixed by polling. A static
        // endpoint in auto mode can still become reachable independently.
        toolsOutdated = tools.error?.category === 'tools-outdated'
        if (toolsOutdated && !staticIp) return
        observed.tools = tools.ok ? tools.state : ''
        const running = /^running$/i.test(observed.tools.trim())
        // Some versions only report Installed. A valid IP returned by Tools is independent confirmation.
        if (running || /^installed$/i.test(observed.tools.trim())) {
          if (running) observed.reached = 'tools'
          if (!needsIp && running) {
            observed = { reached: stage, tools: observed.tools, readyVia: 'tools' }
            return
          }
          const result = canGetIp ? await vmrun.guestIp(item.vmx, opts()) : undefined
          if (stop.aborted) return
          toolsOutdated = result?.error?.category === 'tools-outdated'
          if (toolsOutdated && !staticIp) return
          if (result?.ok && isIP(result.ip)) {
            if (!needsIp) {
              observed = { reached: stage, tools: observed.tools, readyVia: 'tools' }
              return
            }
            observed = { reached: 'ip', tools: observed.tools, ip: result.ip, ipSource: 'tools', readyVia: 'tools' }
            if (stage === 'ip') return
            if (await isOpen(result.ip, port, Math.max(1, Math.min(1500, remaining())), stop)) {
              observed.reached = 'port'
              observed.readyVia = 'tcp'
              observed.portOpen = true
              return
            }
          }
        }
      } else toolsOutdated = false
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
  const reason = ok ? 'ready' : signal?.aborted ? 'cancelled'
    : toolsOutdated && !observed.ip ? 'tools-outdated' : 'timeout'
  // A static address is a TCP target only. It cannot prove Tools is running.
  if (reason === 'timeout' || reason === 'tools-outdated') {
    observed.waitingFor = observed.reached === 'none' ? 'running'
      : observed.ip ? 'port' : observed.reached === 'tools' ? 'ip' : 'tools'
    if (toolsOutdated && observed.ip) observed.toolsError = 'tools-outdated'
    if (['tools', 'ip'].includes(observed.waitingFor)) {
      observed.hint = (toolsOutdated ? t('err.catToolsOutdated') + ' ' : '') + t('vm.readySshHint')
    }
  }
  return { ok, stage, ...observed, port: stage === 'port' ? port : observed.port,
    elapsedMs: Date.now() - start, reason }
}
