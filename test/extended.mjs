import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:net'
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { Inventory } from '../lib/inventory.js'
import { renderDetail, renderList, renderPowerOutcome } from '../lib/format.js'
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
import { LOCAL_TRASH, backupInfo } from '../lib/recovery.js'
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
  const stopped = await inv.waitReady(vmx, args)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.waitingFor, 'running')
  assert.equal(stopped.hint, undefined)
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
    const create = calls.find(argv => argv[0] === 'createDirectoryInGuest')
    const guestDir = create[2]
    const guestFile = guestDir + (guestFamily === 'windows' ? '\\result.txt' : '/result.txt')
    assert.equal(calls[0][0], 'createDirectoryInGuest')
    assert.ok(calls.some(argv => argv[0] === 'CopyFileFromGuestToHost' && argv[2] === guestFile))
    assert.deepEqual(calls.at(-2), ['deleteFileInGuest', 'test', guestFile])
    assert.deepEqual(calls.at(-1), ['deleteDirectoryInGuest', 'test', guestDir])
    await assert.rejects(readFile(calls.find(argv => argv[0] === 'CopyFileFromGuestToHost')[3]))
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
  vmrun.probe = async () => ({ found: true, version: 'test', commands: WORKSTATION_COMMANDS.filter(k => k !== state.unsupported) })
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

test('a confirmed headless start survives an explicit old Tools error without waiting for a timeout', async t => {
  const { inventory, vmx, state, calls, run } = await setup(t)
  const category = classifyFailure('The version of VMware Tools installed in this virtual machine is too old.')
  assert.equal(category, 'tools-outdated')
  assert.equal(classifyFailure('VMware Tools 版本过旧'), category)
  assert.equal(classifyFailure('VMware Tools is not running'), 'tools')
  state.tools = 'installed'
  const failure = async () => ({ ok: false, error: { category } })
  inventory.vmrun.guestIp = failure
  const result = await inventory.power(vmx, 'start', { gui: false, ready: { stage: 'tools', timeoutMs: 2000 } })
  assert.equal(result.confirmed, true)
  assert.equal(result.to, 'running')
  assert.equal(result.ok, false)
  assert.equal(result.ready.reason, 'tools-outdated')
  assert.equal(result.ready.reached, 'running')
  assert.equal(result.ready.waitingFor, 'tools')
  assert.match(renderPowerOutcome(result), /ssh_probe/)
  assert.equal(calls.filter(c => c.args[0] === 'checkToolsState').length, 1)
  assert.equal(calls.filter(c => c.args[0] === 'start').length, 1)
  assert.equal((await run('toolsHealth')).health, 'outdated')
  assert.equal((await inventory.guestInfo(vmx)).reason, 'tools-outdated')
  await assert.rejects(run('listProcessesInGuest'), /版本过旧|too old/)
  assert.ok(!calls.some(c => c.args[0] === 'listProcessesInGuest'))
  state.tools = 'running'
  const ip = await run('wait-ready', { stage: 'ip' })
  assert.equal(ip.reason, 'tools-outdated')
  assert.equal(ip.waitingFor, 'ip')
  inventory.vmrun.toolsState = failure
  assert.equal((await run('wait-ready', { stage: 'tools' })).reason, 'tools-outdated')
  assert.equal((await run('toolsHealth')).health, 'outdated')
  assert.equal((await run('wait-ready', { stage: 'running' })).ok, true)
})

test('auto keeps polling a static endpoint after an explicit version error from Tools', async t => {
  const { opts, vmx, state } = await setup(t)
  state.running = true
  const inventory = new Inventory({ ...opts, policy: { staticIps: { [vmx]: '127.0.0.1' } } })
  const server = createServer(socket => socket.end())
  const listen = port => new Promise(resolve => server.listen(port, '127.0.0.1', resolve))
  await listen(0)
  t.after(() => server.close())
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  let attempts = 0
  inventory.vmrun.toolsState = async () => {
    attempts++
    await listen(port)
    return { ok: false, error: { category: 'tools-outdated' } }
  }
  const ready = await inventory.waitReady(vmx, { stage: 'guest', port, intervalMs: 10, timeoutMs: 1500 })
  assert.equal(attempts, 1)
  assert.equal(ready.ok, true)
  assert.equal(ready.readyVia, 'tcp')
  assert.equal(ready.toolsError, undefined)
})

