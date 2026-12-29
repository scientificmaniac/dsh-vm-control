import path from 'node:path'
import { inspect, inside } from './files.js'
import { integer } from './readiness.js'

// Workstation / Fusion 单台虚拟机规格，独立于宿主机资源。
// https://www.vmware.com/products/desktop-hypervisor/workstation-and-fusion
export const MAX_VCPUS = 32
export const MAX_MEMORY_MB = 128 * 1024

export const NIC_MODELS = ['e1000', 'e1000e', 'vmxnet3']

export function cpuTopology(cpus, coresPerSocket, sockets) {
  integer(cpus, 1, MAX_VCPUS, 'cpus')
  if (sockets !== undefined) integer(sockets, 1, cpus, 'sockets')
  const cores = integer(coresPerSocket ?? cpus / (sockets ?? 1), 1, cpus, 'coresPerSocket')
  if (cpus % cores || (sockets !== undefined && sockets * cores !== cpus)) throw new Error('vCPU = sockets × coresPerSocket')
  return { numvcpus: String(cpus), 'cpuid.coresPerSocket': String(cores) }
}

export function deviceSlot(device) {
  const match = /^(ide|scsi|sata|nvme)([0-3]):(\d{1,2})$/.exec(device)
  if (!match) throw new Error('Invalid device or media')
  const [, bus, c, u] = match
  if (+u >= ({ ide: 2, scsi: 16, sata: 30, nvme: 15 })[bus] || (bus === 'ide' && +c > 1)
    || (bus === 'scsi' && +u === 7) || String(+u) !== u) throw new Error('Invalid controller unit')
  return { bus, c, u }
}

export async function hardwareUpdates(entry, patch) {
  const changes = {}
  const flag = (key, value) => {
    if (value === undefined) return
    if (typeof value !== 'boolean') throw new Error(key + ' requires boolean')
    changes[key] = value ? 'TRUE' : 'FALSE'
  }
  if (patch.firmware !== undefined) {
    if (!['bios', 'efi'].includes(patch.firmware)) throw new Error('firmware ∈ bios, efi')
    changes.firmware = patch.firmware
  }
  if (patch.nicModel !== undefined) {
    if (!NIC_MODELS.includes(patch.nicModel)) throw new Error('Invalid NIC model')
    changes['ethernet' + integer(patch.nicIndex ?? 0, 0, 9, 'nicIndex') + '.virtualDev'] = patch.nicModel
  }
  if (patch.secureBoot !== undefined || patch.firmware !== undefined) {
    if (entry.encrypted || entry.vtpm === true) throw new Error('Use VMware to manage firmware on encrypted or TPM-equipped VMs')
    const efi = (patch.firmware ?? entry.firmware) === 'efi'
    if (!efi && (patch.secureBoot ?? entry.secureBoot)) throw new Error('Secure Boot requires EFI')
    if (patch.secureBoot === true && !(Number(entry.hwVersion) >= 13)) throw new Error('Verify virtual hardware version 13 or newer')
    flag('uefi.secureBoot.enabled', patch.secureBoot)
  }
  if (patch.bootOrder !== undefined) {
    const devices = patch.bootOrder.split(',').map(s => s.trim().toLowerCase())
    if (new Set(devices).size !== devices.length || devices.some(d => !/^(hdd|cdrom|floppy|ethernet[0-9])$/.test(d))) throw new Error('Invalid bootOrder')
    changes[(patch.firmware ?? entry.firmware) === 'efi' ? 'efi.bootOrder' : 'bios.bootOrder'] = devices.join(',')
  }
  flag('vhv.enable', patch.nestedVirtualization)
  flag('mks.enable3d', patch.accelerate3d)
  flag('sound.present', patch.sound)
  flag('usb.present', patch.usb)
  flag('serial0.present', patch.serial)
  if (patch.vramMB !== undefined) changes['svga.vramSize'] = String(integer(patch.vramMB, 1, 1024, 'vramMB') * 1048576)
  if (patch.nicPresent !== undefined) flag('ethernet' + integer(patch.nicIndex ?? 0, 0, 9, 'nicIndex') + '.present', patch.nicPresent)
  if (patch.controller !== undefined) {
    if (!/^(scsi|sata|nvme)[0-3]$/.test(patch.controller) || patch.present === undefined) throw new Error('Invalid controller / present')
    if (!patch.present && entry.disks.some(d => d.device.startsWith(patch.controller + ':') && d.present)) throw new Error('Controller in use')
    flag(patch.controller + '.present', patch.present)
  }
  if (patch.media !== undefined) {
    const { device, media, hostPath } = patch
    const { bus, c } = deviceSlot(device)
    if (!['mount', 'eject', 'attach', 'detach'].includes(media)) throw new Error('Invalid device or media')
    const previous = entry.disks.find(d => d.device === device)
    const optical = media === 'mount' || media === 'eject'
    if (previous && previous.kind !== (optical ? 'cdrom' : 'disk')) throw new Error('Device type mismatch')
    if (optical && !['ide', 'sata'].includes(bus)) throw new Error('ISO requires IDE or SATA')
    if (media === 'eject' || media === 'detach') {
      if (!previous?.present) throw new Error('Device not attached')
      if (optical) {
        changes[device + '.deviceType'] = 'cdrom-raw'
        changes[device + '.fileName'] = 'auto detect'
        flag(device + '.startConnected', false)
      } // Disk detach removes all slot keys in writeVmx, keeping the backing file.
    } else {
      if (!path.isAbsolute(hostPath) || !(await inspect(hostPath))?.isFile()) throw new Error('Existing absolute file required')
      if (optical) {
        if (!/\.iso$/i.test(hostPath)) throw new Error('ISO required')
        changes[device + '.deviceType'] = 'cdrom-image'
      } else {
        if (previous?.present || !/\.vmdk$/i.test(hostPath) || !inside(entry.folder, hostPath) ||
          entry.disks.some(d => d.present && path.resolve(entry.folder, d.fileName) === path.resolve(hostPath))) throw new Error('Use an empty slot and unattached VMDK inside the VM directory')
      }
      if (bus !== 'ide') flag(bus + c + '.present', true)
      flag(device + '.present', true)
      flag(device + '.startConnected', true)
      changes[device + '.fileName'] = optical ? hostPath : path.relative(entry.folder, hostPath)
    }
  }
  return changes
}
