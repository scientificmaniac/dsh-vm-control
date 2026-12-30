import path from 'node:path'
import { mkdir, realpath, rmdir, writeFile } from 'node:fs/promises'
import { inspect, inside, requireNewDirectory } from './files.js'
import { cpuTopology, MAX_MEMORY_MB, NIC_MODELS } from './hardware.js'
import { integer } from './readiness.js'
import { runProcess } from './vmrun.js'
import { readVmx, writeVmxText } from './vmx.js'
import { getLocale } from './i18n.js'

export const GUEST_TEMPLATES = {
  'ubuntu-64': 'Ubuntu',
  'debian12-64': 'Debian 12',
  'rhel9-64': 'Red Hat Enterprise Linux 9',
  'fedora-64': 'Fedora',
  'other5xlinux-64': 'Linux 5.x',
  'windows9-64': 'Windows 10',
  'windows11-64': 'Windows 11',
  'windows2019srv-64': 'Windows Server 2019',
  'windows2019srvNext-64': 'Windows Server 2022',
  'other-64': 'Other x64',
}

export function win11Notice() {
  return getLocale() === 'zh'
    ? '仅创建 Windows 11 硬件模板。安装前请在 VMware 中启用虚拟机加密、添加 TPM 2.0 并核对安全启动和处理器兼容性。'
    : 'Windows 11 hardware template only. Before installing, enable encryption and add TPM 2.0 in VMware. Check Secure Boot and processor compatibility.'
}

function localPath(file) {
  if (!path.isAbsolute(file) || /[\0\r\n"|]/.test(file) || /^[\\/]{2}/.test(file)
      || (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(file) || file.slice(2).includes(':')))) {
    throw new Error('Expected a local absolute path')
  }
}

async function sourceFile(file, pattern) {
  localPath(file)
  const meta = await inspect(file)
  if (!pattern.test(file) || !meta?.isFile() || !meta.size) throw new Error('Select a non-empty local ' + pattern + ' file')
}

