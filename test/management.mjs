import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, link, readFile, rm, readdir, writeFile } from 'node:fs/promises'
import { Inventory } from '../lib/inventory.js'
import { Store } from '../lib/store.js'
import { History } from '../lib/history.js'
import { createVmApi } from '../lib/vm-api.js'
import { createOperations } from '../lib/operations.js'
import { buildVmx, provision } from '../lib/provision.js'
import { Vmrun as SnapshotReader } from '../lib/vmrun.js'
import { readVmx, writeVmxText, infoFromEntries, parseVmx } from '../lib/vmx.js'
import { preflight } from '../lib/preflight.js'
import { vmLogs, redactLogLine } from '../lib/vm-logs.js'
import { guestBinding, toolsHealth } from '../lib/guest-access.js'
import { parseManifest, transferDirectory } from '../lib/guest-transfer.js'
import { formCatalog } from '../lib/catalog.js'

const sample = [
  '.encoding = "UTF-8"', 'config.version = "8"', 'virtualhw.version = "20"',
  'displayname = "Example"', 'guestos = "ubuntu-64"', 'memsize = "4096"',
  'numvcpus = "4"', 'cpuid.coresPerSocket = "2"', 'firmware = "efi"',
  'sata0.present = "TRUE"', 'sata0:0.fileName = "disk.vmdk"', 'ethernet0.present = "TRUE"', '',
].join('\n')
const permissions = { config: true, clone: true, power: true, snapshot: true, disk: true, guest: true,
  logs: true, devices: true, provision: true, ovf: true, transfer: true, guestExec: true }
test('incomplete snapshot output cannot drive a deletion preview', async () => {
  const vmrun = new SnapshotReader()
  vmrun.run = async () => ({ ok: true, stdout: 'Total snapshots: 3\nbase\n  child\n' })
  const result = await vmrun.snapshots('test.vmx')
  assert.equal(result.ok, false)
  assert.deepEqual(result.snapshots, [])
})

test('lowercase OVF properties keep the NIC model, network and media type', () => {
  const info = infoFromEntries({ 'ethernet0.virtualdev': 'vmxnet3', 'ethernet0.connectiontype': 'nat',
    'sata0:1.filename': 'cdrom', 'sata0:1.devicetype': 'cdrom-image', 'tools.synctime': 'TRUE' })
  assert.equal(info.nics[0].virtualDev, 'vmxnet3')
  assert.equal(info.nics[0].connectionType, 'nat')
  assert.equal(info.disks[0].kind, 'cdrom')
  assert.equal(info.toolsSyncTime, true)
})

const vmArgs = { name: 'Blank', guestOS: 'ubuntu-64', memoryMB: 4096, cpus: 4, nicMode: 'nat', capacityGB: 64 }
const tree = [
  { name: 'base', depth: 0 }, { name: 'first', depth: 1, current: true },
  { name: 'nested', depth: 2 }, { name: 'other', depth: 0 },
]

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'vm-management-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const data = path.join(root, 'data'), folder = path.join(root, 'example')
  const vmx = path.join(folder, 'example.vmx')
  await mkdir(folder)
  await writeFile(vmx, sample)
  await writeFile(path.join(folder, 'disk.vmdk'), 'RW 2097152 SPARSE "disk.vmdk"')
  const store = new Store({ dir: data, roots: [folder] })
  const history = new History(data)
  const calls = [], state = { running: false, snapshots: structuredClone(tree) }
  const vmrun = {
    probe: async () => ({ found: true, commands: [], executable: path.join(root, 'vmrun') }),
    supports: async () => true, invalidateList() {},
    list: async () => ({ ok: true, vms: state.running ? [vmx] : [] }),
    power: async action => { calls.push(action); state.running = action !== 'stop'; return { ok: true } },
    snapshots: async () => ({ ok: true, snapshots: structuredClone(state.snapshots) }),
    createSnapshot: async (_, name) => { calls.push(['create', name]); state.snapshots.push({ name, depth: 0 }); return { ok: true } },
    revertSnapshot: async (_, name) => { calls.push(['revert', name]); return { ok: true } },
    deleteSnapshot: async (_, name, options) => { calls.push(['delete', name, options.children]); return { ok: true } },
    toolsState: async () => ({ ok: true, state: 'running' }),
    guestIp: async () => ({ ok: true, ip: '192.0.2.2' }),
    describeFailure: () => 'vmrun failed',
    run: async (argv, opts) => { calls.push([argv, opts.guest?.username]); return { ok: true, stdout: '' } },
  }
  const inventory = new Inventory({ vmrun, store, metrics: false, history, trashDir: path.join(data, 'trash') })
  const run = createOperations({ inventory, permissions })
  const request = async (action, args = {}, scopes = permissions) => {
    const handle = createVmApi({ inventory, store, dataDir: data, permissions: scopes })
    let result
    await handle({ method: 'POST', url: '/vm-control/' + action, async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ id: vmx, ...args }))
    } }, { writeHead() {}, end(text) { result = JSON.parse(text) } })
    return result
  }
  return { root, vmx, folder, data, state, calls, history, store, inventory, vmrun, request, run }
}

