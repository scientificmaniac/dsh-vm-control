import { randomUUID } from 'node:crypto'
import { constants, copyFile, mkdir, mkdtemp, opendir, readFile, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { inspect, inside } from './files.js'
import { cleanupGuestOutput } from './guest-metrics.js'

const MAX_ROWS = 2048
const MAX_BYTES = 4 * 2 ** 30
const MAX_MANIFEST = 1024 * 1024
const MAX_DEPTH = 32

// Use a portable subset of filenames in both directions. Treat a guest reply
// as untrusted data, including drive-relative paths and case-folded aliases.
function component(name) {
  if (!name || name.length > 255 || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) throw new Error('Unsupported name in directory')
}

function validate(rows) {
  const seen = new Set(), dirs = new Set([''])
  let bytes = 0
  if (rows.length > MAX_ROWS) throw new Error('Directory exceeds 2048 entries')
  for (const row of rows) {
    const { type, relative, size } = row
    const parts = relative.split('/')
    if (parts.length > MAX_DEPTH || relative.length > 2048) throw new Error('Directory too deep or path too long')
    parts.forEach(component)
    const key = relative.toLowerCase()
    if (seen.has(key) || !dirs.has(parts.slice(0, -1).join('/'))) throw new Error('Duplicate path or missing parent')
    seen.add(key)
    if (type === 'd') dirs.add(relative)
    else if (type !== 'f' || !Number.isSafeInteger(size) || size < 0) throw new Error('Only ordinary files and directories are supported')
    else if ((bytes += size) > MAX_BYTES) throw new Error('Directory exceeds 4 GiB')
  }
  return rows
}

export function parseManifest(buffer) {
  if (buffer.length > MAX_MANIFEST) throw new Error('Guest manifest too large')
  const fields = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer).split('\0')
  if (fields.pop() !== 'DONE' || fields.length % 3 || fields.length > MAX_ROWS * 3) throw new Error('Incomplete guest manifest')
  const rows = []
  for (let i = 0; i < fields.length; i += 3) {
    const [type, relative, size] = fields.slice(i, i + 3)
    rows.push({ type, relative, size: /^\d+$/.test(size) ? Number(size) : NaN })
  }
  return validate(rows)
}

async function hostManifest(root, signal) {
  const rows = []
  async function visit(dir, prefix, depth) {
    if (depth > MAX_DEPTH) throw new Error('Directory too deep')
    for await (const file of await opendir(dir)) {
      signal?.throwIfAborted()
      if (rows.length >= MAX_ROWS) throw new Error('Directory exceeds 2048 entries')
      component(file.name)
      const target = path.join(dir, file.name)
      const meta = await inspect(target)
      if (!meta || !(meta.isFile() || meta.isDirectory()) || (meta.isFile() && meta.nlink > 1)) throw new Error('Links and special files cannot be transferred')
      const relative = prefix + file.name
      rows.push({ relative, type: meta.isDirectory() ? 'd' : 'f', size: meta.size })
      if (meta.isDirectory()) await visit(target, relative + '/', depth + 1)
    }
  }
  await visit(root, '', 0)
  return validate(rows)
}

// vmrun does not return stdout from guest programs. A fixed helper writes a
// NUL-delimited manifest, or a receipt after exclusive creation on upload.
// The user path is passed as data. No filename returned by the guest is executed.
export function linuxHelper(encoded, file, upload) {
  return [
    'set -eu', 'umask 077',
    'root=$(printf %s ' + encoded + ' | base64 -d)',
    'test ! -L "$root"',
    upload ? 'mkdir -- "$root"' : 'test -d "$root"',
    upload ? 'printf DONE > ' + file
      : '(find -P "$root" -mindepth 1 -maxdepth 33 -printf \'%y\\0%P\\0%s\\0\' && printf DONE) | head -c 1048577 > ' + file,
  ].join('\n')
}

export function windowsHelper(encoded, file, upload) {
  return [
    "$ErrorActionPreference='Stop'",
    "$root=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + encoded + "'))",
    '$out=New-Object Text.StringBuilder',
    upload ? 'New-Item -ItemType Directory -Path $root -ErrorAction Stop | Out-Null' : [
      '$base=Get-Item -LiteralPath $root -Force',
      'if (!$base.PSIsContainer -or ($base.Attributes -band 1024)) { throw "Invalid source" }',
      '$script:count=0',
      'function Write-TransferDirectory($dir,$prefix,$depth) {',
      'if ($depth -gt 32) { throw "Depth limit" }',
      'Get-ChildItem -LiteralPath $dir -Force | ForEach-Object {',
      'if (($_.Attributes -band 1024) -or (++$script:count -gt 2048)) { throw "Unsupported tree" }',
      '$rel=$prefix+$_.Name',
      '$kind=if ($_.PSIsContainer) {"d"} else {"f"}',
      '[void]$out.Append($kind+[char]0+$rel+[char]0+[string]$_.Length+[char]0)',
      'if ($out.Length -gt 1048576) { throw "Size limit" }',
      'if ($_.PSIsContainer) { Write-TransferDirectory $_.FullName ($rel+"/") ($depth+1) }',
      '}}',
      'Write-TransferDirectory $root "" 0',
    ].join('\n'),
    "[IO.File]::WriteAllBytes('" + file + "',[Text.Encoding]::UTF8.GetBytes($out.ToString()+'DONE'))",
  ].join('\n')
}

