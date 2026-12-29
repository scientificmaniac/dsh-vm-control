import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// The guest may still be finishing the script after the caller cancels.
// Deleting only the result file is racy: a later redirect/write recreates it.
// The script therefore writes inside a private directory, and cleanup removes
// the file before the directory. Once the directory tombstone succeeds, a
// surviving guest script cannot recreate its output path.
export async function cleanupGuestOutput(vmrun, vmx, file, dir, opts) {
  const signal = AbortSignal.timeout(3000)
  const deadline = Date.now() + 3000
  for (let attempt = 0; attempt < 4 && !signal.aborted; attempt++) {
    try {
      // The file may not exist yet (or any more). In either case the
      // directory deletion below is the authoritative tombstone.
      const fileLimit = Math.min(600, Math.max(0, deadline - Date.now()))
      if (fileLimit > 0) {
        await vmrun.run(['deleteFileInGuest', vmx, file], { ...opts, signal, timeoutMs: fileLimit }).catch(() => undefined)
      }
      const dirLimit = Math.min(1200, deadline - Date.now())
      if (dirLimit <= 0 || signal.aborted) continue
      const result = await vmrun.run(['deleteDirectoryInGuest', vmx, dir], { ...opts, signal, timeoutMs: dirLimit })
      if (result.ok && !result.timedOut && !result.aborted) return true
    } catch { /* preserve the original collection outcome */ }
    if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 100))
  }
  return false
}

// vmrun doesn't forward program stdout. Generate a private, one-shot result file.
export async function guestMetrics(vmrun, entry, opts) {
  const win = entry.guestFamily === 'windows'
  if (!win && entry.guestFamily !== 'linux') throw new Error('Guest metrics require Linux or Windows')
  for (const key of [win ? 'runProgramInGuest' : 'runScriptInGuest', 'CopyFileFromGuestToHost',
    'createDirectoryInGuest', 'deleteFileInGuest', 'deleteDirectoryInGuest']) {
    if (!await vmrun.supports(key)) throw new Error('vmrun unavailable: ' + key)
  }
  const guestDir = (win ? 'C:\\Windows\\Temp\\' : '/tmp/') + 'vm-metrics-' + randomUUID()
  const guestFile = guestDir + (win ? '\\result.txt' : '/result.txt')
  const dir = await mkdtemp(path.join(tmpdir(), 'vm-metrics-'))
  const output = path.join(dir, 'result')
  const windows = [
    "$ErrorActionPreference='Stop'",
    '$p=Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average',
    '$os=Get-CimInstance Win32_OperatingSystem',
    '$disk=Get-CimInstance Win32_LogicalDisk | Where-Object DeviceID -eq $env:SystemDrive',
    '@([int]$p.Average, $os.TotalVisibleMemorySize, $os.FreePhysicalMemory, [long]($disk.Size/1024), [long]($disk.FreeSpace/1024)) | Set-Content -Encoding Ascii -LiteralPath ' + guestFile,
  ].join('\n')
  const linux = [
    'set -eu', 'umask 077', 'export LC_ALL=C',
    "cpu() { awk '/^cpu / { printf \"%.0f %.0f\\n\", $2+$3+$4+$5+$6+$7+$8+$9, $5+$6; exit }' /proc/stat; }",
    'set -- $(cpu)', 'total=$1; idle=$2', 'sleep 1', 'set -- $(cpu)',
    '{ echo $((100 - ($2-idle)*100/($1-total)))',
    "awk '/^MemTotal:/ {print $2} /^MemAvailable:/ {print $2}' /proc/meminfo",
    "df -Pk / | awk 'NR==2 {print $2; print $4}'",
    '} > ' + guestFile,
  ].join('\n')
  const run = win
    ? ['runProgramInGuest', entry.vmx, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-NoProfile', '-NonInteractive', '-Command', windows]
    : ['runScriptInGuest', entry.vmx, '/bin/sh', linux]
  const deadline = Date.now() + opts.timeoutMs
  let started = false
  const invoke = async argv => {
    const remaining = deadline - Date.now()
    if (remaining <= 0 || opts.signal?.aborted) return false
    started = true
    const result = await vmrun.run(argv, { ...opts, timeoutMs: remaining })
    if (result.aborted || result.timedOut) return false
    if (!result.ok) throw new Error(argv[0] + ' failed: ' + result.category)
    return true
  }
  let outcome
  try {
    if (!await invoke(['createDirectoryInGuest', entry.vmx, guestDir]) || !await invoke(run)
      || !await invoke(['CopyFileFromGuestToHost', entry.vmx, guestFile, output])) {
      outcome = { ok: false, reason: 'unconfirmed' }
      return outcome
    }
    if ((await stat(output)).size > 1024) throw new Error('Unexpected guest metrics format')
    const values = (await readFile(output, 'utf8')).trim().split(/\s+/).map(Number)
    const [cpuPercent, total, free, size, available] = values
    if (values.length !== 5 || !values.every(n => Number.isSafeInteger(n) && n >= 0)
      || cpuPercent > 100 || total < free || !total || size < available || !size) throw new Error('Invalid guest metrics')
    outcome = { ok: true, cpuPercent, memoryBytes: total * 1024, availableMemoryBytes: free * 1024,
      systemDiskBytes: size * 1024, freeDiskBytes: available * 1024 }
    return outcome
  } finally {
    try {
      const cleaned = !started || await cleanupGuestOutput(vmrun, entry.vmx, guestFile, guestDir, opts)
      if (outcome) outcome.cleaned = cleaned
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