test('power separates executed, confirmed, unknown and rejected through the settings envelope and audit', async t => {
  const { request, vmrun, state, history, inventory } = await fixture(t)
  const start = (await request('power', { action: 'start' })).value
  assert.equal(start.status, 'confirmed')
  assert.equal(start.ok && start.confirmed && start.commandOk, true)
  assert.equal((await request('power', { action: 'start' })).value.status, 'failed')
  const pause = (await request('power', { action: 'pause' })).value
  assert.equal(pause.status, 'executed')
  assert.equal(pause.commandOk, true)
  assert.equal(pause.confirmed, false)
  assert.equal(pause.ok, false)
  vmrun.power = async () => ({ ok: false, timedOut: true })
  const unknown = (await request('power', { action: 'unpause' })).value
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.ok, false)
  assert.equal(unknown.entry.state, 'paused')
  assert.doesNotMatch(unknown.message, /结论来自|conclusion comes/)
  vmrun.power = async () => { state.running = false; return { ok: false, timedOut: true } }
  const stop = (await request('power', { action: 'stop' })).value
  assert.equal(stop.ok && stop.confirmed, true)
  assert.equal(stop.commandOk, false)
  assert.deepEqual((await history.audit(inventory)).map(row => row.result), ['ok', 'unconfirmed', 'unconfirmed', 'failed', 'ok'])
})

test('a transient running state or an unreliable final list cannot confirm power', async t => {
  for (const last of [{ ok: true, vms: [] }, { ok: false, vms: [] }]) {
    const { request, vmrun, vmx } = await fixture(t)
    let called = 0
    vmrun.list = async () => (++called === 1 ? { ok: true, vms: [] } : called === 2 ? { ok: true, vms: [vmx] } : last)
    const outcome = (await request('power', { action: 'start' })).value
    assert.equal(outcome.status, 'executed')
    assert.equal(outcome.reason, 'unconfirmed')
    assert.equal(outcome.ok, false)
    // vmrun list 失败时不再把文件启发式当成确定状态：对外为 unknown，并保留验证结果与推断值。
    assert.equal(outcome.entry.state, last.ok ? 'stopped' : 'unknown')
    assert.equal(outcome.entry.stateVerified, last.ok)
    assert.equal(outcome.entry.observed, 'stopped')
  }
})

test('snapshot preview revision locks the subtree and prevents stale or ambiguous deletes without notes', async t => {
  const { calls, state, request } = await fixture(t)
  const { revision } = (await request('snapshots')).value
  const args = { name: 'base', children: true, revision, confirm: true }
  assert.equal((await request('snapshotDelete', { ...args, confirm: false })).ok, false)
  state.snapshots.splice(2, 0, { name: 'new child', depth: 2 })
  assert.equal((await request('snapshotDelete', args)).ok, false)
  state.snapshots.push({ name: 'base', depth: 0 })
  assert.equal((await request('snapshotDelete', { ...args, revision: (await request('snapshots')).value.revision })).ok, false)
  assert.equal(calls.length, 0)
  state.snapshots = structuredClone(tree)
  assert.equal((await request('snapshotDelete', args)).ok, true)
  assert.deepEqual(calls, [['delete', 'base', true]])
})

