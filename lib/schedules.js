import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { blockedBackup, inspect, replaceFile } from './files.js'
import { changePolicy, configured, policies, scheduleKey, scheduleRoot } from './schedule-policy.js'
import { vmxKey } from './store.js'

const validId = id => typeof id === 'string' && /^dsh-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
const baseDir = (inventory, vmx) => path.join(scheduleRoot(inventory),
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
  const file = path.join(dir, id + '.bak')
  if (await inspect(file + '.invalid')) return file + '.invalid'
  if (await inspect(file)) return file
  // Neither the backup nor its archived variant is on disk: refuse to hand
  // out a path that callers would treat as a missing/empty backup.
  throw missingBackup()
}

// A backup whose bytes (and archived variant) are gone is unusable, not a
// valid empty diff. Keep a stable code so callers can localize the message.
function missingBackup() {
  const error = new Error('Scheduled backup file is missing')
  error.code = 'backup-missing'
  return error
}

export async function scheduledBackups(inventory, vmx) {
  const dir = baseDir(inventory, vmx)
  const rows = await records(dir, 'backup')
  // Disk deletion must also protect a published backup awaiting index recovery.
  const { pending } = await readState(dir, 'backup')
  if (pending && !rows.some(r => r.id === pending.id) && await inspect(path.join(dir, pending.id + '.bak'))) {
    rows.push({ id: pending.id })
  }
  // Keep missing rows in the list so recovery review can still report them,
  // but mark them instead of presenting them as usable backups.
  const result = []
  for (const { id } of rows) {
    const file = path.join(dir, id + '.bak')
    const missing = !await inspect(file) && !await inspect(file + '.invalid')
    result.push(missing ? { id, file, missing: true } : { id, file })
  }
  return result
}

async function invalidBackup(dir, id) {
  const file = path.join(dir, id + '.bak')
  if (await inspect(file + '.invalid')) return true
  return !!await inspect(file) && await blockedBackup(file)
}

// Distinguish missing files from archived/blocked backups. Missing entries
// count as invalidated for existing consumers, while `missing` lets newer UI
// explain that the file is gone. invalidBackup stays untouched for prune,
// which must keep skipping missing entries instead of treating them invalid.
async function backupState(dir, id) {
  const file = path.join(dir, id + '.bak')
  if (await inspect(file + '.invalid')) return { missing: false, invalidated: true }
  if (!await inspect(file)) return { missing: true, invalidated: true }
  try {
    return { missing: false, invalidated: await blockedBackup(file) }
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true, invalidated: true }
    throw error
  }
}

// The product index stays compatible with existing backup/recovery tools.
// Persist intent before touching VMware and publish the index before success.
const stateFile = (dir, kind) => path.join(dir, kind + '.state.json')
const active = new Set()
const failureCodes = new Set(['busy', 'permission', 'space', 'offline', 'locked', 'target', 'verify',
  'vmrun-missing', 'vm-missing', 'vm-state', 'encrypted', 'bad-host-type', 'unsupported',
  'snapshot', 'backup', 'cleanup', 'storage', 'timeout', 'interrupted'])

function reason(error, fallback) {
  if (failureCodes.has(error.category)) return error.category
  if (error.code === 'ENOSPC') return 'space'
  if (['EPERM', 'EACCES', 'EROFS'].includes(error.code)) return 'permission'
  if (error.code === 'ETIMEDOUT' || error.name === 'TimeoutError') return 'timeout'
  if (error.message === 'VM is busy') return 'busy'
  if (error.message === 'VM must be powered off and verified by vmrun') return 'offline'
  if (error.message === 'Disk or memory lock still present') return 'locked'
  if (error.message === 'Cannot verify scheduled snapshot') return 'verify'
  return fallback
}

async function readState(dir, kind) {
  const file = stateFile(dir, kind)
  const stat = await inspect(file)
  if (!stat) return { cleanup: {}, attempts: [] }
  if (!stat.isFile()) throw new Error('Invalid schedule state')
  const state = JSON.parse(await readFile(file, 'utf8'))
  const number = n => Number.isSafeInteger(n) && n >= 0
  const valid = s => s && typeof s === 'object' && !Array.isArray(s)
    && ['lastAttemptAt', 'lastSuccessAt', 'lastFailureAt', 'retryAt', 'consecutiveFailures'].every(k => s[k] === undefined || number(s[k]))
    && (s.lastFailureReason === undefined || failureCodes.has(s.lastFailureReason))
  if (!valid(state) || !valid(state.cleanup) || !Array.isArray(state.attempts)
    || state.attempts.some(a => !number(a?.at) || !number(a.endedAt) || !['create', 'cleanup'].includes(a.phase)
      || !(a.outcome === 'ok' || failureCodes.has(a.outcome)))
    || (state.cleanup.pending !== undefined && state.cleanup.pending !== true)
    || (state.pending !== undefined && (!validId(state.pending?.id) || !number(state.pending.at) || !number(state.pending.due)))
    || ['nextDueAt', 'lastSkippedAt', 'lastMissedAt', 'missedRuns'].some(k => state[k] !== undefined && !number(state[k]))) {
    throw new Error('Invalid schedule state')
  }
  return state
}

