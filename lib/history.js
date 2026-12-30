import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { replaceFile } from './files.js'
import { vmxKey } from './store.js'

const context = new AsyncLocalStorage()

export function recordTarget(vmx) {
  const event = context.getStore()
  if (event) event.vmx = vmx
}

export function recordOutcome(value) {
  const event = context.getStore()
  if (event && value) {
    if (value.accepted && value.task?.id) event.deferred = true
    if (['executed', 'unknown'].includes(value.status) || value.reason === 'unconfirmed' || (value.indeterminate && !value.confirmed) || event.result === 'unconfirmed') event.result = 'unconfirmed'
    else if (value.ok === false || value.kind === 'error' || value.error) event.result = 'failed'
  }
  return value
}

// Store only bounded, explicitly selected fields. No request bodies, command output or errors.
export class History {
  #pending = Promise.resolve()
  #lastSample = new Map()
  constructor(dir, { audit = true, cpuAlert = 90, rssAlertMB = 8192, logger } = {}) {
    this.dir = dir
    this.enabled = audit
    this.cpu = cpuAlert
    this.memory = rssAlertMB * 1048576
    this.logger = logger
  }

  async #read(file) {
    try {
      const rows = JSON.parse(await readFile(path.join(this.dir, file), 'utf8'))
      return Array.isArray(rows) ? rows : []
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      return []
    }
  }

  #append(file, rows, limit) {
    this.#pending = this.#pending.then(async () => {
      await mkdir(this.dir, { recursive: true })
      const all = (await this.#read(file)).concat(rows).slice(-limit)
      await replaceFile(path.join(this.dir, file), JSON.stringify(all))
    }).catch(() => this.logger?.warn?.('vm-control: failed to store ' + file))
    return this.#pending
  }

  async trace(channel, action, fn) {
    if (!this.enabled || ['diagnostics', 'audit', 'history', 'help', 'list', 'sshTools', 'vmLogs', 'preflight', 'tasks', 'vm_config.tasks'].includes(action)) return fn()
    const event = { at: new Date().toISOString(), channel, action: /^[a-zA-Z_.-]{1,80}$/.test(action) ? action : 'invalid', result: 'ok' }
    return context.run(event, async () => {
      try {
        const value = await fn()
        recordOutcome(value?.value ?? value)
        return value
      } catch (error) {
        event.result = 'failed'
        throw error
      } finally {
        event.elapsedMs = Date.now() - Date.parse(event.at)
        // A detached operation records its own final outcome. Acceptance is
        // not evidence that VMware finished successfully.
        if (!event.deferred) await this.#append('audit.json', [event], 500)
      }
    })
  }

  async audit(inventory) {
    await this.#pending
    return (await this.#read('audit.json')).filter(e => !e.vmx || inventory.visible(e.vmx)).reverse()
  }

  sample(entries) {
    const at = Date.now()
    const rows = []
    for (const { vmx, resources } of entries) {
      if (!resources || at - (this.#lastSample.get(vmx) ?? 0) < 5000) continue
      this.#lastSample.set(vmx, at)
      const { cpuPercent: cpu, workingSetBytes: rss } = resources
      rows.push({ vmx, at, cpu, rss })
    }
    if (rows.length) return this.#append('metrics.json', rows, 5000)
  }

  alerts({ cpuPercent, workingSetBytes } = {}) {
    return [cpuPercent >= this.cpu && 'CPU', workingSetBytes >= this.memory && 'RSS'].filter(Boolean)
  }

  async trend(vmx) {
    await this.#pending
    const samples = (await this.#read('metrics.json')).filter(s => vmxKey(s.vmx) === vmxKey(vmx)).slice(-180)
    const stats = key => {
      const values = samples.map(s => s[key]).filter(Number.isFinite)
      if (!values.length) return null
      return { peak: Math.max(...values), average: values.reduce((a, b) => a + b, 0) / values.length }
    }
    return { samples, cpu: stats('cpu'), rss: stats('rss'), cpuAlert: this.cpu, rssAlert: this.memory }
  }
}