function checkName(name) {
  if (!name || name !== name.trim() || name.length > 100 || /[\\/:*?"<>|\x00-\x1f]|[. ]$|^[.-]/.test(name)
    || /^(con|aux|prn|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) throw new Error('Invalid VM or package name')
}

// x86-64, hardware version 20. No unattended installer, guest secrets or simulated TPM.
export async function buildVmx(args) {
  const { name, guestOS, isoPath, cpus, memoryMB, capacityGB, nicMode, nicName, nicModel = 'e1000e' } = args
  if (process.arch !== 'x64') throw new Error('These VM templates require an x64 host')
  checkName(name)
  if (!Object.hasOwn(GUEST_TEMPLATES, guestOS)) throw new Error('Unknown guest OS template')
  const win11 = guestOS === 'windows11-64'
  const topology = cpuTopology(cpus, args.coresPerSocket, args.sockets)
  integer(memoryMB, 4, MAX_MEMORY_MB, 'memoryMB')
  if (memoryMB % 4) throw new Error('Memory must be a multiple of 4 MB')
  integer(capacityGB, 1, 8192, 'capacityGB')
  if (win11 && (cpus < 2 || memoryMB < 4096 || capacityGB < 64)) throw new Error('Windows 11 requires ≥2 vCPU, ≥4096 MB RAM and ≥64 GB disk. ' + win11Notice())
  if (!['nat', 'bridged', 'hostonly', 'custom'].includes(nicMode) || !NIC_MODELS.includes(nicModel)) throw new Error('Invalid network configuration')
  if (nicMode === 'custom' && !/^vmnet\d{1,3}$/i.test(nicName)) throw new Error('Expected VMnet number')
  if (isoPath) await sourceFile(isoPath, /\.iso$/i)
  return writeVmxText('', {
    '.encoding': 'UTF-8', 'config.version': '8', 'virtualHW.version': '20',
    displayName: name, guestOS, ...topology, memsize: memoryMB,
    firmware: 'efi', 'uefi.secureBoot.enabled': win11 ? 'TRUE' : 'FALSE',
    'pciBridge0.present': 'TRUE',
    ...Object.fromEntries([4, 5, 6, 7].flatMap(i => [
      ['pciBridge' + i + '.present', 'TRUE'],
      ['pciBridge' + i + '.virtualDev', 'pcieRootPort'],
      ['pciBridge' + i + '.functions', '8'],
    ])),
    'sata0.present': 'TRUE', 'sata0:0.present': 'TRUE', 'sata0:0.fileName': name + '.vmdk',
    ...(isoPath ? {
      'sata0:1.present': 'TRUE', 'sata0:1.deviceType': 'cdrom-image',
      'sata0:1.fileName': isoPath, 'sata0:1.startConnected': 'TRUE',
    } : {}),
    'ethernet0.present': 'TRUE', 'ethernet0.connectionType': nicMode,
    'ethernet0.virtualDev': nicModel, 'ethernet0.addressType': 'generated',
    ...(nicMode === 'custom' ? { 'ethernet0.vnet': nicName } : {}),
  }).text
}

async function verifyVm(vmx) {
  const stat = await inspect(vmx)
  if (!stat?.isFile() || !stat.size || stat.size > 4 * 1024 * 1024) throw new Error('VMX output missing or invalid')
  const { info, entries } = await readVmx(vmx, { fresh: true })
  if (!entries['config.version'] || !info.hwVersion || !info.disks.some(d => d.kind === 'disk')) throw new Error('VMX hardware or disk is missing')
  const root = await realpath(path.dirname(vmx))
  for (const disk of info.disks.filter(d => d.kind === 'disk')) {
    const file = path.resolve(path.dirname(vmx), disk.fileName)
    const meta = inside(path.dirname(vmx), file) && await inspect(file)
    if (!/\.vmdk$/i.test(file) || !meta?.isFile() || !meta.size || !inside(root, await realpath(file))) {
      throw new Error('Expected a local VMDK in the new VM directory')
    }
  }
  return info
}

// Reserve a fresh directory. A failed converter can leave a partial disk. Keep
// it for inspection and never recursively remove or overwrite an output tree.
export async function provision(inventory, action, args, opts, tools, item, run = runProcess) {
  const { destination, name, packagePath } = args
  const create = action === 'createVm'
  const exporting = action === 'exportOvf'
  const executable = create ? tools.diskMaintenance : tools.ovftool
  if (!executable) throw new Error(create ? 'Configure vdiskmanagerPath' : 'Configure ovftoolPath')
  checkName(name)
  localPath(destination)
  await requireNewDirectory(destination, inventory)
  const target = path.join(destination, name + '.' + (exporting ? args.packageFormat : 'vmx'))
  const parent = await realpath(path.dirname(destination))
  const canonical = path.join(parent, path.basename(destination), path.basename(target))
  if (inside(inventory.trashDir, canonical)) throw new Error('Choose an output outside trash')
  let text, argv
  if (exporting) {
    if (!['ovf', 'ova'].includes(args.packageFormat)) throw new Error('Expected ovf or ova')
    await inventory.requireStopped(item.vmx, opts.signal)
    const { info } = await readVmx(item.vmx, { fresh: true })
    if (info.encrypted || info.vtpm) throw new Error('Cannot export an encrypted or TPM-equipped VM with this workflow')
    if (inside(await realpath(path.dirname(item.vmx)), canonical)) throw new Error('Choose a directory outside the source VM')
    argv = ['--noImageFiles', '--shaAlgorithm=SHA256', item.vmx, target]
  } else {
    inventory.assertWritable(target)
    inventory.assertWritable(canonical)
    await inventory.checkName(name, target)
    if (await inventory.store.get(target)) throw new Error('Target already registered')
    if (create) {
      text = await buildVmx(args)
      argv = ['-c', '-s', args.capacityGB + 'GB', '-a', 'lsilogic', '-t', '0', path.join(destination, name + '.vmdk')]
    } else {
      await sourceFile(packagePath, /\.(ovf|ova)$/i)
      argv = ['--diskMode=monolithicSparse', '--name=' + name, packagePath, target]
    }
  }
  return inventory.exclusive(target, async () => {
    opts.signal?.throwIfAborted()
    await mkdir(destination, { mode: 0o700 })
    try {
      opts.progress?.(create ? 'disk' : exporting ? 'export' : 'import')
      const result = await run(executable, argv, { ...opts, nonInteractive: true })
      if (result.aborted || result.timedOut || opts.signal?.aborted || result.code === null && !result.spawnError) {
        return { ok: false, reason: 'unconfirmed', file: target, timedOut: result.timedOut, aborted: result.aborted || opts.signal?.aborted }
      }
      if (result.code !== 0) {
        const hint = packagePath?.includes('#') ? ' Move the package and companion files to a path without #.' : ''
        throw new Error((create ? 'vmware-vdiskmanager' : 'OVF Tool') + ' failed (' + result.code + ')' + hint)
      }
      opts.progress?.('verify')
      if (exporting) {
        const meta = await inspect(target)
        if (!meta?.isFile() || !meta.size) throw new Error('Package output missing')
        return { ok: true, file: target, bytes: meta.size, packageFormat: args.packageFormat }
      }
      if (create) {
        const disk = await inspect(argv.at(-1))
        if (!disk?.isFile() || !disk.size) throw new Error('No disk created')
        await writeFile(target, text, { flag: 'wx', mode: 0o600 })
      }
      const info = await verifyVm(target)
      opts.signal?.throwIfAborted()
      opts.progress?.('register')
      await inventory.register({ vmxPath: target, name })
      return { ok: true, vmx: target, registered: true, guestOS: info.guestOS,
        installationRequired: create, warning: info.guestOS === 'windows11-64' && !info.vtpm ? win11Notice() : undefined }
    } catch (error) {
      await rmdir(destination).catch(() => {})
      throw Object.assign(new Error(error.message + ' · ' + destination), { code: error.code, category: error.category })
    } finally { inventory.invalidate() }
  })
}
