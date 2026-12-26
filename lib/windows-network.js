import { isIPv4 } from 'node:net'
import path from 'node:path'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { inspect } from './files.js'
import { runProcess } from './vmrun.js'

const fields = ['subnet', 'mask', 'hostIp', 'gateway', 'dhcpStart', 'dhcpEnd']
let busy = false

function number(ip) {
  if (!isIPv4(ip)) throw new Error('Use IPv4 addresses for network settings')
  return ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0)
}

function bounds(subnet, mask) {
  const start = number(subnet)
  const size = 2 ** 32 - number(mask)
  if (!Number.isInteger(Math.log2(size)) || size < 4 || size > 2 ** 24 || start % size) {
    throw new Error('Invalid subnet address or non-contiguous mask')
  }
  return [start, start + size - 1]
}

function validate(next, others) {
  const [first, last] = bounds(next.subnet, next.mask)
  for (const other of others) {
    if (other.name.toLowerCase() === next.network || !isIPv4(other.subnet) || !isIPv4(other.mask)) continue
    const [a, b] = bounds(other.subnet, other.mask)
    if (a <= last && b >= first) throw new Error('Subnet overlaps ' + other.name)
  }
  const start = number(next.dhcpStart)
  const end = number(next.dhcpEnd)
  if (start > end || start <= first || end >= last) throw new Error('Invalid DHCP range for this subnet')
  const fixed = [next.hostIp]
  if (next.type === 'nat') fixed.push(next.gateway)
  else if (next.gateway) throw new Error('Gateway requires a NAT network')
  if (new Set(fixed).size !== fixed.length) throw new Error('Host and gateway addresses must differ')
  for (const ip of fixed) {
    const value = number(ip)
    if (value <= first || value >= last || (start <= value && value <= end)) {
      throw new Error('Host and gateway must be inside the subnet and outside the DHCP range')
    }
  }
}

async function settings(vmrun, network, signal) {
  if (!/^vmnet(?:0|[1-9]\d{0,2})$/.test(network)) throw new Error('Invalid VMnet')
  const listed = await vmrun.hostNetworks({ signal })
  const row = listed.networks?.find(n => n.name.toLowerCase() === network)
  if (!listed.ok || !row || !/^(nat|hostOnly)$/i.test(row.type) || !/^(true|yes|enabled)$/i.test(row.dhcp)) {
    throw new Error('Select an existing VMware NAT or host-only network with DHCP enabled')
  }
  const dir = path.join(process.env.ProgramData || 'C:\\ProgramData', 'VMware')
  const files = { 'vmnetdhcp.conf': await readFile(path.join(dir, 'vmnetdhcp.conf')) }
  const segments = files['vmnetdhcp.conf'].toString('latin1').split(/^# Virtual ethernet segment\s+/im)
  const segment = segments.find(s => s.split(/\s+/, 1)[0] === network.slice(5))?.split(/^# End/im)[0]
  const block = segment && /^subnet\s+(\S+)\s+netmask\s+(\S+)\s*\{([^}]*)\}/im.exec(segment)
  const host = segment && /^host\s+(VMnet\d+)\s*\{([^}]*)\}/im.exec(segment)
  if (!block || !host || host[1].toLowerCase() !== network || block[1] !== row.subnet || block[2] !== row.mask) {
    throw new Error('Inconsistent vmrun and DHCP subnet or missing VMware host adapter')
  }
  const ranges = [...block[3].matchAll(/^\s*range\s+([\d.]+)\s+([\d.]+)\s*;/gim)]
  if (ranges.length !== 1) throw new Error('Expected a single DHCP pool')
  const current = {
    network, type: row.type.toLowerCase(), subnet: row.subnet, mask: row.mask,
    hostIp: /^\s*fixed-address\s+([\d.]+)\s*;/im.exec(host[2])?.[1],
    dhcpStart: ranges[0][1], dhcpEnd: ranges[0][2],
  }
  if (current.type === 'nat') {
    files['vmnetnat.conf'] = await readFile(path.join(dir, 'vmnetnat.conf'))
    const nat = files['vmnetnat.conf'].toString('latin1')
    current.gateway = /^ip\s*=\s*([\d.]+)/im.exec(nat)?.[1]
    if (/^device\s*=\s*(VMnet\d+)/im.exec(nat)?.[1]?.toLowerCase() !== network ||
        /^hostIp\s*=\s*([\d.]+)/im.exec(nat)?.[1] !== current.hostIp ||
        !current.gateway || /^\s*option routers\s+([\d.]+)/im.exec(block[3])?.[1] !== current.gateway) {
      throw new Error('Inconsistent NAT and DHCP gateway')
    }
  }
  validate(current, [])
  return { current, files, networks: listed.networks }
}