test('a clean snapshot command without a matching readback remains unconfirmed', async t => {
  const { request, vmrun, inventory, history } = await fixture(t)
  vmrun.createSnapshot = async () => ({ ok: true })
  const reply = await request('snapshotCreate', { name: 'not-created' })
  assert.equal(reply.ok, false)
  assert.match(reply.error.message, /快照树|snapshot tree/i)
  assert.equal((await history.audit(inventory))[0].result, 'unconfirmed')
})

test('revert creates and verifies a unique protection snapshot first, and stops on missing protection', async t => {
  const { request, state, vmrun, calls } = await fixture(t)
  const result = await request('snapshotRevert', { name: 'base' })
  assert.equal(result.ok, true)
  assert.match(result.value.protection, /^DSH-before-revert-/)
  assert.deepEqual(calls, [['create', result.value.protection], ['revert', 'base']])
  calls.length = 0
  vmrun.createSnapshot = async () => ({ ok: true })
  assert.equal((await request('snapshotRevert', { name: 'base' })).ok, false)
  vmrun.createSnapshot = async () => ({ ok: false, timedOut: true })
  assert.equal((await request('snapshotRevert', { name: 'base' })).ok, false)
  state.snapshots.push({ name: 'base', depth: 0 })
  assert.equal((await request('snapshotRevert', { name: 'base', protect: false })).ok, false)
  assert.equal(calls.length, 0)
  state.snapshots.pop()
  assert.equal((await request('snapshotRevert', { name: 'base', protect: false })).ok, true)
  assert.deepEqual(calls, [['revert', 'base']])
})

test('topology, NIC and secure boot validate offline edits and preserve OVF Tool casing', async t => {
  const { vmx, request, run, inventory } = await fixture(t)
  const result = await request('saveConfig', { sockets: 2, coresPerSocket: 4, displayName: 'Changed' })
  assert.equal(result.value.entry.cpus, 8)
  assert.equal(result.value.entry.sockets, 2)
  assert.equal(result.value.entry.coresPerSocket, 4)
  assert.match(await readFile(vmx, 'utf8'), /displayname = "Changed"/)
  assert.equal((await readFile(vmx, 'utf8')).match(/displayname/ig).length, 1)
  await assert.rejects(inventory.configure(vmx, { cpus: 5, coresPerSocket: 2 }))
  await assert.rejects(inventory.configure(vmx, { cpus: 4, coresPerSocket: 4, sockets: 2 }))
  await run('adapter', { vm: vmx, nicModel: 'vmxnet3', confirm: true })
  await run('hardware', { vm: vmx, secureBoot: true, confirm: true })
  const detail = await inventory.detail(vmx)
  assert.equal(detail.nics[0].virtualDev, 'vmxnet3')
  assert.equal(detail.secureBoot, true)
  assert.equal(detail.vtpm, false)
  await assert.rejects(run('hardware', { vm: vmx, firmware: 'bios', confirm: true }), /EFI/)
  await assert.rejects(run('adapter', { vm: vmx, nicModel: 'invalid', confirm: true }))
  assert.equal(infoFromEntries({ 'vTPM.present': 'TRUE' }).vtpm, true)
  assert.equal(infoFromEntries({ 'encryption.keySafe': 'hidden' }).vtpm, null)
  assert.throws(() => writeVmxText('guestos = "a"\nguestOS = "b"', { guestOS: 'c' }), /Duplicate/)
})