test('guest list and detail keep power and VMX facts when Tools supplies no valid IP', async t => {
  const { inventory, vmx, state, calls } = await setup(t)
  state.running = true
  const list = async includeGuest => renderList(await inventory.list({ includeGuest, includeMetrics: false }))
  assert.doesNotMatch(await list(false), /VMware Tools/)
  assert.ok(calls.every(c => c.args[0] === 'list'))
  assert.match(await list(true), /VMware Tools: running · ip 127\.0\.0\.1/)
  state.ip = 'bogus address'
  const entry = await inventory.detail(vmx, { includeGuest: true })
  assert.equal(entry.guest.available, false)
  assert.equal(entry.guest.ip, '')
  assert.equal(entry.state, 'running')
  for (const output of [await list(true), renderDetail(entry)]) {
    assert.match(output, /My VM/)
    assert.match(output, /toolsHealth/)
    assert.doesNotMatch(output, /bogus address/)
  }
})

test('toolsHealth reports effective grants without guest login and denied actions never invoke vmrun', async t => {
  const { inventory, vmx, state, calls, config } = await setup(t)
  state.running = true
  const grants = { guest: false, capture: false, guestExec: false }
  const dispatch = createOperations({ inventory, permissions: grants, config, credentials: () => assert.fail('no login') })
  const report = await dispatch('toolsHealth', { vm: vmx })
  assert.deepEqual(report.permissions, grants)
  assert.equal(report.authenticated, false)
  assert.equal(report.health, 'healthy')
  calls.length = 0
  for (const [action, scope] of [['listProcessesInGuest', 'guest'], ['guestMetrics', 'guestExec'], ['captureScreen', 'capture']]) {
    await assert.rejects(dispatch(action, { vm: vmx, confirm: true }), error =>
      error.message.includes('permissions.' + scope + ' = false') && /Loader/.test(error.message))
  }
  assert.equal(calls.length, 0)
  grants.guest = true
  assert.equal((await dispatch('toolsHealth', { vm: vmx })).permissions.guest, true)
  inventory.writable = () => false
  const restricted = await dispatch('toolsHealth', { vm: vmx })
  assert.equal(restricted.readOnly, true)
  assert.equal(restricted.permissions.guest, false)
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

test('readiness address modes distinguish static TCP, Tools and the guest stage', async t => {
  const { opts, vmx, state, calls } = await setup(t)
  const staticServer = createServer(socket => socket.end())
  const toolsServer = createServer(socket => socket.end())
  await new Promise(resolve => toolsServer.listen(0, '127.0.0.2', resolve))
  await new Promise((resolve, reject) => {
    staticServer.once('error', reject)
    staticServer.listen(toolsServer.address().port, '127.0.0.1', resolve)
  })
  t.after(() => staticServer.close())
  t.after(() => toolsServer.close())
  const port = staticServer.address().port
  const inventory = new Inventory({ ...opts, policy: { staticIps: { [vmx]: '127.0.0.1' } } })
  const wait = async (extra, value = {}) => {
    Object.assign(state, { running: true, tools: 'running', ip: '127.0.0.2', unsupported: '' }, value)
    calls.length = 0
    return inventory.waitReady(vmx, { intervalMs: 10, timeoutMs: 220, port, ...extra })
  }
  const auto = await wait({ stage: 'ip', ipMode: 'auto' })
  assert.equal(auto.ok, true)
  assert.equal(auto.ipSource, 'static')
  assert.equal(auto.readyVia, 'tcp')
  assert.ok(calls.length > 0 && calls.every(call => call.args[0] === 'list'))

  const toolsOnly = await wait({ stage: 'ip', ipMode: 'tools' })
  assert.equal(toolsOnly.ok, true)
  assert.equal(toolsOnly.ipSource, 'tools')
  assert.equal(toolsOnly.ip, '127.0.0.2')
  assert.equal(toolsOnly.readyVia, 'tools')
  assert.ok(calls.some(call => call.args[0] === 'checkToolsState'))
  assert.ok(calls.some(call => call.args[0] === 'getGuestIPAddress'))

  const installed = await wait({ stage: 'tools', ipMode: 'tools' }, { tools: 'installed', ip: '127.0.0.2' })
  assert.equal(installed.ok, true)
  assert.equal(installed.readyVia, 'tools')
  const installedWithoutIp = await wait({ stage: 'tools', ipMode: 'tools' }, { tools: 'installed', ip: 'invalid' })
  assert.equal(installedWithoutIp.ok, false)
  assert.equal(installedWithoutIp.reached, 'running')
  assert.equal(installedWithoutIp.tools, 'installed')
  assert.equal(installedWithoutIp.waitingFor, 'tools')
  assert.equal(installedWithoutIp.reason, 'timeout')
  assert.match(installedWithoutIp.hint, /ssh_probe/)
  const guest = await wait({ stage: 'guest' }, { tools: 'notRunning', ip: '' })
  assert.equal(guest.readyVia, 'tcp')
  assert.equal(guest.ok, true)

  await new Promise(resolve => staticServer.close(resolve))
  const fallback = await wait({ stage: 'ip', ipMode: 'auto' })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.ipSource, 'tools')
  assert.equal(fallback.ip, '127.0.0.2')
  assert.ok(calls.some(call => call.args[0] === 'checkToolsState'))

  const staticDown = await wait({ stage: 'ip', ipMode: 'static' })
  assert.equal(staticDown.ok, false)
  assert.equal(staticDown.reason, 'timeout')
  assert.equal(staticDown.ipSource, 'static')
  assert.equal(staticDown.ip, '127.0.0.1')
  assert.ok(calls.every(call => call.args[0] === 'list'), 'static mode must not fall back to Tools')

  const portDown = await wait({ stage: 'port', ipMode: 'auto', ip: '127.0.0.2' })
  assert.equal(portDown.ok, false)
  assert.equal(portDown.waitingFor, 'port')
  assert.equal(portDown.hint, undefined)
  assert.ok(calls.every(call => call.args[0] === 'list'), 'port discovery must not fall back to Tools')
  const toolsPort = await wait({ stage: 'port', ipMode: 'tools' })
  assert.equal(toolsPort.ok, true)
  assert.equal(toolsPort.ipSource, 'tools')
  assert.equal(toolsPort.reached, 'port')
  assert.equal(toolsPort.readyVia, 'tcp')

  const guestViaTools = await wait({ stage: 'guest', ipMode: 'tools' }, { ip: 'invalid' })
  assert.equal(guestViaTools.ok, true)
  assert.equal(guestViaTools.reached, 'guest')
  const previousState = inventory.vmrun.toolsState
  let checks = 0
  inventory.vmrun.toolsState = async () => {
    checks++
    return { ok: false, error: { category: 'tools-outdated' } }
  }
  const staticTimeout = await wait({ stage: 'guest', ipMode: 'auto' })
  assert.equal(staticTimeout.reason, 'timeout')
  assert.equal(staticTimeout.toolsError, 'tools-outdated')
  assert.equal(staticTimeout.waitingFor, 'port')
  assert.equal(checks, 1)
  inventory.vmrun.toolsState = previousState
  assert.equal(guestViaTools.readyVia, 'tools')
  await assert.rejects(inventory.waitReady(vmx, { stage: 'ip', ipMode: 'bogus' }), /Invalid ipMode/)
  const unbound = new Inventory(opts)
  await assert.rejects(unbound.waitReady(vmx, { stage: 'guest', ipMode: 'static' }), /Configure staticIps/)
  state.running = false
  await assert.rejects(unbound.power(vmx, 'start', { ready: { stage: 'ip', ipMode: 'static' } }), /Configure staticIps/)
  assert.equal(calls.some(call => call.args[0] === 'start'), false)
})

test('cancellation during a static address probe preserves the probed target', async t => {
  const { opts, vmx, state } = await setup(t)
  state.running = true
  const inventory = new Inventory({ ...opts, policy: { staticIps: { [vmx]: '127.0.0.1' } } })
  const stop = new AbortController()
  const read = inventory.store.get.bind(inventory.store)
  inventory.store.get = async (...args) => {
    const record = await read(...args)
    stop.abort()
    return record
  }
  // 中止在进入 TCP 探测前一刻生效，固定住“超时/取消落在探测期间”的竞争窗口；无需真实监听端口。
  const result = await inventory.waitReady(vmx, { stage: 'ip', ipMode: 'static', port: 9, timeoutMs: 1000, intervalMs: 10, signal: stop.signal })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'cancelled')
  assert.equal(result.reached, 'running')
  assert.equal(result.ip, '127.0.0.1')
  assert.equal(result.ipSource, 'static')
  assert.equal(result.port, 9)
})