function dueTime(job, state, items, now) {
  if (state.pending) return state.pending.due
  if (state.intervalMinutes === job.intervalMinutes && state.nextDueAt !== undefined) return state.nextDueAt
  const last = state.lastSuccessAt ?? items.at(-1)?.at
  return last === undefined ? now : last + job.intervalMinutes * 60000
}

function nextAttempt(state, due) {
  return state.retryAt ?? state.pending?.at ?? due
}

function disabledReason(job, inventory, permissions) {
  if (!job) return 'disabled'
  if (job.paused) return 'paused'
  if (!permissions?.schedule || (job.kind === 'snapshot' && !permissions.snapshot)) return 'permission'
  if (!inventory.writable(job.vm)) return 'readOnly'
}

function summary(s) {
  const { lastAttemptAt, lastSuccessAt, lastFailureAt, lastFailureReason, consecutiveFailures = 0, retryAt } = s
  return { lastAttemptAt, lastSuccessAt, lastFailureAt, lastFailureReason, consecutiveFailures, retryAt }
}

export async function scheduleInfo(inventory, vmx, config, permissions) {
  const dir = baseDir(inventory, vmx)
  const result = {}
  const settings = await policies(inventory, config).catch(() => null)
  const now = Date.now()
  for (const kind of ['snapshot', 'backup']) {
    const key = scheduleKey(vmx, kind)
    const job = settings?.jobs.get(key)
    const row = result[kind] = {
      configured: !!job, overridden: !!settings?.local.has(key), paused: !!job?.paused,
      intervalMinutes: job?.intervalMinutes, keep: permissions?.retention ? job?.keep : undefined,
      missedPolicy: job?.missedPolicy ?? 'once', items: [], enabled: false,
      canManage: !!settings && permissions?.schedule === true && inventory.writable(vmx),
      canRun: kind !== 'snapshot' || permissions?.snapshot === true,
      retentionAllowed: permissions?.retention === true,
    }
    try {
      const items = await records(dir, kind)
      if (kind === 'backup') {
        for (const item of items) {
          const state = await backupState(dir, item.id)
          if (state.missing) item.missing = true
          if (state.invalidated) item.invalidated = true
        }
      }
      row.items = items.slice().reverse()
      const state = await readState(dir, kind)
      const skipReason = settings ? disabledReason(job, inventory, permissions) : 'storage'
      const due = job && dueTime(job, state, items, now)
      const running = active.has(stateFile(dir, kind))
      const enabled = !skipReason
      Object.assign(row, summary(state), {
        enabled, skipReason, running, pending: !!state.pending,
        lastSuccessAt: state.lastSuccessAt ?? items.at(-1)?.at,
        nextDueAt: due, nextRunAt: enabled ? nextAttempt(state, due) : undefined,
        lastSkippedAt: state.lastSkippedAt, lastMissedAt: state.lastMissedAt, missedRuns: state.missedRuns,
        cleanup: { ...summary(state.cleanup), pending: !!state.cleanup.pending,
          enabled: enabled && row.retentionAllowed && !!row.keep },
        attempts: state.attempts.slice(-20).reverse().map(({ phase, at, endedAt, outcome }) => ({ phase, at, endedAt, outcome })),
      })
    } catch {
      row.skipReason = 'storage'
      row.canRun = false
    }
  }
  return { schedules: result }
}

async function snapshotExists(inventory, vmx, id) {
  const list = await inventory.snapshots(vmx)
  if (!list.ok || !Array.isArray(list.snapshots)) throw new Error('Cannot verify scheduled snapshot')
  const matches = list.snapshots.filter(s => s.name === id)
  if (matches.length > 1) throw new Error('Cannot verify scheduled snapshot')
  return matches.length === 1
}

async function publish(inventory, vmx, kind, dir, pending, recovering, signal) {
  const { id } = pending
  if (kind === 'snapshot') {
    if (recovering && await snapshotExists(inventory, vmx, id)) return
    signal?.throwIfAborted()
    const result = await inventory.createSnapshot(vmx, id, { signal })
    if (!result.ok) throw Object.assign(new Error('Snapshot failed'), { category: result.result?.category })
  } else {
    const file = path.join(dir, id + '.bak')
    const existing = await inspect(file) ?? await inspect(file + '.invalid')
    if (recovering && existing?.isFile()) return
    if (existing) throw new Error('Invalid backup target')
    await inventory.requireStopped(vmx, signal)
    const bytes = await readFile(vmx)
    signal?.throwIfAborted()
    await replaceFile(file, bytes)
  }
}