test('creation validates ISO, topology, networking and Windows 11 minimums before disk creation', async t => {
  const { root, inventory, store } = await fixture(t)
  const isoPath = path.join(root, 'Windows test.iso')
  await writeFile(isoPath, 'iso')
  const args = { ...vmArgs, guestOS: 'windows11-64', nicMode: 'custom', nicName: 'VMnet3', isoPath, destination: path.join(root, 'VM') }
  const vm = infoFromEntries(parseVmx(await buildVmx(args)).entries)
  assert.equal(vm.firmware, 'efi')
  assert.equal(vm.secureBoot, true)
  assert.equal(vm.vtpm, false)
  assert.equal(vm.nics[0].networkName, 'VMnet3')
  assert.equal(vm.disks.find(d => d.kind === 'cdrom').fileName, isoPath)
  for (const invalid of [{ cpus: 1 }, { memoryMB: 2048 }, { memoryMB: 4097 }, { capacityGB: 63 }, { capacityGB: 8193 },
    { guestOS: 'fake' }, { nicName: 'bad' }, { isoPath: 'bad' }, { coresPerSocket: 3 }, { name: '../bad' }]) {
    await assert.rejects(buildVmx({ ...args, ...invalid }))
  }
  const tools = { diskMaintenance: 'official-disk-tool' }
  const result = await provision(inventory, 'createVm', args, {}, tools, null, async (exe, argv) => {
    assert.equal(exe, tools.diskMaintenance)
    assert.deepEqual(argv.slice(0, -1), ['-c', '-s', '64GB', '-a', 'lsilogic', '-t', '0'])
    await writeFile(argv.at(-1), 'disk')
    return { code: 0 }
  })
  assert.ok(result.installationRequired && result.registered)
  assert.match(result.warning, /TPM 2\.0/)
  assert.equal((await store.get(result.vmx)).name, args.name)
  await assert.rejects(provision(inventory, 'createVm', args, {}, tools), /destination/)
})

test('OVF conversion only registers verified local output and never overwrites partial or existing output', async t => {
  const { root, vmx, inventory, store, state, request } = await fixture(t)
  const tools = { ovftool: 'official-ovf' }
  const packagePath = path.join(root, 'fixture.ova')
  await writeFile(packagePath, 'package')
  const opts = { name: 'Restored', packagePath, destination: path.join(root, 'newdir') }
  assert.equal((await request('importOvf', { ...opts, confirm: true }, {})).error.code, 'permission-denied')
  assert.equal((await request('importOvf', opts)).ok, false)
  await assert.rejects(provision(inventory, 'importOvf', { ...opts, packagePath: 'https://invalid/' }, {}, tools))
  const partial = await provision(inventory, 'importOvf', opts, {}, tools, null, async (_, argv, options) => {
    assert.equal(options.nonInteractive, true)
    assert.deepEqual(argv, ['--diskMode=monolithicSparse', '--name=Restored', packagePath, path.join(opts.destination, 'Restored.vmx')])
    await writeFile(argv.at(-1), sample)
    return { code: null, timedOut: true }
  })
  assert.equal(partial.reason, 'unconfirmed')
  assert.equal((await store.listVms()).length, 0)
  assert.equal(await readFile(partial.file, 'utf8'), sample)
  await assert.rejects(provision(inventory, 'importOvf', opts, {}, tools))
  const dest = path.join(root, 'valid')
  const result = await provision(inventory, 'importOvf', { ...opts, destination: dest }, {}, tools, null, async (_, argv) => {
    await writeFile(argv.at(-1), sample)
    await writeFile(path.join(dest, 'disk.vmdk'), 'disk')
    return { code: 0 }
  })
  assert.equal(result.registered, true)
  const exportArgs = { name: 'archive', packageFormat: 'ovf', destination: path.join(root, 'out') }
  state.running = true
  await assert.rejects(provision(inventory, 'exportOvf', exportArgs, {}, tools, { vmx }), /powered off/)
  state.running = false
  const output = await provision(inventory, 'exportOvf', exportArgs, {}, tools, { vmx }, async (_, argv) => {
    assert.deepEqual(argv.slice(0, 3), ['--noImageFiles', '--shaAlgorithm=SHA256', vmx])
    await writeFile(argv.at(-1), 'package')
    return { code: 0 }
  })
  assert.equal(output.file, path.join(exportArgs.destination, 'archive.ovf'))
})