test('vmrest NAT forwarding uses fixed validated routes and separates not-sent from unconfirmed', async t => {
  const { inventory, config } = await setup(t)
  const sent = []
  let mode = 'ok'
  const server = httpServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    sent.push([req.method, req.url, text, req.headers.authorization, req.headers['content-type']])
    if (mode === 'drop') return req.socket.destroy()
    if (mode === '202' || mode === '500' || mode === '400') {
      res.writeHead(Number(mode))
      return res.end(mode === '400' ? 'bad request' : '')
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.vmware.vmw.rest-v1+json' })
      return res.end(JSON.stringify({ port_forwardings: [
        { port: 2222, protocol: 'tcp', guest: { ip: '192.168.150.10', port: 22 }, desc: 'ssh lab' },
        { port: 5353, protocol: 'udp', guest: { ip: '192.168.150.11', port: 53 } },
      ] }))
    }
    if (req.method === 'PUT') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.vmware.vmw.rest-v1+json' })
      return res.end(JSON.stringify({ guestIp: '192.168.150.20', guestPort: 2200, desc: 'web ssh' }))
    }
    res.writeHead(204)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { if (server.listening) server.close() })
  const port = server.address().port
  config.vmrest = { port, username: 'vmtest', credentialRef: 'rest' }
  const credentials = () => ({ resolve: async ref => ({ value: ref === 'rest' ? 'fixture' : undefined }) })
  const denied = createOperations({ inventory, config, permissions: { ...permissions, networkAdmin: false }, credentials })
  await assert.rejects(denied('portforwards', { network: 'vmnet8', natBackend: 'vmrest' }), /permission|networkAdmin/i)
  assert.equal(sent.length, 0)
  const execute = createOperations({ inventory, config, permissions, credentials })
  const list = await execute('portforwards', { network: 'VMnet8', natBackend: 'vmrest' })
  assert.deepEqual(list, { ok: true, network: 'vmnet8', natBackend: 'vmrest', forwards: [
    { protocol: 'tcp', hostPort: 2222, guestIp: '192.168.150.10', guestPort: 22, description: 'ssh lab', raw: 'tcp 2222 → 192.168.150.10:22 ssh lab' },
    { protocol: 'udp', hostPort: 5353, guestIp: '192.168.150.11', guestPort: 53, description: '', raw: 'udp 5353 → 192.168.150.11:53' },
  ] })
  const args = { network: 'VMnet8', natBackend: 'vmrest', protocol: 'tcp', hostPort: 2222, guestIp: '192.168.150.20', guestPort: 2200, description: 'web ssh', confirm: true }
  const saved = await execute('setPortForwarding', args)
  assert.equal(saved.ok, true)
  assert.equal(saved.guestIp, args.guestIp)
  assert.equal(saved.desc, 'web ssh')
  assert.equal((await execute('deletePortForwarding', args)).ok, true)
  const auth = 'Basic ' + Buffer.from('vmtest:fixture').toString('base64')
  assert.ok(sent.every(row => row[3] === auth && row[4] === 'application/vnd.vmware.vmw.rest-v1+json'))
  assert.deepEqual(sent[0].slice(0, 3), ['GET', '/api/vmnet/vmnet8/portforward', ''])
  assert.deepEqual(sent[1].slice(0, 3), ['PUT', '/api/vmnet/vmnet8/portforward/tcp/2222', '{"guestIp":"192.168.150.20","guestPort":2200,"desc":"web ssh"}'])
  assert.deepEqual(sent[2].slice(0, 3), ['DELETE', '/api/vmnet/vmnet8/portforward/tcp/2222', ''])

  const count = sent.length
  for (const [action, patch] of [
    ['setPortForwarding', { protocol: 'icmp' }], ['deletePortForwarding', { protocol: 'sctp' }],
    ['setPortForwarding', { hostPort: 0 }], ['setPortForwarding', { guestPort: 65536 }],
    ['setPortForwarding', { guestIp: 'host.example' }], ['setPortForwarding', { guestIp: '192.168.150.20\n' }],
    ['setPortForwarding', { description: 'line\r\nbreak' }], ['portforwards', { network: 'vmnet8/../../api' }],
    ['setPortForwarding', { guestPort: 0, protocol: 'icmp' }],
  ]) await assert.rejects(execute(action, { ...args, ...patch }))
  assert.equal(sent.length, count, 'invalid forwarding requests never reach vmrest')

  mode = '500'
  const serverError = await execute('setPortForwarding', args)
  assert.equal(serverError.ok, false)
  assert.equal(serverError.reason, 'unconfirmed')
  assert.equal(serverError.code, 'HTTP_500')
  assert.equal(serverError.sent, undefined)
  mode = '202'
  const accepted = await execute('setPortForwarding', args)
  assert.equal(accepted.ok, false)
  assert.equal(accepted.reason, 'unconfirmed')
  assert.equal(accepted.code, 'HTTP_202')
  mode = 'drop'
  const dropped = await execute('setPortForwarding', args)
  assert.equal(dropped.ok, false)
  assert.equal(dropped.reason, 'unconfirmed')
  assert.ok(dropped.code)
  mode = '400'
  await assert.rejects(execute('setPortForwarding', args), /HTTP 400$/)
  mode = 'ok'
  await new Promise(resolve => server.close(resolve))
  const offline = await execute('setPortForwarding', args)
  assert.equal(offline.ok, false)
  assert.equal(offline.reason, 'not-sent')
  assert.equal(offline.sent, false)
  assert.equal(offline.code, 'ECONNREFUSED')
  await assert.rejects(execute('portforwards', { network: 'vmnet8', natBackend: 'vmrest' }), /Cannot connect to local vmrest/)
})

