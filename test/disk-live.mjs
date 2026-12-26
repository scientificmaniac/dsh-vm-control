// Opt-in Workstation test. Uses only an isolated, never booted VM and its own blank disk.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Inventory } from '../lib/inventory.js'
import { Store } from '../lib/store.js'
import { Vmrun } from '../lib/vmrun.js'
import { createOperations } from '../lib/operations.js'

const root = await mkdtemp(path.join(tmpdir(), 'dsh-offline-'))
try {
  const folder = path.join(root, 'fixture')
  const vmx = path.join(folder, 'fixture.vmx')
  await mkdir(folder)
  await writeFile(vmx, ['.encoding = "UTF-8"', 'config.version = "8"', 'virtualHW.version = "19"',
    'displayName = "DSH offline fixture"', 'guestOS = "otherlinux-64"', 'memsize = "512"',
    'scsi0.present = "TRUE"', 'scsi0.virtualDev = "lsilogic"', ''].join('\n'))
  await mkdir(vmx + '.lck')
  const store = new Store({ dir: path.join(root, 'data'), roots: [root] })
  const inventory = new Inventory({ store, vmrun: new Vmrun(), metrics: false, trashDir: path.join(root, 'data', 'trash') })
  const execute = createOperations({ inventory, permissions: { disk: true, diskDelete: true, clone: true, restore: true, devices: true, maintenance: true } })
  const run = async (action, args = {}) => {
    const result = await execute(action, { vm: vmx, confirm: true, ...args })
    assert.notEqual(result.ok, false, JSON.stringify(result))
    console.log('OK', action)
    return result
  }
  const disk = { device: 'scsi0:0', diskName: 'scratch.vmdk' }
  await run('createDisk', { ...disk, capacityGB: 1 })
  assert.equal((await run('storage')).disks[0].capacityBytes, 2 ** 30)
  await run('diskMaintenance', { device: disk.device, operation: 'expand', capacityGB: 2 })
  assert.equal((await run('storage')).disks[0].capacityBytes, 2 ** 31)
  await run('clone', { name: 'OfflineCopy', destination: path.join(root, 'copy'), register: false })
  await run('media', { device: disk.device, media: 'detach' })
  await run('restoreBackup')
  await run('deleteDisk', disk)
  assert.equal((await run('storage')).disks.length, 0)
  await assert.rejects(run('restoreBackup'), /missing disk/)
  console.log('OK missing disk blocked')
  assert.equal((await inventory.remove(vmx, { mode: 'trash' })).ok, true)
  const [{ trashId }] = (await run('trash')).items
  assert.equal((await run('restore', { trashId })).vmx, vmx)
  await run('upgradevm', { timeoutMs: 30000 })
  assert.ok(Number((await inventory.detail(vmx)).hwVersion) > 19)
  console.log('OK hardware version advanced')
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