test('preflight counts selected VMs once, compares free RAM and disk, and estimates growth via VMDK descriptor', async t => {
  const { inventory, root, vmx, request } = await fixture(t)
  const probes = { freemem: () => 1, statfs: async () => ({ bsize: 1024, bavail: 1024 }) }
  const start = await preflight(inventory, permissions, { task: 'start', ids: [vmx, vmx] }, null, probes)
  assert.equal(start.memory.requiredBytes, 4 * 2 ** 30)
  assert.equal(start.disks[0].status, 'low')
  assert.equal(start.status, 'low')
  const expand = await preflight(inventory, permissions, { task: 'expand', id: vmx, device: 'sata0:0', capacityGB: 4 }, null, probes)
  assert.equal(expand.disks[0].requiredBytes, 3 * 2 ** 30)
  const clone = await preflight(inventory, permissions, { task: 'clone', id: vmx, destination: path.join(root, 'copy') }, null, probes)
  assert.equal(clone.disks[0].requiredBytes, 2 ** 30)
  assert.equal((await request('preflight', { task: 'start', ids: [vmx] }, {})).ok, false)
  assert.equal((await request('preflight', { task: 'start', ids: ['unknown'] })).ok, false)
  const missing = await preflight(inventory, permissions, { task: 'start', ids: [vmx] }, null,
    { freemem: () => 10 ** 12, statfs: async () => { throw new Error('offline') } })
  assert.equal(missing.status, 'unknown')
  assert.equal((await readdir(root)).includes('copy'), false)
})

test('guest profile binds references only, supports explicit disable and loader fallback', async t => {
  const { data, folder, inventory, vmx, state, request, run, calls } = await fixture(t)
  state.running = true
  const config = { guestCredentials: { [vmx]: { username: 'loader', credentialRef: 'loader-login' } } }
  const profile = { mode: 'bound', username: 'demo', credentialRef: 'guest-login' }
  const login = createOperations({ inventory, permissions, config, credentials: () => ({
    resolve: async name => ({ value: 'resolved-secret-' + name }),
  }) })
  const save = guestProfile => request('saveConfig', { guestProfile })
  assert.equal((await save({ ...profile, password: 'do-not-store' })).ok, false)
  assert.equal((await request('saveConfig', { guestProfile: profile }, {})).ok, false)
  assert.equal((await save(profile)).value.ok, true)
  assert.deepEqual((await new Store({ dir: data, roots: [folder] }).get(vmx)).guestProfile, profile)
  assert.deepEqual((await request('list')).value.vms[0].guestProfile, profile)
  assert.equal((await request('list', {}, {})).value.vms[0].guestProfile, undefined)
  assert.equal((await request('detail')).value.entry.guestProfile, undefined)
  await login('listProcessesInGuest', { vm: vmx, guestProfile: { mode: 'disabled' } })
  assert.equal(calls.at(-1)[1], 'demo')
  assert.equal((await run('toolsHealth', { vm: vmx })).credentials, 'bound')
  await save({ mode: 'disabled' })
  await assert.rejects(login('listProcessesInGuest', { vm: vmx }), /guestCredentials/)
  await save({ mode: 'inherit' })
  await login('listProcessesInGuest', { vm: vmx })
  assert.equal(calls.at(-1)[1], 'loader')
  assert.equal(guestBinding(config, { vmx }).credentialRef, 'loader-login')
  for (const file of ['vms.json', 'audit.json']) assert.doesNotMatch(await readFile(path.join(data, file), 'utf8'), /resolved-secret|do-not-store/)
})

test('Tools health distinguishes offline, not installed, stopped, installed and running without a login', async t => {
  const { inventory, state, vmx, vmrun, calls } = await fixture(t)
  const health = async () => (await toolsHealth(inventory, { vmx }, {})).health
  assert.equal(await health(), 'offline')
  state.running = true
  assert.equal(await health(), 'healthy')
  vmrun.guestIp = async () => ({ ok: true, ip: 'invalid' })
  for (const [tools, expected] of [['notInstalled', 'notInstalled'], ['notRunning', 'notRunning'], ['installed', 'unverified'], ['running', 'noIp']]) {
    vmrun.toolsState = async () => ({ ok: true, state: tools })
    assert.equal(await health(), expected)
  }
  assert.equal(calls.length, 0)
})

