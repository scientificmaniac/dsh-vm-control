// Opt-in integration check. Only an isolated blank disk. Never start any VM.
import assert from 'node:assert/strict'
import { mkdtemp, rm, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Inventory } from '../lib/inventory.js'
import { Store } from '../lib/store.js'
import { Vmrun } from '../lib/vmrun.js'
import { createOperations } from '../lib/operations.js'

const root = await mkdtemp(path.resolve('.dsh-ovf-'))
try {
  const store = new Store({ dir: path.join(root, 'data'), roots: [root] })
  const inventory = new Inventory({ store, vmrun: new Vmrun(), metrics: false, trashDir: path.join(root, 'trash') })
  const execute = createOperations({ inventory, permissions: { provision: true, ovf: true } })
  const run = async (action, args) => {
    const result = await execute(action, { ...args, destination: path.join(root, args.name), confirm: true, timeoutMs: 90000 })
    assert.equal(result.ok, true, JSON.stringify(result))
    console.log('OK', action, args.name)
    return result
  }
  const isoPath = path.join(root, 'dummy.iso')
  await writeFile(isoPath, Buffer.alloc(2048))
  const { vmx } = await run('createVm', { name: 'DSH test', guestOS: 'ubuntu-64', cpus: 2, memoryMB: 1024,
    nicMode: 'nat', isoPath, capacityGB: 1 })
  assert.equal((await inventory.detail(vmx)).disks.find(d => d.kind === 'cdrom').fileName, isoPath)
  assert.equal((await execute('storage', { vm: vmx })).disks[0].capacityBytes, 2 ** 30)
  const original = await inventory.detail(vmx)
  assert.equal(original.sockets, 1)
  assert.equal(original.coresPerSocket, 2)
  assert.equal(original.nics[0].virtualDev, 'e1000e')
  for (const packageFormat of ['ova', 'ovf']) {
    const { file } = await run('exportOvf', { vm: vmx, name: (packageFormat === 'ovf' ? '迁移包 ' : 'Package ') + packageFormat, packageFormat })
    const files = await readdir(path.dirname(file))
    assert.ok(!files.some(name => name.endsWith('.iso')))
    if (packageFormat === 'ovf') assert.ok(files.some(name => name.endsWith('.mf')) && files.some(name => name.endsWith('.vmdk')))
    const imported = await run('importOvf', { name: (packageFormat === 'ovf' ? '回导 ' : 'Imported ') + packageFormat, packagePath: file })
    const entry = await inventory.detail(imported.vmx)
    assert.equal(entry.cpus, 2)
    assert.equal(entry.memoryMB, 1024)
    assert.ok(entry.registered)
    assert.equal((await execute('storage', { vm: entry.id })).disks[0].capacityBytes, 2 ** 30)
  }
  assert.equal((await store.listVms()).length, 3)
  for (const name of ['base', 'child']) {
    const created = await inventory.createSnapshot(vmx, name)
    assert.ok(created.ok, JSON.stringify(created.result))
    console.log('OK snapshot', name)
  }
  const branch = await inventory.snapshots(vmx)
  assert.deepEqual(branch.snapshots.map(s => [s.name, s.depth]), [['base', 0], ['child', 1]])
  const reverted = await inventory.revertSnapshot(vmx, 'base', { revision: branch.revision })
  assert.ok(reverted.ok && reverted.protection)
  const after = await inventory.snapshots(vmx)
  assert.ok(after.snapshots.some(s => s.name === reverted.protection))
  console.log('OK protected revert')
  assert.ok((await inventory.deleteSnapshot(vmx, 'child', { revision: after.revision, children: true })).ok)
  assert.deepEqual((await inventory.snapshots(vmx)).snapshots.map(s => s.name), ['base'])
  console.log('OK delete reviewed branch')
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