async function prune(inventory, vmx, job, dir, signal) {
  // Only owned IDs qualify. Archived backups do not consume a usable slot.
  const items = await records(dir, job.kind)
  const eligible = []
  const missing = new Set()
  for (const item of items) {
    if (job.kind === 'backup') {
      const stat = await inspect(path.join(dir, item.id + '.bak'))
      if (await invalidBackup(dir, item.id)) continue
      if (!stat) { missing.add(item); continue }
      if (!stat.isFile()) throw new Error('Invalid backup file')
    }
    eligible.push(item)
  }
  const expired = eligible.slice(0, Math.max(0, eligible.length - job.keep))
  // A crash between unlink and index publication leaves a missing entry.
  for (const item of [...missing, ...expired]) {
    signal?.throwIfAborted()
    if (job.kind === 'snapshot') {
      if (await snapshotExists(inventory, vmx, item.id)) {
        const result = await inventory.deleteSnapshot(vmx, item.id, { children: false, signal })
        if (!result.ok) throw Object.assign(new Error('Snapshot cleanup failed'), { category: result.category })
      }
    } else if (!missing.has(item)) {
      const file = path.join(dir, item.id + '.bak')
      const stat = await inspect(file)
      if (stat && !stat.isFile()) throw new Error('Invalid backup file')
      if (stat) await unlink(file)
    }
    items.splice(items.indexOf(item), 1)
    await replaceFile(path.join(dir, job.kind + '.json'), JSON.stringify(items))
  }
}

// Schedule updates and automatic/manual attempts share the same per-job guard.
async function guarded(inventory, vm, kind, task) {
  const key = stateFile(baseDir(inventory, vm), kind)
  if (active.has(key)) throw new Error('Schedule is busy')
  active.add(key)
  try { return await task() } finally { active.delete(key) }
}

async function runJob(inventory, job, permissions, clock, signal, manual = false) {
  const { vm, kind, intervalMinutes } = job
  const dir = baseDir(inventory, vm)
  const state = await readState(dir, kind)
  const items = await records(dir, kind)
  const save = () => replaceFile(stateFile(dir, kind), JSON.stringify(state))
  const saveIndex = () => replaceFile(path.join(dir, kind + '.json'), JSON.stringify(items))
  const period = intervalMinutes * 60000
  const backoff = Math.min(period, 300000)
  const now = clock()
  const due = dueTime(job, state, items, now)
  const retain = permissions.retention === true && !!job.keep
  const cleanup = state.cleanup
  const cleanupDue = () => retain && cleanup.pending && !(cleanup.retryAt > clock())
  let create = manual || nextAttempt(state, due) <= now
  if (!create && !cleanupDue()) return
  await mkdir(dir, { recursive: true, mode: 0o700 })
  signal?.throwIfAborted()

  // Allow one polling interval of jitter. A missed retry or an uncertain
  // operation must still be reconciled, even with the skip policy.
  const advance = end => due + (Math.floor(Math.max(0, end - due) / period) + 1) * period
  if (create && !manual && !state.pending && !state.retryAt && now - due >= 60000) {
    state.lastMissedAt = now
    const elapsed = Math.floor((now - due) / period)
    const latest = due + elapsed * period
    // A slot inside this poll window is still current, including after wake.
    state.missedRuns = elapsed + (now - latest >= 60000 ? 1 : 0)
    if (job.missedPolicy === 'skip') {
      state.lastSkippedAt = now
      state.nextDueAt = due + state.missedRuns * period
      state.intervalMinutes = intervalMinutes
      create = state.nextDueAt <= now
      await save()
    }
  }

  async function attempt(phase) {
    const main = phase === 'create'
    const current = main ? state : cleanup
    const at = clock()
    current.lastAttemptAt = at
    if (main) {
      state.intervalMinutes = intervalMinutes
      state.nextDueAt = due
    }
    await save()
    let category = 'target'
    const execute = async () => {
      const { vmx } = await inventory.resolve(vm)
      if (vmxKey(vmx) !== vmxKey(vm)) throw new Error('Schedule target mismatch')
      category = 'permission'
      inventory.assertWritable(vmx)
      signal?.throwIfAborted()
      if (!main) {
        category = 'cleanup'
        await prune(inventory, vmx, job, dir, signal)
        return
      }
      const recovering = !!state.pending
      if (!recovering) {
        category = 'storage'
        state.pending = { id: 'dsh-' + randomUUID(), at, due }
        await save()
      }
      const { id } = state.pending
      if (items.some(item => item.id === id)) return
      category = kind
      await publish(inventory, vmx, kind, dir, state.pending, recovering, signal)
      // Keep pending intent for reconciliation if the scheduler stopped while
      // VMware or the file system was completing the request.
      signal?.throwIfAborted()
      category = 'storage'
      items.push({ id, at: clock() })
      await saveIndex()
    }
    // Keep publication of backup bytes and the index under the disk deletion lock.
    const task = kind === 'backup' ? () => inventory.exclusive(vm, execute) : execute
    let outcome = 'ok'
    try {
      if (inventory.history) await inventory.history.trace('schedule', main ? kind : kind + '.cleanup', task)
      else await task()
    } catch (error) {
      outcome = signal?.aborted ? 'interrupted' : reason(error, category)
    }
    const endedAt = clock()
    state.attempts = [...state.attempts.slice(-19), { phase, at, endedAt, outcome }]
    if (outcome === 'ok') {
      current.lastSuccessAt = endedAt
      current.consecutiveFailures = 0
      delete current.retryAt
      if (main) {
        // A manual run before the next slot leaves that slot unchanged.
        state.nextDueAt = due > endedAt ? due : advance(endedAt)
        delete state.pending
        if (retain) cleanup.pending = true
      } else delete cleanup.pending
    } else {
      current.lastFailureAt = endedAt
      current.lastFailureReason = outcome
      current.consecutiveFailures = (current.consecutiveFailures ?? 0) + 1
      current.retryAt = outcome === 'interrupted' ? endedAt : endedAt + backoff
    }
    await save()
    return outcome
  }

  const created = create ? await attempt('create') : 'ok'
  signal?.throwIfAborted()
  // Cleanup re-reads only the committed index, independently of failed creates.
  let cleaned = 'ok'
  if (cleanupDue()) cleaned = await attempt('cleanup')
  else if (cleanup.pending) {
    // Do not report a successful manual run while known retention debt is
    // still waiting for backoff or blocked by a revoked permission.
    cleaned = retain ? (cleanup.lastFailureReason ?? 'cleanup') : 'permission'
  }
  return { created, cleaned }
}

