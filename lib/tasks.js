import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { inspect, replaceFile } from './files.js'
import { outcomeState, recordOutcome, recordTarget } from './history.js'
import { t } from './i18n.js'
import { vmxKey } from './store.js'
import { isEnvironmentTask } from './environments.js'

// These operations have bounded, non-secret summaries. In particular, never
// run an arbitrary guest script or replay a stored request as a background job.
const actions = new Set([
  'createVm', 'clone', 'importOvf', 'exportOvf', 'downloadPhotonVM',
  'createDisk', 'diskMaintenance', 'upgradevm', 'installTools',
  'uploadDirectory', 'downloadDirectory', 'CopyFileFromHostToGuest', 'CopyFileFromGuestToHost',
])
export const isTaskAction = action => actions.has(action) || isEnvironmentTask(action)
const phases = new Set(['checking', 'disk', 'clone', 'import', 'export', 'verify', 'register',
  'attach', 'maintenance', 'upgrade', 'install', 'download', 'transfer', 'cleanup', 'members'])
const channels = new Set(['settings', 'tool', 'command', 'api'])
const statuses = new Set(['running', 'succeeded', 'failed', 'unknown'])
const reasons = new Set(['interrupted', 'aborted', 'timeout', 'unconfirmed', 'partial', 'busy',
  'destination', 'name', 'invalid', 'permission', 'space', 'unavailable', 'vm-state',
  'credentials', 'tools', 'snapshot', 'protected', 'verify', 'tool', 'failed', 'storage'])
const validId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
const number = value => Number.isSafeInteger(value) && value >= 0
const localPath = value => typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value) && !/[\0\r\n]/.test(value)
const limit = 200
const persistAttempts = 3
const persistRetryDelay = 200
const centers = new WeakMap()
const vmFiles = row => row.members ? row.members.map(member => member.vmx) : [row.vmx, row.targetVmx].filter(Boolean)

function interruptedMembers(members) {
  return members.map(member => ({
    vmx: member.vmx,
    status: member.status === 'pending' ? 'skipped' : member.status === 'running' ? 'unknown' : member.status,
  }))
}

// One service per Inventory, shared by the host's tools, command and HTTP
// handlers (also when the web service is reattached).
export function taskCenter(inventory, logger) {
  if (!centers.has(inventory)) centers.set(inventory, new TaskCenter(inventory, logger))
  return centers.get(inventory)
}