export async function transferDirectory(vmrun, entry, args, opts, upload, exchangeRoot) {
  const win = entry.guestFamily === 'windows'
  if (!win && entry.guestFamily !== 'linux') throw new Error('Directory transfer requires Linux or Windows')
  const { vmx } = entry
  const guest = win ? path.win32 : path.posix
  const source = args.guestPath
  if (win ? !/^[a-z]:[\\/]/i.test(source) : !source.startsWith('/')) throw new Error('Check guest path and OS')
  const parts = source.slice(win ? 3 : 1).split(/[\\/]/).filter(Boolean)
  if (!parts.length || (!win && source.includes('\\'))) throw new Error('Choose a guest subdirectory')
  parts.forEach(component)
  const root = guest.join(source.slice(0, win ? 3 : 1), ...parts)
  const scratch = (win ? 'C:\\Windows\\Temp\\' : '/tmp/') + 'dsh-transfer-' + randomUUID()
  const manifest = guest.join(scratch, 'manifest')
  if (!upload && (win ? scratch.toLowerCase() : scratch).startsWith((win ? root.toLowerCase() : root) + guest.sep)) throw new Error('Select a subdirectory outside the helper directory')
  const encoded = Buffer.from(root).toString('base64')
  const helper = win
    ? ['runProgramInGuest', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-NoProfile', '-NonInteractive', '-Command', windowsHelper(encoded, manifest, upload)]
    : ['runScriptInGuest', '/bin/sh', linuxHelper(encoded, manifest, upload)]
  for (const command of [helper[0], 'createDirectoryInGuest', 'deleteFileInGuest', 'deleteDirectoryInGuest',
    'CopyFileFromGuestToHost', ...(upload ? ['CopyFileFromHostToGuest'] : [])]) {
    if (!await vmrun.supports(command)) throw new Error('vmrun unavailable: ' + command)
  }
  const deadline = Date.now() + opts.timeoutMs
  const report = { ok: false, files: 0, directories: 0, bytes: 0, destination: upload ? root : args.hostPath }
  const uncertain = new Error('Transfer interrupted')
  const invoke = async (command, ...tail) => {
    const timeoutMs = deadline - Date.now()
    if (timeoutMs <= 0 || opts.signal?.aborted) throw uncertain
    const result = await vmrun.run([command, vmx, ...tail], { ...opts, timeoutMs })
    if (result.aborted || result.timedOut || opts.signal?.aborted) throw uncertain
    if (!result.ok) throw new Error(command + ' failed (' + (result.category ?? result.code) + ')')
  }
  const host = path.resolve(args.hostPath)
  const parent = await realpath(path.dirname(host))
  const base = path.join(parent, path.basename(host))
  if (exchangeRoot && !inside(await realpath(exchangeRoot), base)) throw new Error('Path outside exchangeRoot')
  if (upload && !(await inspect(base))?.isDirectory()) throw new Error('Expected a source directory')
  const rows = upload ? await hostManifest(base, opts.signal) : []
  const temp = await mkdtemp(path.join(upload ? tmpdir() : parent, '.dsh-transfer-'))
  const output = path.join(temp, 'manifest')
  try {
    await invoke('createDirectoryInGuest', scratch)
    await invoke(...helper)
    await invoke('CopyFileFromGuestToHost', manifest, output)
    const meta = await inspect(output)
    if (!meta?.isFile() || meta.size > MAX_MANIFEST) throw new Error('Invalid transfer receipt')
    const reply = parseManifest(await readFile(output))
    if (upload && reply.length) throw new Error('Invalid creation receipt')
    if (!upload) {
      rows.push(...reply)
      await mkdir(base, { mode: 0o700 })
    }
    const reportProgress = () => opts.progress?.('transfer', {
      completed: report.files + report.directories, total: rows.length, bytes: report.bytes,
    })
    reportProgress()
    for (const row of rows) {
      const file = path.join(base, row.relative)
      const remote = guest.join(root, row.relative)
      if (!inside(base, await realpath(path.dirname(file)))) throw new Error('Directory changed during transfer')
      if (row.type === 'd') {
        if (upload) await invoke('createDirectoryInGuest', remote)
        else await mkdir(file, { mode: 0o700 })
        report.directories++
      } else {
        if (upload) {
          const stat = await inspect(file)
          if (!stat?.isFile() || stat.nlink > 1 || stat.size !== row.size) throw new Error('Source changed during transfer')
          await invoke('CopyFileFromHostToGuest', file, remote)
        } else {
          const payload = path.join(temp, 'payload-' + report.files)
          await invoke('CopyFileFromGuestToHost', remote, payload)
          const stat = await inspect(payload)
          if (!stat?.isFile() || stat.size !== row.size) throw new Error('Downloaded file size mismatch')
          await copyFile(payload, file, constants.COPYFILE_EXCL)
          await rm(payload)
        }
        report.files++
        report.bytes += row.size
      }
      reportProgress()
    }
    report.ok = true
  } catch (error) {
    report.reason = error === uncertain || opts.signal?.aborted ? 'unconfirmed' : 'partial'
    if (report.reason === 'partial') report.message = error.message
  } finally {
    opts.progress?.('cleanup')
    try { report.cleaned = await cleanupGuestOutput(vmrun, vmx, manifest, scratch, opts) }
    finally { await rm(temp, { recursive: true, force: true }) }
  }
  return report
}
