import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:net'
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { Inventory } from '../lib/inventory.js'
import { Store } from '../lib/store.js'
import { Vmrun, parsePortForwardings, WORKSTATION_COMMANDS } from '../lib/vmrun.js'
import { readVmx } from '../lib/vmx.js'
import { catalog, scopes } from '../lib/catalog.js'
import { createOperations } from '../lib/operations.js'
import { parseCommand } from '../lib/command.js'
import { History } from '../lib/history.js'
import { createVmApi } from '../lib/vm-api.js'
import { redactSecrets } from '../lib/diagnostics.js'
import { guestMetrics } from '../lib/guest-metrics.js'
import { LOCAL_TRASH } from '../lib/recovery.js'
import { classifyFailure } from '../lib/vmrun.js'
import { mapWindowsProcesses } from '../lib/metrics.js'
import { changeDisk } from '../lib/disks.js'
import { writeVmx } from '../lib/vmx.js'
import { createScheduler } from '../lib/schedules.js'
import { createServer as httpServer } from 'node:http'

test('scheduled VMX backups persist across restarts and can be previewed and restored by owned ID only', async t => {
  const { vmx, folder, config, inventory, run, state, history } = await setup(t)
  await writeFile(path.join(folder, 'base.vmdk'), 'base')
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 2, keep: 1 }]
  const start = Date.now()
  const grants = { schedule: true, retention: true }
  const create = () => createScheduler({ inventory, config, permissions: grants })
  const items = async () => (await run('schedules')).schedules.backup.items
  await create()(start)
  const [first] = await items()
  assert.ok(first.id)
  await writeVmx(vmx, { memsize: '2048' })
  await create()(start + 60000)
  assert.deepEqual(await items(), [first])
  assert.equal((await run('backup', { backupId: first.id })).diff[0].backup, '512')
  await assert.rejects(run('restoreBackup', { backupId: '../bad' }))
  await run('restoreBackup', { backupId: first.id })
  assert.equal((await readVmx(vmx)).info.memoryMB, 512)
  state.running = true
  await create()(start + 120000)
  assert.deepEqual(await items(), [first])
  state.running = false
  await create()(start + 240000)
  assert.equal((await items()).length, 1)
  await assert.rejects(run('backup', { backupId: first.id }))
  assert.ok((await history.audit(inventory)).some(e => e.channel === 'schedule' && e.result === 'failed'))
})

test('scheduled snapshot retention requires a separate grant and preserves manual snapshots and children', async t => {
  const { vmx, config, inventory, run } = await setup(t)
  const names = ['manual', 'dsh-manual']
  const deleted = []
  inventory.createSnapshot = async (_, name) => { names.push(name); return { ok: true } }
  inventory.snapshots = async () => ({ ok: true, snapshots: names.map(name => ({ name })) })
  inventory.deleteSnapshot = async (_, name, opts) => {
    assert.equal(opts.children, false)
    deleted.push(name)
    names.splice(names.indexOf(name), 1)
    return { ok: true }
  }
  config.schedules = [{ vm: vmx, kind: 'snapshot', intervalMinutes: 1, keep: 1 }]
  const grants = { snapshot: true }
  const tick = createScheduler({ inventory, config, permissions: grants })
  await tick(100000)
  assert.equal(names.length, 2)
  grants.schedule = true
  await tick(200000)
  await tick(300000)
  assert.equal(deleted.length, 0)
  const previous = names.slice(2)
  grants.retention = true
  await tick(400000)
  assert.deepEqual(deleted, previous)
  assert.deepEqual(names.slice(0, 2), ['manual', 'dsh-manual'])
  assert.equal((await run('schedules')).schedules.snapshot.items.length, 1)
})