function reasonFor(error, phase) {
  // Never persist an exception, raw tool output or an unrecognised error code.
  if (error?.name === 'AbortError') return 'aborted'
  if (error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT') return 'timeout'
  if (error?.code === 'ENOSPC') return 'space'
  if (['EPERM', 'EACCES', 'EROFS'].includes(error?.code)) return 'permission'
  if (error?.code === 'EEXIST') return 'destination'
  if (reasons.has(error?.category)) return error.category
  const message = String(error?.message ?? '')
  if (/VM is busy|lock still present/i.test(message)) return 'busy'
  if (/powered off|must be running/.test(message)) return 'vm-state'
  if (/destination|outside the source|already registered|outside exchangeRoot|path inside exchangeRoot|slot already in use/i.test(message)) return 'destination'
  if (/snapshot/i.test(message)) return 'snapshot'
  if (/encrypted|TPM-equipped/.test(message)) return 'protected'
  if (/^Configure (?:vdiskmanagerPath|ovftoolPath|exchangeRoot)|^vmrun unavailable/.test(message)) return 'unavailable'
  if (/guestCredentials|Guest credential/.test(message)) return 'credentials'
  if (/VMware Tools/.test(message)) return 'tools'
  if (/^Invalid .*name|^Unknown guest|^Expected |^Invalid |^Memory must|^Windows 11 requires|^Select a non-empty/.test(message)) return 'invalid'
  if (phase === 'verify') return 'verify'
  return phase === 'checking' ? 'failed' : 'tool'
}

function counts(value) {
  const result = {}
  for (const key of ['completed', 'total', 'bytes', 'files', 'directories', 'capacityGB']) {
    if (number(value?.[key])) result[key] = value[key]
  }
  return result
}

// Runtime-only persistence markers must never be written into the task file.
function persistable(row) {
  const record = { ...row }
  delete record.persisted
  delete record.persistError
  delete record.canRetryPersist
  delete record.storageError
  return record
}

function summary(action, value) {
  const result = counts(value)
  for (const key of ['registered', 'installationRequired', 'cleaned']) {
    if (typeof value?.[key] === 'boolean') result[key] = value[key]
  }
  if ((value?.warning && value.guestOS === 'windows11-64') || value?.windows11 === true) result.windows11 = true
  if (value?.status === 'installer-requested') result.status = value.status
  if (['full', 'linked'].includes(value?.cloneType)) result.cloneType = value.cloneType
  if (['expand', 'compact', 'defrag'].includes(value?.operation)) result.operation = value.operation
  if (['ova', 'ovf'].includes(value?.packageFormat)) result.packageFormat = value.packageFormat
  if (['exportOvf', 'createDisk', 'diskMaintenance'].includes(action) && localPath(value?.file)) result.file = value.file
  if (['createDisk', 'upgradevm'].includes(action) && localPath(value?.backupPath)) result.backupPath = value.backupPath
  return result
}

// Read only known fields, even for a locally edited or partially corrupt file.
// Both endpoints must remain visible after a policy change (not just the source).
function restore(row, id) {
  if (row?.version !== 1 || row.id !== id || !isTaskAction(row.action) || !channels.has(row.channel)
    || !statuses.has(row.status) || !phases.has(row.phase) || !number(row.startedAt) || !number(row.updatedAt)
    || (row.status !== 'running' && !number(row.finishedAt))
    || (row.status === 'failed' || row.status === 'unknown') && !reasons.has(row.reason)) throw new Error('Invalid task')
  const { action, channel, status, phase, startedAt, updatedAt } = row
  const task = { version: 1, id, action, channel, status, phase, startedAt, updatedAt }
  if (isEnvironmentTask(action)) {
    if (typeof row.environmentName !== 'string' || row.environmentName.length > 64
      || !Array.isArray(row.members) || !row.members.length || row.members.length > 1000
      || row.members.some(m => !localPath(m?.vmx) || !(statuses.has(m.status) || ['pending', 'skipped'].includes(m.status)))) {
      throw new Error('Invalid task members')
    }
    task.environmentName = row.environmentName
    task.members = interruptedMembers(row.members)
  } else if (!['createVm', 'importOvf', 'downloadPhotonVM'].includes(action)) {
    if (!localPath(row.vmx)) throw new Error('Invalid source VM')
    task.vmx = row.vmx
  }
  if (['createVm', 'importOvf', 'clone'].includes(action)) {
    if (!localPath(row.targetVmx)) throw new Error('Invalid target VM')
    task.targetVmx = row.targetVmx
  }
  if (localPath(row.destination)) task.destination = row.destination
  if (number(row.percent) && row.percent <= (status === 'succeeded' ? 100 : 99)) task.percent = row.percent
  if (row.progress) task.progress = counts(row.progress)
  if (status === 'running') {
    // The file records the last observation, not a work queue. Never write
    // over another process's live record or infer success from partial files.
    task.status = 'unknown'
    task.reason = 'interrupted'
  } else {
    task.finishedAt = row.finishedAt
    if (row.result) task.result = summary(action, row.result)
    if (status !== 'succeeded') task.reason = row.reason
  }
  return task
}

export class TaskCenter {
  #rows = new Map()
  #active = new Map()
  #ready
  #closed = false
  #warning = false
  #admissions = Promise.resolve()
  #replace
  #retryDelayMs
  #retries = new Map()
  #foreignRunning = new Set()

  constructor(inventory, logger, { replaceFile: replace = replaceFile, retryDelayMs = persistRetryDelay } = {}) {
    this.inventory = inventory
    this.logger = logger
    this.dir = path.join(inventory.store.dir, 'tasks')
    this.#replace = replace
    this.#retryDelayMs = retryDelayMs
  }

  #file(id) { return path.join(this.dir, id + '.json') }

  #warn() {
    if (!this.#warning) this.logger?.warn?.('vm-control: task history incomplete')
    this.#warning = true
  }

  async #load() {
    const dir = await inspect(this.dir)
    if (!dir) return
    if (!dir.isDirectory()) throw new Error('Invalid task directory')
    for (const file of await readdir(this.dir, { withFileTypes: true })) {
      const id = file.name.slice(0, -5)
      if (!file.name.endsWith('.json') || !validId(id)) continue
      try {
        if (!file.isFile() || (await inspect(this.#file(id)))?.size > 524288) throw new Error('Invalid task file')
        const raw = JSON.parse(await readFile(this.#file(id), 'utf8'))
        const task = restore(raw, id)
        // restore() only changes this instance's in-memory copy. Remember files
        // that were live on disk so trim neither deletes nor charges them.
        if (raw?.status === 'running') this.#foreignRunning.add(id)
        this.#rows.set(id, task)
      } catch { this.#warn() }
    }
    await this.#trim()
  }

  async #refreshInterrupted() {
    // Another instance may still be updating its live record. Re-read those
    // before cleanup: keep protecting them while the disk says running, and
    // refresh the in-memory copy once they actually reached a terminal state.
    for (const id of [...this.#foreignRunning]) {
      if (this.#rows.get(id)?.status === 'running') continue
      try {
        const meta = await inspect(this.#file(id))
        if (!meta) { this.#foreignRunning.delete(id); continue }
        if (!meta.isFile() || meta.size > 524288) { this.#warn(); continue }
        const disk = JSON.parse(await readFile(this.#file(id), 'utf8'))
        if (disk?.status === 'running') continue
        const original = this.#rows.get(id)
        const updated = restore(disk, id)
        if (updated.startedAt !== original.startedAt || updated.action !== original.action) {
          this.#warn()
          continue
        }
        this.#rows.set(id, updated)
        this.#foreignRunning.delete(id)
      } catch (error) {
        if (error?.code === 'ENOENT') this.#foreignRunning.delete(id)
        else this.#warn()
      }
    }
  }

  async #trim() {
    await this.#refreshInterrupted()
    const finished = [...this.#rows.values()].filter(row => row.status !== 'running' && !this.#foreignRunning.has(row.id))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    if (finished.length <= limit) return
    for (const row of finished.slice(limit)) {
      // Never unlink a record that is still running on disk, even when this
      // instance loaded it earlier as an interrupted terminal row. Unreadable
      // or malformed files are kept conservatively.
      try {
        const meta = await inspect(this.#file(row.id))
        if (!meta) {
          this.#rows.delete(row.id)
          continue
        }
        if (!meta.isFile() || meta.size > 524288) {
          this.#warn()
          continue
        }
        const disk = JSON.parse(await readFile(this.#file(row.id), 'utf8'))
        if (disk?.status === 'running') continue
        if (disk?.id !== row.id || !['succeeded', 'failed', 'unknown'].includes(disk?.status)) {
          this.#warn()
          continue
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') this.#warn()
        continue
      }
      this.#rows.delete(row.id)
      try { await unlink(this.#file(row.id)) } catch (error) { if (error.code !== 'ENOENT') this.#warn() }
    }
  }

  async ready() {
    this.#ready ??= this.#load().catch(() => { this.#warn() })
    await this.#ready
  }

  #visible(row) {
    const files = vmFiles(row)
    return files.length ? files.every(file => this.inventory.visible(file)) : !this.inventory.allowed
  }

  async list({ taskId, limit: count } = {}) {
    if (taskId !== undefined && !validId(taskId)) throw new Error(t('task.invalidId'))
    await this.ready()
    if (this.#foreignRunning.size) await this.#refreshInterrupted()
    const visible = [...this.#rows.values()].filter(row => this.#visible(row))
    const rows = visible.filter(row => !taskId || taskId === row.id)
      .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.startedAt - a.startedAt)
    const tasks = rows.slice(0, count ?? rows.length).map(row => {
      const task = structuredClone(row)
      const job = this.#active.get(row.id)
      if (job?.background && !job.settled && row.status === 'running') {
        if (job.controller.signal.aborted) task.cancelRequested = true
        else task.canCancel = true
      }
      return task
    })
    const unpersisted = visible.filter(row => row.persisted === false).length
    return { tasks, total: rows.length, running: rows.filter(row => row.status === 'running').length,
      unknown: rows.filter(row => row.status === 'unknown').length, unpersisted,
      warning: this.#warning || unpersisted > 0 }
  }

  // Only the owning instance can interrupt a detached job. Do not publish a
  // terminal state or release reservations until the worker actually settles.
  async cancel(id, authorize) {
    if (!validId(id)) throw new Error(t('task.invalidId'))
    await this.ready()
    const job = this.#active.get(id)
    if (!job?.background || job.settled || !this.#visible(job.row)) throw new Error(t('vm.taskNotFound'))
    if (this.inventory.readOnly || authorize(job.row.action) !== true
      || vmFiles(job.row).some(file => this.inventory.writable?.(file) === false)) {
      throw new Error(t('vm.permissionDenied', { scope: 'cancelTask' }))
    }
    job.controller.abort()
    return { cancelRequested: true, taskId: id }
  }

  // Rewrite only this task's own terminal record; never re-run the operation.
  // Attempts are bounded with exponential backoff.
  async retryPersist(id) {
    if (!validId(id)) throw new Error(t('task.invalidId'))
    await this.ready()
    const row = this.#rows.get(id)
    if (!row || !this.#visible(row)) throw new Error('Task not found')
    const pending = this.#retries.get(id)
    if (pending) return pending
    if (row.status === 'running') throw new Error('Task has not finished')
    if (row.persisted !== false) return { persisted: true, task: structuredClone(row) }
    const retry = this.#retryPersist(row).finally(() => this.#retries.delete(id))
    this.#retries.set(id, retry)
    return retry
  }

  async #retryPersist(row) {
    let saved = false
    for (let attempt = 0; attempt < persistAttempts; attempt++) {
      if (attempt) await delay(this.#retryDelayMs * 2 ** (attempt - 1))
      try {
        await this.#replace(this.#file(row.id), JSON.stringify(persistable(row)))
        saved = true
        break
      } catch {
        this.logger?.warn?.('vm-control: task result could not be saved')
      }
    }
    if (saved) {
      delete row.persisted
      delete row.persistError
      delete row.canRetryPersist
      delete row.storageError
    } else {
      row.persisted = false
      row.persistError = 'storage'
      row.canRetryPersist = true
    }
    return { persisted: saved, task: structuredClone(row) }
  }

  async close() {
    this.#closed = true
    await this.#admissions
    const active = [...this.#active.values()]
    for (const job of active) job.controller.abort()
    await Promise.allSettled(active.map(job => job.done))
  }

  async #admit(meta, work, { signal, background, requestId }) {
    await this.ready()
    signal?.throwIfAborted()
    if (this.#closed) throw new Error(t('task.closed'))
    const id = requestId ?? randomUUID()
    if (!validId(id) || !channels.has(meta.channel) || !isTaskAction(meta.action)) throw new Error(t('task.invalidId'))
    if (this.#rows.has(id)) throw new Error(t('task.duplicate'))
    const now = Date.now()
    const row = { version: 1, id, ...meta, status: 'running', phase: 'checking', startedAt: now, updatedAt: now }
    if (!this.#visible(row)) throw new Error(t('vm.permissionDenied', { scope: 'allowVms' }))
    for (const current of this.#active.values()) {
      const other = current.row
      const vms = new Set(vmFiles(other).map(vmxKey))
      if (vmFiles(row).some(file => vms.has(vmxKey(file)))
        || (row.destination && other.destination && vmxKey(row.destination) === vmxKey(other.destination))
        || (row.targetVmx && other.targetVmx && path.basename(row.targetVmx).toLowerCase() === path.basename(other.targetVmx).toLowerCase())) {
        throw new Error(t('task.busy'))
      }
    }
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      if (!(await inspect(this.dir))?.isDirectory()) throw new Error('Invalid task directory')
      // Reserve the id and persist intent *before* any VM side effect.
      const data = JSON.stringify(row)
      if (Buffer.byteLength(data) > 480 * 1024) throw new Error('Task too large')
      await writeFile(this.#file(id), data, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error(t('task.duplicate'))
      throw new Error(t('task.storage'))
    }
    this.#rows.set(id, row)
    const controller = new AbortController()
    // A settings page disconnect must not cancel an accepted job. Synchronous
    // callers keep their original signal and receive their usual return value.
    const abort = () => controller.abort()
    if (!background) signal?.addEventListener('abort', abort, { once: true })
    if (this.#closed || signal?.aborted) controller.abort()
    const job = { row, controller, background }
    this.#active.set(id, job)
    job.done = this.#execute(job, work, background).finally(() => {
      signal?.removeEventListener('abort', abort)
      this.#active.delete(id)
    })
    // Consume detached errors here; the persisted outcome is the UI response.
    job.done.catch(() => {})
    return { done: job.done, task: structuredClone(row) }
  }

  async run(meta, work, options) {
    const admitted = this.#admissions.then(() => this.#admit(meta, work, options))
    this.#admissions = admitted.then(() => {}, () => {})
    const { done, task } = await admitted
    return options.background ? { accepted: true, task } : done
  }

  async #execute(job, work, background) {
    const { row, controller } = job
    const { signal } = controller
    let pending = Promise.resolve()
    let lastWrite = 0
    const save = (snapshot = row) => {
      lastWrite = Date.now()
      const data = JSON.stringify(persistable(snapshot))
      pending = pending.then(() => this.#replace(this.#file(row.id), data)).then(
        () => true,
        () => {
          snapshot.storageError = true
          return false
        },
      )
      return pending
    }
    let outcome
    const progress = (phase, details) => {
      if (outcome || !phases.has(phase)) return
      const changed = phase !== row.phase
      if (changed) {
        // percent/progress belong to the previous phase only.
        delete row.percent
        delete row.progress
      }
      row.phase = phase
      if (details) {
        const next = counts(details)
        if (Object.keys(next).length) row.progress = next
        else delete row.progress
      }
      row.updatedAt = Date.now()
      if (changed || row.updatedAt - lastWrite >= 1000) {
        save().then(saved => { if (!saved) this.#warn() })
      }
    }
    const onPercent = percent => {
      if (!number(percent) || percent >= 100 || outcome || percent <= (row.percent ?? -1)) return
      row.percent = percent
      progress(row.phase)
    }
    const checkpoint = async (index, status) => {
      if (row.phase !== 'members') {
        row.phase = 'members'
        delete row.percent
      }
      row.members[index].status = status
      row.progress = { completed: index + Number(status !== 'running'), total: row.members.length }
      row.updatedAt = Date.now()
      // Leave enough evidence to distinguish a command in flight at a crash
      // from later members that never received a command.
      const saved = await save()
      if (!saved || row.storageError) {
        this.#warn()
        if (status === 'running') row.members[index].status = 'skipped'
        throw Object.assign(new Error(t('task.storage')), { category: 'storage' })
      }
    }
    const execute = async () => {
      recordTarget(row.vmx ?? row.targetVmx)
      signal.throwIfAborted()
      try {
        const value = await work({ signal, progress, onPercent, checkpoint })
        // A worker can ignore cancellation or finish while its process exits.
        // A late zero exit is not proof that the requested operation finished.
        return recordOutcome(signal.aborted
          ? { ok: false, reason: 'unconfirmed', aborted: true }
          : value)
      } catch (error) {
        if (signal.aborted) recordOutcome({ aborted: true })
        throw error
      } finally {
        job.settled = true
      }
    }
    try {
      const value = background && this.inventory.history
        ? await this.inventory.history.trace(row.channel, row.action, execute) : await execute()
      outcome = { result: summary(row.action, value) }
      const state = outcomeState(value)
      if (state === 'unconfirmed') {
        outcome.status = 'unknown'
        outcome.reason = this.#closed ? 'interrupted' : value.timedOut ? 'timeout' : value.aborted || value.reason === 'cancelled' ? 'aborted' : 'unconfirmed'
      } else if (state === 'ok' && value?.ok === true) {
        outcome.status = 'succeeded'
        outcome.percent = 100
      } else {
        outcome.status = 'failed'
        outcome.reason = reasons.has(value?.reason) ? value.reason : 'failed'
      }
      return value
    } catch (error) {
      const reason = this.#closed ? 'interrupted' : signal.aborted ? 'aborted' : reasonFor(error, row.phase)
      outcome = { reason, status: ['interrupted', 'timeout', 'aborted', 'unconfirmed'].includes(reason) ? 'unknown' : 'failed' }
      throw error
    } finally {
      // Readers must not observe a terminal state before the last write
      // settles. Otherwise closing DSH right after seeing success can lose it.
      const finishedAt = Date.now()
      const finished = { ...row, ...outcome, finishedAt, updatedAt: finishedAt }
      if (row.members) finished.members = interruptedMembers(row.members)
      delete finished.storageError
      delete finished.persisted
      delete finished.persistError
      delete finished.canRetryPersist
      const saved = await save(finished)
      if (!saved) {
        // Keep the in-memory result for the UI, but never present it as saved.
        finished.persisted = false
        finished.persistError = 'storage'
        finished.canRetryPersist = true
        finished.storageError = true
        this.logger?.warn?.('vm-control: task result could not be saved')
      }
      this.#rows.set(row.id, finished)
      await this.#trim()
    }
  }
}
