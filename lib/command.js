import { catalog } from './catalog.js'
import { POWER_ACTIONS } from './vmrun.js'

const actions = new Set([...POWER_ACTIONS, ...Object.keys(catalog), 'show', 'snapshots', 'snaps', 'snap', 'snapshot', 'delete', 'rm', 'resume', 'set'])
const host = new Set(['help', 'networks', ...Object.keys(catalog).filter(k => catalog[k].group === 'host')])

// Do not shell-split Windows paths, snapshot names or the JSON argument.
export function parseCommand(raw) {
  const input = raw.trim()
  if (!input) return { action: 'list' }
  const quoted = /^(["'])(.*?)\1(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(input)
  if (quoted) return { ref: quoted[2], action: canonical(quoted[3] ?? 'status'), rest: quoted[4] ?? '' }
  if (/^["']/.test(input)) throw new Error('Invalid quoted VM name')
  const first = canonical(input.split(/\s+/, 1)[0])
  if (host.has(first)) return { action: first, rest: input.slice(first.length).trim() }
  for (const match of input.matchAll(/\s+(\S+)/g)) {
    const action = canonical(match[1])
    if (!actions.has(action)) continue
    const rest = input.slice(match.index + match[0].length).trim()
    if (rest && !(action in catalog) && !['set', 'snapshot', 'snap', 'rm', 'delete'].includes(action)) continue
    return { ref: input.slice(0, match.index).trim(), action, rest }
  }
  return { ref: input, action: 'status', rest: '' }
}

function canonical(name) {
  return [...host, ...actions].find(key => key.toLowerCase() === name.toLowerCase()) ?? name
}

export function commandArgs(action, rest) {
  if (!rest) return {}
  if (rest === 'confirm') return { confirm: true }
  if (action === 'tasks' && !rest.startsWith('{')) return { taskId: rest }
  if (action === 'wait-ready' && !rest.startsWith('{')) {
    const [stage, port] = rest.split(/\s+/)
    return { stage, port: port ? Number(port) : undefined }
  }
  if (action === 'portforwards' && !rest.startsWith('{')) return { network: rest }
  const args = JSON.parse(rest)
  if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Expected JSON object')
  return args
}
