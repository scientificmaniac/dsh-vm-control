import path from 'node:path'
import { spawn } from 'node:child_process'
import { mkdir, readdir, realpath, rmdir } from 'node:fs/promises'
import { inspect, requireNewDirectory, inside } from './files.js'
import { integer } from './readiness.js'
import { runProcess } from './vmrun.js'
import { trackMaintenance } from './disks.js'

export async function cloneVm(inventory, item, args, opts) {
  const { destination, name, cloneType, snapshot, register } = args
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name) || /[ .]$/.test(name) || name.startsWith('-') || name.length > 100) throw new Error('Invalid clone name')
  await requireNewDirectory(destination, inventory)
  const target = path.join(destination, name + '.vmx')
  inventory.assertWritable(target)
  if (inside(path.dirname(item.vmx), target)) throw new Error('Choose a directory outside the source VM')
  await inventory.checkName(name, target)
  if (await inventory.store.get(target)) throw new Error('Target already registered')
  if (snapshot) {
    const listed = await inventory.vmrun.snapshots(item.vmx, { tree: false, signal: opts.signal })
    if (!listed.ok || listed.snapshots.filter(s => s.name === snapshot).length !== 1) throw new Error('Snapshot missing or ambiguous')
  }
  const argv = ['clone', item.vmx, target, cloneType]
  if (snapshot) argv.push('-snapshot=' + snapshot)
  argv.push('-cloneName=' + name)
  opts.signal?.throwIfAborted()
  // Reserve the target exclusively. Never remove partial output on timeout or failure.
  await mkdir(destination)
  try {
    opts.progress?.('clone')
    const result = await inventory.vmrun.run(argv, opts)
    if (!result.ok) {
      if (result.aborted || result.timedOut || result.category === 'timeout' || result.code === null && result.category === 'unknown') {
        return { ok: false, reason: 'unconfirmed', vmx: target, aborted: result.aborted, timedOut: result.timedOut }
      }
      await rmdir(destination).catch(() => {})
      throw Object.assign(new Error(inventory.vmrun.describeFailure(result)), { category: result.category })
    }
    opts.progress?.('verify')
    const meta = await inspect(target)
    if (!meta?.isFile() || !meta.size) return { ok: false, reason: 'unconfirmed', vmx: target }
    if (register) {
      opts.signal?.throwIfAborted()
      opts.progress?.('register')
      await inventory.register({ vmxPath: target, name })
    }
    return { ok: true, vmx: target, cloneType, registered: register }
  } finally { inventory.invalidate() }
}

export async function platformTools(vmrun, config) {
  const probe = await vmrun.probe()
  const sibling = exe => probe.executable && path.join(path.dirname(probe.executable), exe + (process.platform === 'win32' ? '.exe' : ''))
  const paths = {
    diskMaintenance: config.vdiskmanagerPath ?? sibling('vmware-vdiskmanager'),
    networkEditor: config.networkEditorPath ?? sibling(process.platform === 'win32' ? 'vmnetcfg' : 'vmware-netcfg'),
  }
  const ovfCandidates = config.ovftoolPath ? [config.ovftoolPath] : [
    sibling('OVFTool/ovftool'), sibling('ovftool'),
    ...(process.platform === 'win32'
      ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map(p => path.join(p, 'VMware', 'VMware OVF Tool', 'ovftool.exe'))
      : ['/usr/bin/ovftool', '/opt/vmware/ovftool/ovftool', '/Applications/VMware Fusion.app/Contents/Library/VMware OVF Tool/ovftool']),
  ]
  for (const file of ovfCandidates) {
    if (file && path.isAbsolute(file) && (await inspect(file))?.isFile()) { paths.ovftool = file; break }
  }
  const available = {}
  for (const [action, file] of Object.entries(paths)) {
    if (file && path.isAbsolute(file) && (await inspect(file))?.isFile()) available[action] = file
  }
  return available
}

export async function openEditor(executable) {
  if (!executable) throw new Error('Configure networkEditorPath')
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { detached: true, stdio: 'ignore', shell: false })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve({ opened: true, applied: false })
    })
  })
}

export async function maintainDisk(inventory, item, args, opts, executable) {
  if (!executable) throw new Error('Configure vdiskmanagerPath')
  const vm = await inventory.detail(item.vmx)
  const disk = vm.disks.find(d => d.device === args.device && d.kind === 'disk' && d.present)
  if (!disk || !/\.vmdk$/i.test(disk.fileName) || /-\d{6}(?:-.*)?\.vmdk$/i.test(disk.fileName)) throw new Error('Select an attached base VMDK')
  const file = path.resolve(vm.folder, disk.fileName)
  if (!(await inspect(file))?.isFile() || !inside(await realpath(vm.folder), await realpath(file))) throw new Error('Expected a local disk')
  const snapshots = await inventory.vmrun.snapshots(item.vmx, { signal: opts.signal })
  if (!snapshots.ok || snapshots.snapshots.length || (await readdir(vm.folder)).some(f => /(?:\.vmdk\.lck|\.vmsn|-\d{6}.*\.vmdk)$/i.test(f))) {
    throw new Error('Cannot verify exclusive disk without snapshots')
  }
  const flags = args.operation === 'expand' ? ['-x', integer(args.capacityGB, 1, 65536, 'capacityGB') + 'GB']
    : [args.operation === 'compact' ? '-k' : '-d']
  await inventory.requireStopped(item.vmx, opts.signal)
  const refresh = await trackMaintenance(inventory, item.vmx, args.device, file)
  opts.progress?.('maintenance')
  const result = await runProcess(executable, [...flags, file], opts)
  inventory.invalidate()
  if (result.aborted || result.timedOut || result.code === null && !result.spawnError) {
    return { ok: false, reason: 'unconfirmed', file, aborted: result.aborted, timedOut: result.timedOut }
  }
  if (result.code !== 0) throw new Error('vmware-vdiskmanager failed: ' + result.code)
  opts.progress?.('verify')
  await refresh?.()
  return { ok: true, operation: args.operation, file }
}