test('missing-disk backup review archives only on explicit migration and keeps archives non-restorable', async t => {
  const { vmx, folder, inventory, config, run, state } = await setup(t)
  await writeFile(path.join(folder, 'base.vmdk'), 'base-fixture')
  const scratch = path.join(folder, 'scratch.vmdk')
  const backup = sample + '\nscsi0:1.present = "TRUE"\nscsi0:1.fileName = "scratch.vmdk"\n'
  await writeFile(vmx, backup)
  await writeFile(scratch, 'scratch-fixture')
  const standard = vmx + '.dsh-vm-control.bak'
  await writeFile(standard, backup)
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 2, keep: 1 }]
  const start = 100000
  const tick = createScheduler({ inventory, config, permissions: { schedule: true, retention: true } })
  await tick(start)
  const [first] = (await run('schedules')).schedules.backup.items
  assert.ok(first?.id)
  const filesBefore = (await run('inspectBackups'))
  assert.equal(filesBefore.ok, true)
  assert.deepEqual(filesBefore.backups.map(row => row.status), ['valid', 'valid'])
  const scheduledFile = filesBefore.backups[1].file
  assert.equal(path.basename(scheduledFile), first.id + '.bak')

  await rm(scratch)
  const readOnly = createOperations({ inventory, config, permissions: {} })
  const pending = await readOnly('inspectBackups', { vm: vmx })
  assert.equal(pending.ok, true)
  assert.equal(pending.archived, 0)
  assert.deepEqual(pending.archivePaths, [])
  assert.equal(pending.backups.length, 2)
  for (const row of pending.backups) {
    assert.equal(row.status, 'missing-disks')
    assert.deepEqual(row.missingDisks, ['scratch.vmdk'])
    assert.equal(row.invalidated, false)
    assert.equal(row.restorable, false)
    assert.equal(row.archive, undefined)
  }
  assert.ok(await readFile(scheduledFile))

  const noRestore = createOperations({ inventory, config, permissions: { ...permissions, restore: false } })
  await assert.rejects(noRestore('migrateBackups', { vm: vmx, confirm: true }), /permission|restore/i)
  await assert.rejects(run('migrateBackups', { confirm: false }), /confirm/i)
  state.running = true
  await assert.rejects(run('migrateBackups'), /powered off|verified by vmrun/i)
  state.running = false
  assert.ok(await readFile(standard), 'rejected migration must not rename the default backup')
  assert.ok(await readFile(scheduledFile), 'rejected migration must not rename the scheduled backup')

  const migrated = await run('migrateBackups')
  assert.equal(migrated.ok, true)
  assert.equal(migrated.archived, 2)
  assert.equal(migrated.archivePaths.length, 2)
  assert.equal(migrated.backups.length, 2)
  for (const row of migrated.backups) {
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, ['scratch.vmdk'])
    assert.deepEqual(await readFile(row.archive), Buffer.from(backup))
  }
  assert.match(path.basename(migrated.archivePaths[0]), /^box\.vmx\.dsh-vm-control\.bak\.\d{13}-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.invalid$/)
  assert.equal(migrated.archivePaths[1], scheduledFile + '.invalid')
  await assert.rejects(readFile(standard))
  await assert.rejects(readFile(scheduledFile))

  const revisited = await run('inspectBackups')
  assert.equal(revisited.ok, true)
  assert.equal(revisited.archived, 0)
  assert.deepEqual(revisited.archivePaths, [])
  assert.deepEqual(revisited.backups.map(row => [row.backupId, row.status, row.invalidated, row.restorable, row.archive]),
    migrated.backups.map(row => [row.backupId, row.status, row.invalidated, row.restorable, row.archive]))
  assert.equal((await run('migrateBackups')).archived, 0)
  await assert.rejects(run('restoreBackup'), /missing disk|invalidated/i)
  await assert.rejects(run('restoreBackup', { backupId: first.id }), /missing disk|invalidated/i)

  await writeFile(scratch, 'replacement-fixture')
  const recreated = await run('inspectBackups')
  for (const row of recreated.backups) {
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, [])
  }
  await assert.rejects(run('restoreBackup', { backupId: first.id }), /invalidated/)
  await assert.rejects(backupInfo(vmx, true, migrated.archivePaths[0]), /invalidated/)
  assert.equal(await readFile(scratch, 'utf8'), 'replacement-fixture')

  await tick(start + 120000)
  let items = (await run('schedules')).schedules.backup.items
  assert.equal(items.length, 2)
  assert.equal(items[1].id, first.id)
  assert.equal(items[1].invalidated, true)
  assert.equal(items[0].invalidated, undefined)
  assert.ok(await readFile(scheduledFile + '.invalid'))
  const second = items[0]
  const secondFile = path.join(path.dirname(scheduledFile), second.id + '.bak')
  assert.ok(await readFile(secondFile))
  await tick(start + 240000)
  items = (await run('schedules')).schedules.backup.items
  assert.equal(items.length, 2)
  assert.equal(items[1].id, first.id)
  assert.equal(items[1].invalidated, true)
  assert.notEqual(items[0].id, second.id)
  await assert.rejects(readFile(secondFile))
  assert.ok(await readFile(path.join(path.dirname(scheduledFile), items[0].id + '.bak')))
  assert.equal(await readFile(scheduledFile + '.invalid', 'utf8'), backup)
  const latest = await run('inspectBackups')
  assert.equal(latest.ok, true)
  const oldScheduled = latest.backups.find(row => row.backupId === first.id)
  assert.equal(oldScheduled.status, 'invalidated')
  assert.equal(oldScheduled.restorable, false)
  assert.ok(latest.backups.some(row => row.status === 'valid' && row.restorable === true))
})