export async function manageSchedule(inventory, vm, config, permissions, args, signal) {
  const { scheduleKind: kind, scheduleAction: action } = args
  if (!permissions.schedule || !inventory.writable(vm)) throw new Error('Requires schedule permission')
  if (kind === 'snapshot' && !permissions.snapshot && !['pause', 'remove'].includes(action)) throw new Error('Requires snapshot permission')
  const result = await guarded(inventory, vm, kind, async () => {
    signal?.throwIfAborted()
    if (action !== 'run') return changePolicy(inventory, config, permissions, vm, args)
    const job = (await policies(inventory, config)).jobs.get(scheduleKey(vm, kind))
    if (!job || job.paused) throw new Error('Schedule disabled or paused')
    return runJob(inventory, job, permissions, Date.now, signal, true)
  })
  const info = await scheduleInfo(inventory, vm, config, permissions)
  if (!result) return info
  return { ok: result.created === 'ok' && result.cleaned === 'ok', ...result, ...info }
}

export function createScheduler({ inventory, config, permissions, logger }) {
  configured(config)
  let busy = false
  return async (now, signal) => {
    if (busy || inventory.readOnly || permissions.schedule !== true) return
    busy = true
    const clock = now === undefined ? Date.now : () => now
    try {
      let settings = await policies(inventory, config)
      for (const { vm, kind } of settings.jobs.values()) {
        if (signal?.aborted) return
        try {
          await guarded(inventory, vm, kind, async () => {
            // An earlier VM may have taken minutes. Recheck edits before dispatch.
            if (settings.stale()) settings = await policies(inventory, config)
            const job = settings.jobs.get(scheduleKey(vm, kind))
            if (disabledReason(job, inventory, permissions)) return
            const result = await runJob(inventory, job, permissions, clock, signal)
            if (result?.created && result.created !== 'ok') logger?.warn?.('Scheduled ' + kind + ' failed (' + result.created + ')')
            if (result?.cleaned && result.cleaned !== 'ok') logger?.warn?.('Scheduled ' + kind + ' cleanup failed (' + result.cleaned + ')')
          })
        } catch {
          if (!signal?.aborted) logger?.warn?.('Cannot run scheduled ' + kind + '. Check schedule state and permissions.')
        }
      }
    } catch {
      logger?.warn?.('Cannot load schedule settings. Check schedule configuration and data directory.')
    } finally { busy = false }
  }
}