const encodeManifest = rows => Buffer.from([...rows.flat(), 'DONE'].join('\0'))
test('directory manifests refuse traversal, broken hierarchy, aliases, links and incomplete replies', () => {
  assert.deepEqual(parseManifest(Buffer.from('DONE')), [])
  for (const relative of ['../escape', '.', '..', 'C:/abs', 'file:stream', '/tmp', 'a\\b', 'NUL.txt', 'missing/file', 'trail.']) {
    assert.throws(() => parseManifest(encodeManifest([['f', relative, 1]])))
  }
  for (const rows of [[['f', 'a', 'abc']], [['f', 'a', 1], ['d', 'A', 0]], [['l', 'symlink', 0]], [['f', 'large', 2 ** 34]]]) {
    assert.throws(() => parseManifest(encodeManifest(rows)))
  }
  assert.throws(() => parseManifest(Buffer.from('f\0file\0')))
})

test('directory transfer preserves empty folders and handles cancellation without losing completed files', async t => {
  const { vmx, root, state, inventory, vmrun } = await fixture(t)
  const entry = { vmx, guestFamily: 'linux' }
  const opts = { timeoutMs: 30000 }
  const guestPath = "/tmp/Demo's notes"
  const files = new Map(), calls = []
  let reply = Buffer.from('DONE'), cancel = false
  vmrun.run = async argv => {
    const [command, , source, target] = argv
    calls.push(argv)
    if (command === 'runScriptInGuest') {
      assert.equal(source, '/bin/sh')
      assert.ok(!target.includes(guestPath))
    }
    if (command === 'CopyFileFromGuestToHost') {
      if (!source.endsWith('/manifest') && cancel) return { ok: false, timedOut: true }
      await writeFile(target, source.endsWith('/manifest') ? reply : files.get(source))
    }
    if (command === 'CopyFileFromHostToGuest') files.set(target, await readFile(source))
    return { ok: true }
  }
  const src = path.join(root, 'upload')
  await mkdir(src)
  await mkdir(path.join(src, 'empty'))
  await mkdir(path.join(src, 'sub'))
  await writeFile(path.join(src, 'sub', '文档.txt'), 'content')
  const upload = await transferDirectory(vmrun, entry, { hostPath: src, guestPath }, opts, true)
  assert.equal(upload.ok && upload.cleaned, true)
  assert.equal(upload.directories, 2)
  assert.equal(upload.files, 1)
  assert.equal(files.get(guestPath + '/sub/文档.txt').toString(), 'content')
  reply = encodeManifest([['d', 'empty', 0], ['d', 'sub', 0], ['f', 'sub/文档.txt', 7]])
  const dest = path.join(root, 'download')
  const download = await transferDirectory(vmrun, entry, { hostPath: dest, guestPath }, opts, false)
  assert.equal(download.ok && download.cleaned, true)
  assert.equal(await readFile(path.join(dest, 'sub', '文档.txt'), 'utf8'), 'content')
  assert.deepEqual(await readdir(path.join(dest, 'empty')), [])
  cancel = true
  const interrupted = await transferDirectory(vmrun, entry, { hostPath: path.join(root, 'cancelled'), guestPath }, opts, false)
  assert.equal(interrupted.ok, false)
  assert.equal(interrupted.reason, 'unconfirmed')
  assert.equal(interrupted.cleaned, true)
  assert.equal(calls.at(-1)[0], 'deleteDirectoryInGuest')
  assert.match(calls.at(-1)[2], /^\/tmp\/dsh-transfer-/)
  reply = encodeManifest([['f', '../escape', 1]])
  const unsafe = await transferDirectory(vmrun, entry, { hostPath: path.join(root, 'unsafe'), guestPath }, opts, false)
  assert.equal(unsafe.reason, 'partial')
  assert.ok(!(await readdir(root)).includes('unsafe'))
  state.running = true
  const input = { vm: vmx, confirm: true, guestPath, hostPath: dest }
  const options = { inventory, permissions, config: { exchangeRoot: root, guestCredentials: { [vmx]: { username: 'guest', credentialRef: 'login' } } },
    credentials: () => ({ resolve: async () => ({ value: 'never-logged' }) }) }
  await assert.rejects(createOperations(options)('downloadDirectory', input), /new path/)
  await assert.rejects(createOperations(options)('uploadDirectory', { ...input, hostPath: path.dirname(root) }), /exchangeRoot/)
  await assert.rejects(createOperations({ ...options, permissions: { transfer: true } })('uploadDirectory', input), /guestExec/)
})

