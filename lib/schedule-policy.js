import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { inspect, replaceFile } from './files.js'
import { integer } from './readiness.js'
import { vmxKey } from './store.js'

export const scheduleRoot = inventory => path.join(path.dirname(inventory.trashDir), 'scheduled')
export const scheduleKey = (vm, kind) => vmxKey(vm) + ':' + kind

function validate(rows, local = false) {
  if (!Array.isArray(rows)) throw new Error('schedules must be an array')
  const jobs = new Map()
  for (const row of rows) {
    const { vm, kind, intervalMinutes, keep, missedPolicy, paused, removed } = row
    if (!path.isAbsolute(vm) || !/\.vmx$/i.test(vm) || !['snapshot', 'backup'].includes(kind)) throw new Error('Invalid schedule target or kind')
    if (!local || intervalMinutes !== undefined || !(removed === true || typeof paused === 'boolean')) {
      integer(intervalMinutes, 1, 525600, 'intervalMinutes')
    }
    if (keep !== undefined) integer(keep, 1, 10000, 'keep')
    if (missedPolicy !== undefined && !['once', 'skip'].includes(missedPolicy)) throw new Error('Invalid missedPolicy')
    if (paused !== undefined && typeof paused !== 'boolean') throw new Error('Invalid paused flag')
    if (removed !== undefined && (!local || removed !== true)) throw new Error('Invalid schedule override')
    const key = scheduleKey(vm, kind)
    if (jobs.has(key)) throw new Error('Duplicate schedule')
    jobs.set(key, row)
  }
  return jobs
}

export function configured(config) {
  return validate(config.schedules ?? [])
}

// Local overrides never rewrite Loader configuration. A pause-only override
// keeps following the configured interval and is discarded once its source
// disappears, so re-adding that source later starts from its configured state.
let revision = 0
const editing = new Set()
export async function policies(inventory, config) {
  const loadedAt = revision
  const root = scheduleRoot(inventory)
  const file = path.join(scheduleRoot(inventory), 'overrides.json')
  const stat = await inspect(file)
  if (stat && !stat.isFile()) throw new Error('Invalid schedule overrides')
  const local = validate(stat ? JSON.parse(await readFile(file, 'utf8')) : [], true)
  const original = configured(config)
  const jobs = new Map(original)
  let pruned = false
  for (const [key, row] of local) {
    if (row.removed) jobs.delete(key)
    else if (row.intervalMinutes !== undefined) jobs.set(key, row)
    else if (original.has(key)) jobs.set(key, { ...original.get(key), paused: row.paused })
    else {
      local.delete(key)
      pruned = true
    }
  }
  // Persist the removal even if the config source is never re-added. A
  // changePolicy call already owns the edit lock and writes this map itself.
  if (pruned && !editing.has(root)) {
    editing.add(root)
    try {
      await replaceFile(file, JSON.stringify([...local.values()]))
      revision++
    } finally { editing.delete(root) }
  }
  return { jobs, original, local, file, stale: () => revision !== loadedAt }
}

export async function changePolicy(inventory, config, permissions, vm, args) {
  const root = scheduleRoot(inventory)
  if (editing.has(root)) throw new Error('Schedule settings are busy')
  editing.add(root)
  try {
    const { jobs, local, original, file } = await policies(inventory, config)
    const { scheduleKind: kind, scheduleAction: action, intervalMinutes, keep, missedPolicy } = args
    const key = scheduleKey(vm, kind)
    const job = jobs.get(key)
    if (action === 'reset') local.delete(key)
    else if (action === 'remove') {
      if (original.has(key)) local.set(key, { vm, kind, removed: true })
      else local.delete(key)
    } else if (action === 'save') {
      if (keep !== undefined && !permissions.retention) throw new Error('Requires retention permission')
      // Operators without retention never receive keep in scheduleInfo and
      // cannot resubmit it. Editing another field must not silently erase the
      // existing retention policy; an explicit undefined from an authorized
      // operator still clears it.
      const nextKeep = permissions.retention ? keep : keep ?? job?.keep
      local.set(key, { vm, kind, intervalMinutes: integer(intervalMinutes, 1, 525600, 'intervalMinutes'),
        keep: nextKeep, missedPolicy: missedPolicy ?? job?.missedPolicy ?? 'once', paused: job?.paused ?? false })
    } else if (job && ['pause', 'resume'].includes(action)) {
      local.set(key, { ...local.get(key), vm, kind, paused: action === 'pause' })
    } else throw new Error('Unknown schedule or action')
    const rows = [...local.values()]
    validate(rows, true)
    await mkdir(root, { recursive: true, mode: 0o700 })
    await replaceFile(file, JSON.stringify(rows))
    revision++
  } finally { editing.delete(root) }
}
