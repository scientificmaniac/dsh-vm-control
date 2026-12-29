import path from 'node:path'
import { open, readdir, realpath } from 'node:fs/promises'
import { inspect } from './files.js'
import { vmxKey } from './store.js'
import { decodeVmText } from './encoding.js'

const LOG = /^vmware(?:-\d{1,4})?\.log$/i
const LIMIT = 512 * 1024
const MAX_LINES = 1500
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:?\d\d)/
const SENSITIVE = /password|passwd|passphrase|secret|credential|token|authorization|cookie|encryption|private.key|keySafe|keymaterial|sessionid|bearer\s|guestinfo\.|(?:^|\s)-(?:vp|gu|gp)(?:\s|=)|(?:api[-_]?key|auth|pwd|user(?:name)?|host(?:name)?|displayname|serialnumber|domain|machineName)\b\s*["']?\s*[:=]|(?:https?|ssh|ftp|vi):\/\//i
const PROBLEM = /\b(error|fail(?:ed|ure)?|panic|warn(?:ing)?|cannot|unable|denied|fatal|exception|unrecoverable|Wa\(\d+\)|Er\(\d+\))\b|(?:Wa|Er)\(\d+\)|\| W\d+:|错误|失败|警告/i

// Redact before any line leaves the host. Drop complete sensitive lines rather
// than guessing where a quoted credential, command or key material ends.
export function redactLogLine(line, names = []) {
  const stamp = line.match(TIME)?.[0] ?? ''
  if (line.length > 4096 || SENSITIVE.test(line)) return (stamp ? stamp + ' ' : '') + '[redacted]'
  let text = line.slice(stamp.length).replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/(["'])(?:[a-z]:[\\/]|[\\/])[^"']*\1/gi, '[path]')
    .replace(/(?:[a-z]:[\\/]|\\\\|(?:^|[\s=(])\/)[^"'|]*/gi, ' [path]')
    .replace(/\b[\w.-]+@[\w.-]+\b/g, '[email]')
    .replace(/\b(?:[\da-f]{2}[:-]){5}[\da-f]{2}\b/gi, '[mac]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]')
    .replace(/(?:[\da-f]{0,4}:){2,7}[\da-f]{0,4}(?:%\w+)?/gi, '[ip]')
    .replace(/\b(?:[\da-f]{2}[- ]){15}[\da-f]{2}\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, '[uuid]')
    .replace(/[a-z0-9+/=_-]{40,}/gi, '[data]')
    .replace(/\b[\w.-]+\.(?:vmx|vmem|vmdk|nvram|iso|vmsn)\b/gi, '[file]')
  for (const name of names) {
    if (name?.length > 1 && name.length < 256) text = text.replace(new RegExp(name.replace(/[.*+?^$()|[\]\\]/g, '\\$&'), 'gi'), '[vm]')
  }
  return stamp + text
}

async function latestFailure(inventory, vmx) {
  if (!inventory.history?.enabled) return null
  const rows = await inventory.history.audit(inventory)
  const failure = rows.find(row => row.vmx && vmxKey(row.vmx) === vmxKey(vmx) && row.result === 'failed'
    && !/(^|\.)(vmLogs|preflight)$/.test(row.action))
  if (!failure || !Number.isFinite(Date.parse(failure.at))) return null
  return {
    at: new Date(failure.at).toISOString(),
    channel: ['settings', 'tool', 'command', 'schedule'].includes(failure.channel) ? failure.channel : 'unknown',
    action: /^[a-z_.-]{1,80}$/i.test(failure.action) ? failure.action : 'unknown',
    elapsedMs: Number.isSafeInteger(failure.elapsedMs) ? failure.elapsedMs : 0,
  }
}

export async function vmLogs(inventory, item, selected, signal) {
  const { vmx } = item
  if (!(await inspect(vmx))?.isFile()) throw new Error('Missing VMX')
  const folder = path.dirname(vmx)
  const entries = await readdir(folder, { withFileTypes: true })
  if (entries.some(e => /\.vmx$/i.test(e.name) && e.name !== path.basename(vmx) && (process.platform !== 'win32' || e.name.toLowerCase() !== path.basename(vmx).toLowerCase()))) {
    throw new Error('Cannot attribute vmware.log in a directory with multiple VMs')
  }
  const files = entries.filter(e => e.isFile() && LOG.test(e.name)).map(e => e.name)
    .sort((a, b) => a.length - b.length || a.localeCompare(b, 'en', { numeric: true })).slice(0, 32)
  const failure = await latestFailure(inventory, vmx)
  if (!files.length && selected === undefined) return { files, failure, lines: [], truncated: false }
  const name = selected ?? files[0]
  if (!files.includes(name)) throw new Error('Select an available VMware log')
  const file = path.join(folder, name)
  const before = await inspect(file)
  if (!before?.isFile() || before.nlink !== 1 || path.dirname(await realpath(file)) !== await realpath(folder)) throw new Error('Expected a local regular log')
  signal?.throwIfAborted()
  const fd = await open(file, 'r')
  try {
    const meta = await fd.stat()
    if (!meta.isFile() || meta.ino !== before.ino || meta.dev !== before.dev || meta.nlink !== 1) throw new Error('Log changed. Refresh and try again.')
    const size = Math.min(meta.size, LIMIT)
    const buffer = Buffer.alloc(size)
    const { bytesRead } = await fd.read(buffer, 0, size, meta.size - size)
    let bytes = buffer.subarray(0, bytesRead)
    if (meta.size > size) {
      const newline = bytes.indexOf(10)
      bytes = newline < 0 ? Buffer.alloc(0) : bytes.subarray(newline + 1)
    }
    let text
    try { text = decodeVmText(bytes).text } catch { text = bytes.toString('utf8') }
    const raw = text.split(/\r?\n/).filter(Boolean)
    const start = failure ? Date.parse(failure.at) : NaN
    const names = [item.record?.name, item.name, path.parse(vmx).name, item.record?.guestProfile?.username]
    let privateKey = false
    const lines = raw.slice(-MAX_LINES).map(line => {
      const time = Date.parse(line.match(TIME)?.[0] || '')
      const near = time >= start - 60000 && time <= start + (failure?.elapsedMs ?? 0) + 60000
      if (/-----BEGIN .*KEY-----/.test(line)) privateKey = true
      const text = privateKey ? '[redacted]' : redactLogLine(line, names)
      if (/-----END .*KEY-----/.test(line)) privateKey = false
      return { text, near, problem: PROBLEM.test(text) }
    })
    return { files, name, lines, failure, truncated: meta.size > size || raw.length > MAX_LINES }
  } finally { await fd.close() }
}