test('VMware logs select bounded local files, redact identifiers and link a failure to its VM', async t => {
  const { request, folder, inventory, vmx, history } = await fixture(t)
  const secret = 'invisible-fixture'
  assert.equal((await request('vmLogs', {}, {})).error.code, 'permission-denied')
  assert.deepEqual((await request('vmLogs')).value.files, [])
  await request('power', { action: 'stop' })
  const failed = (await history.audit(inventory)).find(row => row.action === 'power.stop')
  const rows = [
    failed.at + ' Er(02) vmx - Device sata0:0 failed to open "C:\\Users\\Alice Example\\Private VM\\Disk.vmdk"',
    '2020-01-01T12:00:00.000Z In(05) vmx - Another message',
    'Password = "' + secret + ' and spaces"', 'vmrun -gp "' + secret + ' and spaces"',
    'network 192.168.10.5 00:50:56:01:22:33 2001:db8::1 Alice@example.net',
    '-----BEGIN PRIVATE KEY-----', secret, '-----END PRIVATE KEY-----', 'VM Example',
  ]
  await writeFile(path.join(folder, 'vmware.log'), rows.join('\n'))
  await writeFile(path.join(folder, 'vmware-0.log'), 'x'.repeat(530000) + '\nOK')
  await writeFile(path.join(folder, 'other.log'), secret)
  const result = (await request('vmLogs')).value
  assert.deepEqual(result.files, ['vmware.log', 'vmware-0.log'])
  assert.equal(result.failure.action, 'power.stop')
  assert.equal(result.lines[0].near && result.lines[0].problem, true)
  assert.equal(result.lines[1].near, false)
  assert.match(result.lines[0].text, /Device sata0:0 failed/)
  assert.doesNotMatch(JSON.stringify(result), /invisible-fixture|Alice|Private VM|Example|192\.168|00:50|2001:db8|Disk\.vmdk|[\\/]Users/)
  const rotated = await vmLogs(inventory, { vmx }, 'vmware-0.log')
  assert.equal(rotated.truncated, true)
  assert.equal(rotated.lines[0].text, 'OK')
  await assert.rejects(vmLogs(inventory, { vmx }, '../other.log'))
  await writeFile(path.join(folder, 'other.vmx'), sample)
  await assert.rejects(vmLogs(inventory, { vmx }), /multiple VMs/)
  assert.doesNotMatch(redactLogLine('guestinfo.userdata = ' + secret), /invisible/)
})

test('VMware log reader refuses hard links', async t => {
  const { folder, inventory, vmx } = await fixture(t)
  const other = path.join(folder, 'other.log')
  await writeFile(other, 'unrelated')
  try { await link(other, path.join(folder, 'vmware-2.log')) } catch (error) {
    if (['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) return t.skip('Hard links not supported in the test directory')
    throw error
  }
  await assert.rejects(vmLogs(inventory, { vmx }, 'vmware-2.log'), /regular log/)
})

test('all added management actions use declared catalog fields and independently gated writes', () => {
  const actions = new Map(formCatalog().map(a => [a.key, a]))
  for (const key of ['createVm', 'importOvf', 'exportOvf', 'uploadDirectory', 'downloadDirectory']) {
    const spec = actions.get(key)
    assert.ok(spec.scope && spec.confirm)
    assert.ok(spec.inputs.every(f => f.label && f.type))
    assert.ok(!spec.inputs.some(f => /password|credential|executable|toolPath/i.test(f.key)))
  }
})