test('vmrest only uses local configured credentials, fixed routes and validated DHCP data', async t => {
  const { inventory, config } = await setup(t)
  const sent = []
  const server = httpServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    sent.push([req.method, req.url, text, req.headers.authorization])
    if (req.url.includes('vmnet2/')) {
      res.writeHead(302, { Location: '/private' })
      return res.end('sensitive')
    }
    res.end(JSON.stringify({ mactoips: [{ mac: '00:50:56:00:00:11', ip: '192.168.0.4' }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  config.vmrest = { port: server.address().port, username: 'vmtest', credentialRef: 'rest' }
  const credentials = () => ({ resolve: async ref => ({ value: ref === 'rest' ? 'fixture' : undefined }) })
  const execute = createOperations({ inventory, config, permissions, credentials })
  const args = { network: 'VMnet9', mac: '00:50:56:00:00:11', guestIp: '192.168.0.4', confirm: true }
  await execute('createNetwork', { ...args, networkType: 'nat' })
  assert.equal((await execute('dhcpBindings', args)).bindings[0].ip, args.guestIp)
  await execute('setDhcpBinding', args)
  await execute('deleteDhcpBinding', args)
  await assert.rejects(execute('setDhcpBinding', { ...args, mac: '../x' }))
  await assert.rejects(execute('deleteDhcpBinding', { ...args, confirm: false }))
  await assert.rejects(execute('dhcpBindings', { network: 'vmnet2' }), /HTTP 302$/)
  assert.equal(sent.length, 5)
  assert.ok(sent.every(row => row[3] === 'Basic ' + Buffer.from('vmtest:fixture').toString('base64')))
  assert.deepEqual(sent[0].slice(0, 3), ['POST', '/api/vmnets', '{"name":"vmnet9","type":"nat"}'])
  assert.deepEqual(sent[2].slice(0, 3), ['PUT', '/api/vmnet/vmnet9/mactoip/' + args.mac, '{"IP":"192.168.0.4"}'])
  assert.equal(sent[3][2], '{"IP":""}')
})

test('residual VMX locks survive edits while running, suspended, unknown and disk locks remain blocked', async t => {
  const { vmx, folder, inventory, state } = await setup(t)
  const lock = vmx + '.lck'
  await mkdir(lock)
  await writeFile(path.join(lock, 'M12345.lck'), 'old')
  assert.equal((await inventory.configure(vmx, { memoryMB: 1024 })).ok, true)
  assert.deepEqual(await readdir(lock), ['M12345.lck'])
  state.running = true
  await assert.rejects(inventory.requireStopped(vmx))
  state.running = false
  for (const name of ['box-abc.vmss', 'base.vmdk.lck', 'box.vmem.lck']) {
    const file = path.join(folder, name)
    await writeFile(file, '')
    await assert.rejects(inventory.requireStopped(vmx))
    await rm(file)
  }
  for (const stdout of ['Total running VMs: 1\n', '', 'unexpected output']) {
    inventory.vmrun.run = async () => ({ ok: true, stdout })
    await assert.rejects(inventory.requireStopped(vmx))
  }
})

test('GBK VMX and parent paths round-trip without rewriting legacy bytes or CRLF', async t => {
  const { vmx, folder, run } = await setup(t)
  const bytes = Buffer.concat([Buffer.from('.encoding = "GBK"\r\ndisplayName = "'), Buffer.from('c8edbcfeb0b2c8ab', 'hex'),
    Buffer.from('windows"\r\nmemsize = "512"\r\nscsi0:1.present = "FALSE"\r\nscsi0:1.fileName = "old.vmdk"\r\n')])
  await writeFile(vmx, bytes)
  assert.equal((await readVmx(vmx)).info.displayName, '软件安全windows')
  assert.equal((await readVmx(vmx)).info.disks.length, 0)
  const result = await writeVmx(vmx, { memsize: '768' })
  assert.deepEqual(await readFile(result.backupPath), bytes)
  assert.deepEqual(await readFile(vmx), Buffer.from(bytes.toString('latin1').replace('512', '768'), 'latin1'))
  await assert.rejects(writeVmx(vmx, { displayName: '🚀' }))
  await writeFile(path.join(folder, 'child.vmdk'), Buffer.concat([Buffer.from('parentFileNameHint="CentOS 7 '),
    Buffer.from('d7eed0a1cfb5cdb3', 'hex'), Buffer.from('.vmdk"\n')]))
  assert.equal((await run('storage')).disks[0].parent, 'CentOS 7 最小系统.vmdk')
})

test('configured port readiness works without Tools, only for a running VM', async t => {
  const { opts, vmx, state, calls } = await setup(t)
  const server = createServer(socket => socket.end())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const inv = new Inventory({ ...opts, policy: { staticIps: { [vmx]: '127.0.0.1' } } })
  state.tools = 'installed'
  state.ip = ''
  const args = { stage: 'port', port: server.address().port, intervalMs: 10, timeoutMs: 100 }
  assert.equal((await inv.waitReady(vmx, args)).ok, false)
  state.running = true
  state.unsupported = 'checkToolsState'
  const result = await inv.waitReady(vmx, { ...args, timeoutMs: 1000 })
  assert.equal(result.ipSource, 'static')
  assert.equal(result.ok, true)
  assert.ok(calls.every(c => c.args[0] === 'list'))
  assert.equal((await inv.detail(vmx)).staticIp, '127.0.0.1')
  assert.throws(() => new Inventory({ ...opts, policy: { staticIps: { [vmx]: 'example.com' } } }))
})

test('reports NAT failures and matches restricted processes only by fresh unambiguous logs', async t => {
  assert.equal(classifyFailure('Error: Failed to set port forwarding'), 'permission')
  assert.equal(classifyFailure('Error: Host network type is not nat'), 'not-nat')
  assert.equal(classifyFailure('Error: Given port forwarding cannot be found'), 'forward-missing')
  const { folder, vmx } = await setup(t)
  const date = '2026-12-26T06:41:41.940Z'
  await writeFile(path.join(folder, 'vmware.log'), date + ' -INFO vmware-vmx.exe 28200 [ws@4413] Log for VMware Workstation pid=28200 version=17')
  const row = { pid: 28200, startedAt: Date.parse(date), workingSetBytes: 12345 }
  const result = await mapWindowsProcesses([row], [vmx])
  assert.equal(result.samples[0].source, 'vmware.log')
  assert.equal(result.samples[0].workingSetBytes, 12345)
  assert.equal((await mapWindowsProcesses([{ ...row, startedAt: row.startedAt + 60000 }], [vmx])).unmatched, 1)
  await writeFile(path.join(folder, 'other.vmx'), sample)
  assert.equal((await mapWindowsProcesses([row], [vmx])).unmatched, 1)
})

test('createDisk and deleteDisk enforce ownership, independent consent, snapshots and missing disk guard', async t => {
  const { vmx, folder, inventory, run } = await setup(t)
  const args = { device: 'scsi0:1', diskName: 'test.vmdk', diskAdapter: 'lsilogic', capacityGB: 1 }
  const create = override => changeDisk(inventory, vmx, 'createDisk', { ...args, ...override }, {}, 'fixture', async (_, argv) => {
    assert.deepEqual(argv.slice(0, -1), ['-c', '-s', '1GB', '-a', 'lsilogic', '-t', '0'])
    await writeFile(argv.at(-1), 'fixture')
    return { code: 0 }
  })
  await writeFile(path.join(folder, 'base.vmdk'), 'base')
  await assert.rejects(create({ diskName: '../file.vmdk' }))
  await assert.rejects(create({ device: 'scsi0:7' }))
  await assert.rejects(create({ device: 'scsi0:0' }))
  const result = await create()
  await assert.rejects(create(), /in use/)
  await assert.rejects(run('deleteDisk', { ...args, confirm: false }))
  await assert.rejects(createOperations({ inventory, permissions: { disk: true } })('deleteDisk', { vm: vmx, ...args, confirm: true }))
  await assert.rejects(run('deleteDisk', { device: 'scsi0:0', diskName: 'base.vmdk' }), /original disk/)
  const meta = path.join(folder, 'box.vmsd')
  await writeFile(meta, 'snapshot0.displayName = "base"\nsnapshot0.disk0.fileName = "test.vmdk"')
  await assert.rejects(run('deleteDisk', args), /snapshot/)
  await writeFile(meta, 'snapshot0.displayName = "base"\nsnapshot0.disk0.fileName = "base.vmdk"')
  await writeVmx(vmx, { 'scsi0:1.redo': '' })
  await run('media', { device: args.device, media: 'detach' })
  assert.doesNotMatch(await readFile(vmx, 'utf8'), /scsi0:1/i)
  assert.equal(await readFile(result.file, 'utf8'), 'fixture')
  await run('deleteDisk', args)
  await assert.rejects(readFile(result.file))
  assert.deepEqual((await run('backup')).missingDisks, ['test.vmdk'])
  await assert.rejects(run('restoreBackup'), /test\.vmdk/)
})

const sample = ['displayName = "My VM"', 'guestOS = "ubuntu-64"', 'numvcpus = "2"', 'memsize = "512"',
  'scsi0:0.fileName = "base.vmdk"', 'sharedFolder0.guestName = "demo"', 'sharedFolder0.hostPath = "lab"'].join('\n')
const permissions = Object.fromEntries(scopes.map(scope => [scope, true]))

test('catalog reaches every command missing in the 1.1.1 inventory', () => {
  const existing = 'start stop reset suspend pause unpause listSnapshots snapshot deleteSnapshot revertToSnapshot listHostNetworks getGuestIPAddress list checkToolsState deleteVM'.split(' ')
  const supported = new Set([...existing, ...Object.values(catalog).map(spec => spec.command)])
  assert.deepEqual(WORKSTATION_COMMANDS.filter(key => !supported.has(key)), [])
})

test('guest metrics use fixed commands, validate results and clean up generated guest files', async () => {
  for (const guestFamily of ['windows', 'linux']) {
    const calls = []
    const vmrun = {
      supports: async () => true,
      run: async argv => {
        calls.push(argv)
        if (argv[0] === 'CopyFileFromGuestToHost') await writeFile(argv[3], '25\n512\n128\n2048\n1024')
        return { ok: true }
      },
    }
    const result = await guestMetrics(vmrun, { vmx: 'test', guestFamily }, { timeoutMs: 5000 })
    assert.equal(result.cpuPercent, 25)
    assert.equal(result.memoryBytes, 524288)
    assert.equal(result.freeDiskBytes, 1048576)
    assert.equal(calls.at(-1)[0], 'deleteFileInGuest')
    assert.equal(calls.at(-1)[2], calls[1][2])
    await assert.rejects(readFile(calls[1][3]))
  }
})

test('directory on a different volume is indexed by sidecar and hidden from scans', async t => {
  const { root, inventory, run } = await setup(t)
  const vmx = path.join(root, 'restored', 'restored.vmx')
  const local = path.join(root, LOCAL_TRASH, 'entry')
  await mkdir(local, { recursive: true })
  await writeFile(path.join(local, 'restored.vmx'), 'displayName = "Other"')
  await mkdir(inventory.trashDir, { recursive: true })
  await writeFile(path.join(inventory.trashDir, 'entry.json'), JSON.stringify({ record: { vmx, name: 'Other' }, local: true }))
  assert.equal((await inventory.list()).entries.length, 1)
  const [row] = (await run('trash')).items
  assert.equal(row.original, vmx)
  assert.equal((await run('restore', row)).vmx, vmx)
  assert.equal((await inventory.list()).entries.length, 2)
})

test('overlapping changes are refused while a VM mutation holds the lock', async t => {
  const { inventory, vmx } = await setup(t)
  await inventory.exclusive(vmx, async () => {
    await assert.rejects(inventory.configure(vmx, { memoryMB: 1024 }), /busy/)
    await assert.rejects(inventory.power(vmx, 'start'), /busy/)
  })
  assert.equal((await inventory.configure(vmx, { memoryMB: 1024 })).ok, true)
})

test('guest command timeout is never reported as a clean failure or success', async t => {
  const { inventory, run, state } = await setup(t)
  const old = inventory.vmrun.run
  state.running = true
  inventory.vmrun.run = (args, options) => args[0] === 'runProgramInGuest'
    ? { ok: false, timedOut: true } : old(args, options)
  const result = await run('runProgramInGuest', { program: '/bin/true' })
  assert.equal(result.reason, 'unconfirmed')
  assert.equal(result.ok, false)
})

async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'vm-extra-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const dataDir = path.join(dir, 'data')
  const root = path.join(dir, 'vms')
  const folder = path.join(root, 'box')
  const vmx = path.join(folder, 'box.vmx')
  await mkdir(folder, { recursive: true })
  await writeFile(vmx, sample)
  const store = new Store({ dir: dataDir, roots: [root] })
  const calls = []
  const vmrun = new Vmrun()
  const state = { running: false, tools: 'running', ip: '127.0.0.1', unsupported: '' }
  vmrun.probe = async () => ({ found: true, commands: WORKSTATION_COMMANDS.filter(k => k !== state.unsupported) })
  vmrun.run = async (args, opts) => {
    calls.push({ args, opts })
    const [key] = args
    if (key === 'clone') await writeFile(args[2], sample)
    if (key === 'start') state.running = true
    if (key === 'captureScreen' || key === 'CopyFileFromGuestToHost') await writeFile(args.at(-1), 'fixture')
    return { ok: true, code: 0, stdout: {
      list: state.running ? 'Total running VMs: 1\n' + vmx : 'Total running VMs: 0', getGuestIPAddress: state.ip, checkToolsState: state.tools, listSnapshots: 'Total snapshots: 1\nbase',
      listPortForwardings: 'TCP 2222 -> 192.168.1.4:22 ssh', readVariable: 'my value',
    }[key] ?? '' }
  }
  const history = new History(dataDir)
  const opts = { store, vmrun, history, metrics: false, trashDir: path.join(dataDir, 'trash') }
  const inventory = new Inventory(opts)
  const config = { exchangeRoot: dir, guestCredentials: { [vmx]: { username: 'tester', credentialRef: 'login' } } }
  const credentials = () => ({ resolve: async ref => { assert.equal(ref, 'login'); return { value: 'not-a-real-password' } } })
  const operations = createOperations({ inventory, permissions, config, credentials })
  const run = (key, body = {}, signal) => operations(key, { vm: vmx, confirm: true, ...body }, signal)
  return { dir, dataDir, root, vmx, folder, calls, state, run, inventory, opts, history, config, operations }
}

test('forwardings validate inputs, preserve protocol and use ordered vmrun arguments', async t => {
  const { run, calls, state } = await setup(t)
  const args = { network: 'VMnet8', protocol: 'udp', hostPort: 2222, guestIp: '192.168.1.4', guestPort: 22, description: 'two words' }
  assert.equal((await run('portforwards')).forwards[0].hostPort, 2222)
  assert.equal(parsePortForwardings('1 TCP 2222 192.168.1.4 22 test')[0].guestPort, 22)
  await run('setPortForwarding', args)
  assert.deepEqual(calls.at(-1).args, ['setPortForwarding', 'VMnet8', 'udp', '2222', '192.168.1.4', '22', 'two words'])
  await run('deletePortForwarding', args)
  assert.deepEqual(calls.at(-1).args, ['deletePortForwarding', 'VMnet8', 'udp', '2222'])
  for (const bad of [{ guestPort: 0 }, { hostPort: 65536 }, { guestIp: 'invalid' }, { protocol: 'icmp' }, { network: '-gu' }, { confirm: false }]) {
    await assert.rejects(run('setPortForwarding', { ...args, ...bad }))
  }
  state.unsupported = 'setPortForwarding'
  await assert.rejects(run('setPortForwarding', args), /unavailable/)
  assert.equal(calls.length, 3)
})

test('readiness observes a real loopback port and power start can chain to IP', async t => {
  const { run, inventory, vmx } = await setup(t)
  const server = createServer(socket => socket.end())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const power = await inventory.power(vmx, 'start', { ready: { stage: 'ip', timeoutMs: 1000 } })
  assert.equal(power.ready.ip, '127.0.0.1')
  const result = await run('wait-ready', { stage: 'port', port: server.address().port, timeoutMs: 1000 })
  assert.equal(result.ok, true)
  assert.equal(result.reached, 'port')
})

test('readiness times out at last valid stage, honours cancellation and ignores stale list cache', async t => {
  const { run, state, inventory } = await setup(t)
  state.running = true
  state.ip = 'not an address'
  const result = await run('wait-ready', { stage: 'ip', intervalMs: 10, timeoutMs: 120 })
  assert.equal(result.reason, 'timeout')
  assert.equal(result.reached, 'tools')
  assert.equal(result.ip, undefined)
  state.tools = 'notRunning'
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 50)
  assert.equal((await run('wait-ready', {}, stop.signal)).reason, 'cancelled')
  inventory.vmrun.list = async () => new Promise(() => {})
  const hold = setTimeout(() => {}, 500)
  assert.equal((await run('wait-ready', { timeoutMs: 60 })).reason, 'timeout')
  clearTimeout(hold)
})

test('trash survives restart and preserves metadata without overwriting existing folders', async t => {
  const { run, inventory, vmx, folder, opts, dataDir, root } = await setup(t)
  await inventory.store.put({ vmx, name: 'My VM', tags: ['lab'], snapshots: { base: { note: 'test' } } })
  assert.equal((await inventory.remove(vmx)).ok, true)
  const id = (await run('trash')).items[0].trashId
  await mkdir(folder)
  await assert.rejects(run('restore', { trashId: id }), /destination/)
  await assert.rejects(run('restore', { trashId: '../box' }))
  const fresh = new Inventory({ ...opts, store: new Store({ dir: dataDir, roots: [root] }) })
  const restore = createOperations({ inventory: fresh, permissions })
  const target = path.join(root, 'restored')
  const result = await restore('restore', { trashId: id, confirm: true, destination: target })
  assert.equal((await fresh.resolve(result.vmx)).record.snapshots.base.note, 'test')
  assert.deepEqual((await fresh.detail(result.vmx)).tags, ['lab'])
  assert.equal((await run('trash')).items.length, 0)
})

test('legacy trash has no invented original and requires a new destination', async t => {
  const { run, inventory, root } = await setup(t)
  const folder = path.join(inventory.trashDir, 'legacy')
  await mkdir(folder, { recursive: true })
  await writeFile(path.join(folder, 'old.vmx'), 'displayName = "old"')
  const [info] = (await run('trash')).items
  assert.equal(info.legacy, true)
  await assert.rejects(run('restore', info))
  assert.equal((await run('restore', { ...info, destination: path.join(root, 'old') })).ok, true)
})

test('VMX diff hides private keys, restore saves rollback and refuses running or suspended VMs', async t => {
  const { inventory, run, vmx, state, folder } = await setup(t)
  await writeFile(path.join(folder, 'base.vmdk'), 'fixture')
  await inventory.configure(vmx, { cpus: 4 })
  await writeFile(vmx + '.dsh-vm-control.bak', sample + '\nencryption.keySafe = "SECRET"')
  const info = await run('backup')
  assert.equal(info.diff.find(d => d.key === 'numvcpus').backup, '2')
  assert.ok(!JSON.stringify(info).includes('SECRET'))
  const result = await run('restoreBackup')
  assert.match(await readFile(result.rollback, 'utf8'), /numvcpus = "4"/)
  assert.equal((await readVmx(vmx)).info.cpus, 2)
  state.running = true
  await assert.rejects(run('restoreBackup'), /powered off/)
  state.running = false
  await writeFile(path.join(folder, 'box-x.vmss'), '')
  await assert.rejects(run('upgradevm'), /powered off/)
})

test('storage counts deltas only once and reports VMDK and VMSD relationships', async t => {
  const { folder, run } = await setup(t)
  const base = 'RW 1024 SPARSE "base-s001.vmdk"'
  const delta = 'parentFileNameHint="base.vmdk"\nRW 1024 SPARSE "base-000001-s001.vmdk"'
  await writeFile(path.join(folder, 'base.vmdk'), base)
  await writeFile(path.join(folder, 'base-000001.vmdk'), delta)
  await writeFile(path.join(folder, 'box.vmsd'), 'snapshot0.displayName = "base"\nsnapshot0.disk0.fileName = "base.vmdk"')
  const info = await run('storage')
  assert.equal(info.deltaBytes, delta.length)
  assert.equal(info.diskBytes, base.length + delta.length)
  assert.equal(info.totalBytes, info.snapshotBytes + base.length + sample.length)
  assert.equal(info.disks.find(d => d.delta).parent, 'base.vmdk')
  assert.equal(info.disks[0].capacityBytes, 524288)
  assert.deepEqual(info.snapshots[0].disks, ['base.vmdk'])
})

test('clone reserves destination, checks snapshot, registers and refuses reuse', async t => {
  const { dir, inventory, run, calls } = await setup(t)
  const args = { destination: path.join(dir, 'new'), name: 'Copy box', cloneType: 'linked', snapshot: 'base' }
  await assert.rejects(run('clone', { ...args, snapshot: 'absent' }))
  const cloned = await run('clone', args)
  assert.equal((await inventory.resolve('Copy box')).vmx, cloned.vmx)
  assert.deepEqual(calls.find(c => c.args[0] === 'clone').args.slice(3), ['linked', '-snapshot=base', '-cloneName=Copy box'])
  await assert.rejects(run('clone', args))
  assert.equal((await run('upgradevm')).ok, true)
})

test('second NIC, ISO, controller, firmware and extra devices use backed up VMX updates', async t => {
  const { dir, run, vmx } = await setup(t)
  const hostPath = path.join(dir, 'linux.iso')
  await writeFile(hostPath, 'fixture')
  await run('adapter', { nicIndex: 1, nicMode: 'custom', nicName: 'VMnet3', nicPresent: true })
  await run('media', { device: 'sata0:1', media: 'mount', hostPath })
  await run('hardware', { firmware: 'efi', bootOrder: 'cdrom,hdd', sound: true, nestedVirtualization: true })
  assert.equal((await readVmx(vmx)).entries['efi.bootOrder'], 'cdrom,hdd')
  assert.equal((await readVmx(vmx)).entries['ethernet1.vnet'], 'VMnet3')
  await assert.rejects(run('controller', { controller: 'sata0', present: false }))
  await assert.rejects(run('media', { device: 'scsi0:0', media: 'mount', hostPath }))
  await run('media', { device: 'sata0:1', media: 'eject' })
  assert.equal((await readVmx(vmx)).entries['sata0:1.startConnected'], 'FALSE')
  await assert.rejects(run('adapter', { nicIndex: 18, nicPresent: true }))
  await assert.rejects(run('adapter', { nicMode: 'custom', nicName: 'net\nbad' }))
})

test('guest, shares, device and variable commands dispatch only with declared argument order', async t => {
  const { state, run, calls, vmx, dir, dataDir } = await setup(t)
  state.running = true
  const output = path.join(dir, 'download.txt')
  const inputs = {
    runProgramInGuest: [{ program: '/bin/echo', argv: ['hello world'] }, '/bin/echo', 'hello world'],
    runScriptInGuest: [{ interpreter: '/bin/sh', script: 'echo ok' }, '/bin/sh', 'echo ok'],
    CopyFileFromHostToGuest: [{ guestPath: '/tmp/one', hostPath: vmx }, vmx, '/tmp/one'],
    renameFileInGuest: [{ guestPath: '/tmp/a', newPath: '/tmp/b' }, '/tmp/a', '/tmp/b'],
    listProcessesInGuest: [{}], killProcessInGuest: [{ pid: 42 }, '42'], typeKeystrokesInGuest: [{ keys: 'ok' }, 'ok'],
    addSharedFolder: [{ name: 'demo', hostPath: dir }, 'demo', dir],
    setSharedFolderState: [{ name: 'demo', hostPath: dir, access: 'readonly' }, 'demo', dir, 'readonly'],
    removeSharedFolder: [{ name: 'demo' }, 'demo'],
    enableSharedFolders: [{ runtime: true }, 'runtime'], disableSharedFolders: [{}],
    connectNamedDevice: [{ device: 'sata0:1' }, 'sata0:1'], disconnectNamedDevice: [{ device: 'sata0:1' }, 'sata0:1'],
    readVariable: [{ kind: 'guestVar', name: 'v' }, 'guestVar', 'v'],
    writeVariable: [{ kind: 'guestEnv', name: 'v', value: '1' }, 'guestEnv', 'v', '1'],
    installTools: [{}],
  }
  for (const key of ['listDirectoryInGuest', 'fileExistsInGuest', 'directoryExistsInGuest', 'createDirectoryInGuest', 'deleteFileInGuest', 'deleteDirectoryInGuest']) {
    inputs[key] = [{ guestPath: '/tmp/one' }, '/tmp/one']
  }
  for (const [key, [args, ...tail]] of Object.entries(inputs)) {
    const result = await run(key, args)
    assert.equal(result.ok, true)
    assert.deepEqual(calls.at(-1).args, [key, vmx, ...tail])
    if (catalog[key].group === 'guest') assert.equal(calls.at(-1).opts.guest.username, 'tester')
    assert.ok(!JSON.stringify(result).includes('not-a-real-password'))
  }
  const transfer = { guestPath: '/tmp/one', hostPath: output }
  await run('CopyFileFromGuestToHost', transfer)
  assert.equal(await readFile(output, 'utf8'), 'fixture')
  await assert.rejects(run('CopyFileFromGuestToHost', transfer))
  await assert.rejects(run('CopyFileFromGuestToHost', { ...transfer, hostPath: path.resolve(dir, '../escape') }))
  assert.equal(path.dirname((await run('captureScreen')).file), path.join(dataDir, 'screenshots'))
  state.tools = 'notRunning'
  await assert.rejects(run('listProcessesInGuest'), /Tools/)
})

test('policies deny unknown paths, read-only writes, missing guest credentials and disabled capabilities', async t => {
  const { opts, vmx, inventory, state, calls } = await setup(t)
  const hidden = new Inventory({ ...opts, policy: { allowVms: [] } })
  assert.equal((await hidden.list()).entries.length, 0)
  await assert.rejects(hidden.resolve(vmx))
  const visible = new Inventory({ ...opts, policy: { readOnlyVms: [vmx] } })
  await assert.rejects(visible.power(vmx, 'start'), /permissions/)
  await assert.rejects(visible.configure(vmx, { notes: 'no' }), /permissions/)
  const disabled = createOperations({ inventory, permissions: {} })
  for (const spec of Object.values(catalog).filter(s => s.scope)) await assert.rejects(disabled(spec.key, { vm: vmx }), /permissions/)
  state.running = true
  await assert.rejects(createOperations({ inventory, permissions })('listProcessesInGuest', { vm: vmx }), /guestCredentials/)
  assert.ok(!calls.some(c => c.args[0] === 'listProcessesInGuest'))
  assert.ok(!redactSecrets('-gp "two words" -gu username -vp password').includes('words'))
})

test('API exports forms, supports storage, enforces permissions and records outcomes without request bodies', async t => {
  const { inventory, vmx, history, dataDir } = await setup(t)
  const api = createVmApi({ inventory, permissions: {}, store: inventory.store, dataDir })
  const request = async (key, body = {}) => {
    let result
    await api({ method: 'POST', url: '/vm-control/' + key, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ id: vmx, ...body })) } },
      { writeHead() {}, end(raw) { result = JSON.parse(raw) } })
    return result
  }
  const list = await request('list')
  assert.equal(list.value.actions.length, Object.keys(catalog).length)
  assert.equal((await request('storage')).value.files, 1)
  assert.equal((await request('runScriptInGuest', { script: 'secret!' })).error.code, 'permission-denied')
  const log = await history.audit(inventory)
  assert.equal(log[0].result, 'failed')
  assert.equal(log[1].vmx, vmx)
  assert.ok(!JSON.stringify(log).includes('secret!'))
  const resources = { cpuPercent: 98, workingSetBytes: 128 }
  await history.sample([{ vmx, resources }])
  assert.deepEqual(history.alerts(resources), ['CPU'])
  assert.equal((await new History(dataDir).trend(vmx)).cpu.peak, 98)
})

