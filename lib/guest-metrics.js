import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// vmrun doesn't forward program stdout. Generate a private, one-shot result file
// and remove both copies even if the request times out during download.
export async function guestMetrics(vmrun, entry, opts) {
  const win = entry.guestFamily === 'windows'
  if (!win && entry.guestFamily !== 'linux') throw new Error('Guest metrics require Linux or Windows')
  for (const key of [win ? 'runProgramInGuest' : 'runScriptInGuest', 'CopyFileFromGuestToHost', 'deleteFileInGuest']) {
    if (!await vmrun.supports(key)) throw new Error('vmrun unavailable: ' + key)
  }
  const guestFile = (win ? 'C:\\Windows\\Temp\\' : '/tmp/') + 'vm-metrics-' + randomUUID() + '.txt'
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
  const invoke = async argv => {
    const remaining = deadline - Date.now()
    if (remaining <= 0 || opts.signal?.aborted) return false
    const result = await vmrun.run(argv, { ...opts, timeoutMs: remaining })
    if (result.aborted || result.timedOut) return false
    if (!result.ok) throw new Error(argv[0] + ' failed: ' + result.category)
    return true
  }
  let cleaned = false
  try {
    if (!await invoke(run) || !await invoke(['CopyFileFromGuestToHost', entry.vmx, guestFile, output])) {
      return { ok: false, reason: 'unconfirmed' }
    }
    if ((await stat(output)).size > 1024) throw new Error('Unexpected guest metrics format')
    const values = (await readFile(output, 'utf8')).trim().split(/\s+/).map(Number)
    const [cpuPercent, total, free, size, available] = values
    if (values.length !== 5 || !values.every(n => Number.isSafeInteger(n) && n >= 0)
      || cpuPercent > 100 || total < free || !total || size < available || !size) throw new Error('Invalid guest metrics')
    cleaned = await invoke(['deleteFileInGuest', entry.vmx, guestFile])
    return { ok: true, cpuPercent, memoryBytes: total * 1024, availableMemoryBytes: free * 1024,
      systemDiskBytes: size * 1024, freeDiskBytes: available * 1024, cleaned }
  } finally {
    if (!cleaned && !opts.signal?.aborted) await invoke(['deleteFileInGuest', entry.vmx, guestFile]).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
}