test('deleteDisk invalidates default and scheduled backups while newer scheduled copies keep their own retention slots', async t => {
  const { vmx, folder, inventory, config, run } = await setup(t)
  await writeFile(path.join(folder, 'base.vmdk'), 'base-fixture')
  const args = { device: 'scsi0:1', diskName: 'data.vmdk', diskAdapter: 'lsilogic', capacityGB: 1 }
  const create = () => changeDisk(inventory, vmx, 'createDisk', args, {}, 'fixture', async (_, argv) => {
    assert.deepEqual(argv.slice(0, -1), ['-c', '-s', '1GB', '-a', 'lsilogic', '-t', '0'])
    await writeFile(argv.at(-1), 'data-disk-fixture')
    return { code: 0 }
  })
  const created = await create()
  assert.equal(created.file, path.join(folder, 'data.vmdk'))
  assert.equal(await readFile(created.file, 'utf8'), 'data-disk-fixture')
  await writeFile(path.join(folder, 'box.vmsd'), 'snapshot0.displayName = "base"\nsnapshot0.disk0.fileName = "base.vmdk"')
  config.schedules = [{ vm: vmx, kind: 'backup', intervalMinutes: 2, keep: 1 }]
  const start = Date.now()
  const tick = createScheduler({ inventory, config, permissions: { schedule: true, retention: true } })
  await tick(start)
  const [first] = (await run('schedules')).schedules.backup.items
  assert.ok(first?.id)
  const standard = vmx + '.dsh-vm-control.bak'
  const before = await run('inspectBackups')
  const scheduled = before.backups.find(row => row.backupId === first.id)
  assert.ok(scheduled)
  assert.equal(scheduled.status, 'valid')
  assert.equal(scheduled.restorable, true)

  const removed = await run('deleteDisk', args)
  assert.equal(removed.ok, true)
  assert.equal(removed.deleted, true)
  assert.equal(removed.backupStatus, 'invalidated')
  assert.equal(removed.backups.length, 2)
  const [defaultArchive, scheduledArchive] = removed.backups
  assert.equal(defaultArchive.archive, removed.backupPath)
  assert.match(path.basename(defaultArchive.archive), /^box\.vmx\.dsh-vm-control\.bak\.\d{13}-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.invalid$/)
  assert.equal(scheduledArchive.archive, scheduled.file + '.invalid')
  for (const row of removed.backups) {
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, ['data.vmdk'])
    assert.match(await readFile(row.archive, 'utf8'), /data\.vmdk/)
  }
  await assert.rejects(readFile(created.file))
  await assert.rejects(readFile(standard))
  await assert.rejects(readFile(scheduled.file))
  assert.ok(await readFile(scheduledArchive.archive))

  const reviewed = await run('inspectBackups')
  assert.equal(reviewed.ok, true)
  assert.equal(reviewed.archived, 0)
  assert.equal(reviewed.backups.length, 2)
  for (const row of reviewed.backups) {
    assert.equal(row.status, 'invalidated')
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, ['data.vmdk'])
  }
  await assert.rejects(run('restoreBackup'), /missing disk|invalidated/i)
  await assert.rejects(run('restoreBackup', { backupId: first.id }), /missing disk|invalidated/i)

  // Recreating the same pathname does not silently re-enable the old copies.
  assert.equal((await create()).ok, true)
  assert.equal(await readFile(created.file, 'utf8'), 'data-disk-fixture')
  const again = await run('inspectBackups')
  for (const archive of [defaultArchive.archive, scheduledArchive.archive]) {
    const row = again.backups.find(item => item.archive === archive)
    assert.equal(row.status, 'invalidated')
    assert.equal(row.invalidated, true)
    assert.equal(row.restorable, false)
    assert.deepEqual(row.missingDisks, [])
  }
  assert.equal(again.backups.find(row => row.archive === undefined)?.status, 'valid')
  await assert.rejects(run('restoreBackup', { backupId: first.id }), /invalidated/)
  await assert.rejects(backupInfo(vmx, true, defaultArchive.archive), /invalidated/)

  const oldBytes = await readFile(scheduledArchive.archive, 'utf8')
  await tick(start + 120000)
  let items = (await run('schedules')).schedules.backup.items
  assert.equal(items.length, 2)
  assert.equal(items[0].invalidated, undefined)
  assert.equal(items[1].id, first.id)
  assert.equal(items[1].invalidated, true)
  const second = items[0]
  const secondFile = path.join(path.dirname(scheduled.file), second.id + '.bak')
  assert.ok(await readFile(secondFile))
  await tick(start + 240000)
  items = (await run('schedules')).schedules.backup.items
  assert.equal(items.length, 2)
  assert.equal(items[1].id, first.id)
  assert.equal(items[1].invalidated, true)
  assert.notEqual(items[0].id, second.id)
  await assert.rejects(readFile(secondFile))
  assert.ok(await readFile(path.join(path.dirname(scheduled.file), items[0].id + '.bak')))
  assert.equal(await readFile(scheduledArchive.archive, 'utf8'), oldBytes)
  const after = await run('inspectBackups')
  assert.equal(after.archived, 0)
  assert.equal(after.backups.find(row => row.archive === scheduledArchive.archive).invalidated, true)
  assert.ok(after.backups.some(row => row.status === 'valid' && row.restorable === true))
})