test('tool and slash command channels accept spaced names and reject unprivileged writes before vmrun', async t => {
  const { root, dataDir } = await setup(t)
  const tools = {}
  let command
  apply({
    effect: fn => fn(), tools: { register: item => { tools[item.name] = item } },
    inject: ([name], fn) => {
      if (name === 'commands') fn({ commands: { register: def => { command = def } }, effect() {} })
    },
  }, { dataDir, searchRoots: [root], collectMetrics: false })
  assert.equal(parseCommand('Kali Linux status').ref, 'Kali Linux')
  assert.equal(parseCommand('"Kali Linux" snap clean start').rest, 'clean start')
  assert.equal(parseCommand('Kali Linux snap clean start').rest, 'clean start')
  assert.ok((await command.handler({ rawInput: 'help' })).text.includes('wait-ready'))
  for (const input of ['My VM backup', '"My VM" backup']) assert.equal((await command.handler({ rawInput: input })).kind, 'success')
  assert.equal((await command.handler({ rawInput: 'My VM restoreBackup confirm' })).kind, 'error')
  assert.deepEqual(JSON.parse(await tools.vm_config.execute({ vm: 'My VM', action: 'backup' })), { available: false })
  await assert.rejects(tools.vm_config.execute({ action: 'deletePortForwarding', confirm: true }), /permissions/)
  assert.ok(tools.vm_power.parameters.properties.action.enum.includes('wait-ready'))
  const events = JSON.parse(await tools.vm_config.execute({ action: 'audit' })).events
  assert.ok(events.some(row => row.channel === 'command' && row.result === 'failed'))
  assert.ok(events.some(row => row.channel === 'tool' && row.result === 'failed'))
  assert.ok((await readdir(dataDir)).includes('audit.json'))
})