// Pass only a GUID and a boolean to a fixed script. Bind the protocol on one
// physical NIC, without changing bindings on any other host adapter.
async function windows(action, args, signal) {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())',
    'if ($env:DSH_NET_ACTION -ne "bridgeAdapters" -and !$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 77 }',
    'if ($env:DSH_NET_ACTION -eq "configureNetwork") { exit 0 }',
    '$nics = @(Get-NetAdapter -Physical | Where-Object { $_.InterfaceGuid })',
    'if ($env:DSH_NET_ACTION -eq "setBridgeBinding") {',
    '  $nics = @($nics | Where-Object { [guid]$_.InterfaceGuid -eq [guid]$env:DSH_NET_GUID })',
    '  if ($nics.Count -ne 1) { exit 78 }',
    '  $name = [Management.Automation.WildcardPattern]::Escape($nics[0].Name)',
    '  Set-NetAdapterBinding -Name $name -ComponentID vmware_bridge -Enabled ($env:DSH_NET_ENABLED -eq "true") -Confirm:$false',
    '}',
    '$rows = @(foreach ($nic in $nics) {',
    '  $name = [Management.Automation.WildcardPattern]::Escape($nic.Name)',
    '  $binding = Get-NetAdapterBinding -Name $name -ComponentID vmware_bridge -ErrorAction SilentlyContinue',
    '  if ($binding) { [pscustomobject]@{ adapterId=([guid]$nic.InterfaceGuid).ToString(); name=$nic.Name; enabled=[bool]$binding.Enabled } }',
    '})',
    'ConvertTo-Json -InputObject $rows -Compress',
  ].join('\n')
  const result = await runProcess(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    signal, timeoutMs: 30000, env: { DSH_NET_ACTION: action, DSH_NET_GUID: args.adapterId ?? '', DSH_NET_ENABLED: String(args.enabled) },
  })
  if (result.code === 77) throw new Error('Administrator permission required for Windows network configuration')
  if (result.code === 78) throw new Error('Unknown physical adapter GUID')
  if (result.code !== 0 || result.aborted || result.timedOut) throw new Error('Windows network operation failed')
  if (action !== 'configureNetwork') return JSON.parse(result.stdout)
}

function changes(before, after) {
  const steps = []
  const set = (field, component, parameter) => {
    if (before[field] !== after[field]) steps.push(['set', component, after.network, parameter, after[field]])
  }
  set('subnet', 'vnet', 'addr')
  set('mask', 'vnet', 'mask')
  set('hostIp', 'adapter', 'address')
  set('gateway', 'nat', 'internalIPaddr')
  set('dhcpStart', 'dhcp', 'leasebegin')
  set('dhcpEnd', 'dhcp', 'leaseend')
  if (steps.length) {
    if (['subnet', 'mask', 'hostIp'].some(key => before[key] !== after[key])) steps.push(['update', 'adapter', after.network])
    if (after.type === 'nat' && steps.some(step => step[1] !== 'dhcp')) steps.push(['update', 'nat', after.network])
    steps.push(['update', 'dhcp', after.network])
  }
  return steps
}

async function configure(inventory, args, signal) {
  const { vmrun } = inventory
  const { current, files, networks } = await settings(vmrun, args.network.toLowerCase(), signal)
  const next = { ...current }
  for (const key of fields) if (args[key] !== undefined) next[key] = args[key]
  validate(next, networks)
  const steps = changes(current, next)
  if (!steps.length) return { ok: true, changed: false, settings: current }
  const probe = await vmrun.probe()
  if (!probe.executable) throw new Error('VMware Workstation required')
  const tool = path.join(path.dirname(probe.executable), 'vnetlib64.exe')
  if (!(await inspect(tool))?.isFile()) throw new Error('VMware vnetlib64.exe unavailable')
  await windows('configureNetwork', args, signal)
  const parent = path.join(path.dirname(inventory.trashDir), 'network-backups')
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const backupPath = await mkdtemp(path.join(parent, current.network + '-'))
  for (const [name, data] of Object.entries(files)) await writeFile(path.join(backupPath, name), data, { flag: 'wx', mode: 0o600 })
  await writeFile(path.join(backupPath, 'settings.json'), JSON.stringify(current, null, 2), { flag: 'wx', mode: 0o600 })
  const latest = await settings(vmrun, current.network, signal)
  if (Object.entries(files).some(([name, original]) => !original.equals(latest.files[name]))) {
    throw new Error('VMware network configuration changed. Refresh settings before retrying.')
  }
  signal?.throwIfAborted()
  // Finish the short sequence even if the settings page closes midway.
  let failedStep
  async function apply(commands, expected) {
    for (const step of commands) {
      const result = await runProcess(tool, ['--', ...step], { timeoutMs: 30000 })
      if (result.timedOut || result.aborted || result.code !== 0) {
        failedStep ??= { command: step, code: result.code, timedOut: result.timedOut }
        return result.timedOut || result.aborted ? 'unknown' : 'failed'
      }
    }
    const actual = await settings(vmrun, current.network).catch(() => null)
    return actual && fields.every(key => expected[key] === actual.current[key]) ? 'verified' : 'failed'
  }
  const outcome = await apply(steps, next)
  if (outcome === 'verified') return { ok: true, changed: true, settings: next, backupPath }
  const rolledBack = outcome === 'failed' && await apply(changes(next, current), current) === 'verified'
  return { ok: false, reason: rolledBack ? 'rolled-back' : 'unconfirmed', network: current.network, backupPath, rolledBack, failedStep }
}

export async function windowsNetwork(inventory, action, args, signal) {
  if (process.platform !== 'win32') throw new Error('Windows Workstation required')
  if (busy) throw new Error('Network configuration is busy')
  if (action === 'networkSettings') {
    const { current } = await settings(inventory.vmrun, args.network.toLowerCase(), signal)
    return { settings: current }
  }
  if (action === 'bridgeAdapters') return { adapters: await windows(action, args, signal) }
  busy = true
  try {
    if (action === 'configureNetwork') return await configure(inventory, args, signal)
    if (action !== 'setBridgeBinding' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(args.adapterId)) throw new Error('Invalid physical adapter GUID')
    const adapters = await windows(action, args, signal).catch(error => {
      if (error.message === 'Windows network operation failed') return []
      throw error
    })
    if (adapters.length !== 1 || adapters[0].enabled !== args.enabled) return { ok: false, reason: 'unconfirmed', adapterId: args.adapterId }
    return { ok: true, adapters }
  } finally { busy = false }
}
