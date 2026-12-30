// Local inventory and real HTTP handlers, controlled vmrun, keyscan and terminal.
// The optional cross-plugin cases require the other checkout, never its user data.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { vaultRoot } from './ssh-vault-source.mjs'
import { apply as applyVm } from '../index.js'
import { Store, vmxKey } from '../lib/store.js'
import { Inventory } from '../lib/inventory.js'
import { createSshTargetService, guestAddress, sshInstance, sshVmKey } from '../lib/ssh-target.js'
import { API_PREFIX, createVmApi } from '../lib/vm-api.js'

const uuid = '56 4d 41 a5 87 cd 41 4c-85 21 99 10 2b 76 10 a4'
const other = '56 4d 41 a5 87 cd 41 4c-85 21 99 10 2b 76 10 a5'
const vmFile = (name, id = uuid) => 'displayName = "' + name + '"\nguestOS = "ubuntu-64"\nuuid.bios = "' + id + '"\n'
const ip = '192.0.2.10', moved = '192.0.2.20'
const oldPin = 'ssh-ed25519 ' + Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'),
  Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 5)]).toString('base64')

async function post(handler, url, body) {
  let status, data
  const req = { method: 'POST', url, headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }
  await handler(req, { writeHead(code) { status = code }, end(raw) { data = String(raw) } })
  return { status, ...data?.startsWith('{') ? JSON.parse(data) : {} }
}

async function lab(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'vm-lifecycle-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  const root = path.join(dir, 'inventory'), dataDir = path.join(dir, 'vm-data')
  const vmx = path.join(root, 'lab.vmx'), second = path.join(root, 'copy.vmx')
  await mkdir(root)
  await writeFile(vmx, vmFile('same'))
  await writeFile(second, vmFile('same'))
  const store = new Store({ dir: dataDir, roots: [root] })
  const state = { running: [], listed: true, tools: 'running', ip, events: [], reject: undefined }
  const vmrun = {
    async probe() { return { found: true, executable: path.join(dir, 'fixture.exe'), commands: [] } },
    invalidateList() {},
    async list(opts) {
      state.events.push(['list', opts.refresh])
      return { ok: state.listed, vms: state.listed ? [...state.running] : [] }
    },
    async toolsState(target, opts) {
      state.events.push(['tools', target])
      if (state.onTools) await state.onTools(opts)
      if (state.tools === 'error') throw Error('unavailable')
      return { ok: !!state.tools, state: state.tools }
    },
    async guestIp(target) {
      state.events.push(['ip', target])
      return { ok: !!state.ip, ip: state.ip }
    },
    async power(action, target) {
      state.events.push([action, target])
      if (action === 'start') state.running = [target]
      if (action === 'stop') state.running = []
      return { ok: true, command: action, code: 0 }
    },
    describeFailure() { return 'simulated failure' },
  }
  const build = (policy = {}, permissions = { power: true, config: true }) => {
    const inventory = new Inventory({ store, vmrun, policy, metrics: false, trashDir: path.join(dir, 'trash') })
    const sshTargets = createSshTargetService(inventory, permissions)
    const handler = createVmApi({ store, inventory, permissions, sshTargets, dataDir, requestRejection: () => state.reject })
    const call = (action, body = {}) => post(handler, API_PREFIX + '/' + action, body)
    return { inventory, sshTargets, service: sshTargets.service, call }
  }
  return { dir, root, dataDir, vmx, second, store, state, key: sshVmKey(vmx), instance: sshInstance(uuid), build, ...build() }
}

test('opaque inventory key survives display name and DHCP changes, cloned path and replaced UUID are distinguishable', async t => {
  const { state, key, instance, call, service, vmx, second, store } = await lab(t)
  assert.equal(key, sshVmKey(vmx.toUpperCase()))
  assert.equal(instance, sshInstance(uuid.toUpperCase().replaceAll(' ', '')))
  assert.notEqual(key, sshVmKey(second))
  assert.equal(sshInstance(''), '')
  const rows = (await call('list')).value.vms
  assert.equal(rows.length, 2)
  assert.equal(rows[0].name, rows[1].name)
  assert.notEqual(rows[0].sshKey, rows[1].sshKey)
  assert.equal(rows.find(vm => vm.id === vmx).sshInstance, instance)
  assert.deepEqual(await service.describe(key), { key, instance, writable: true })
  await store.put({ vmx, name: 'renamed', credentialRef: 'not-shared', notes: 'private' })
  await writeFile(vmx, vmFile('changed'))
  state.running = [vmx]
  state.ip = moved
  const live = await service.describe(key, { live: true })
  assert.deepEqual(live, { key, instance, writable: true, state: 'running', address: moved, tools: 'running', source: 'tools' })
  await writeFile(vmx, vmFile('changed', other))
  assert.equal((await service.describe(key)).instance, sshInstance(other))
  await rm(vmx)
  assert.equal((await service.describe(key)).state, 'missing')
})

test('only inventory VMs allowed by policy are visible. Read-only and config permission stay authoritative', async t => {
  const { vmx, second, key, build } = await lab(t)
  const restricted = build({ allowVms: [second] }).service
  assert.deepEqual(await restricted.visible([key, sshVmKey(second)]), [sshVmKey(second)])
  assert.equal(await restricted.describe(key), undefined)
  for (const { service } of [build({ readOnly: true }), build({ readOnlyVms: [vmx] }), build({}, { config: false })]) {
    assert.equal((await service.describe(key)).writable, false)
    assert.equal(await service.describe('unknown'), undefined)
  }
})

test('no network target for stale VMX locks, paused VM, unavailable Tools or invalid guest address', async t => {
  const { vmx, key, service, store, state, inventory } = await lab(t)
  const live = () => service.describe(key, { live: true })
  await mkdir(vmx + '.lck')
  assert.equal((await live()).state, 'stopped')
  state.listed = false
  // vmrun 查询失败时状态未验证：推断仍保留在 observed，但不再显示为确定的 running，
  // 且不能据此放开任何需要运行状态的操作。
  const stale = await inventory.detail(vmx)
  assert.equal(stale.state, 'unknown')
  assert.equal(stale.stateVerified, false)
  assert.equal(stale.observed, 'running')
  assert.equal((await live()).state, 'unavailable')
  state.listed = true
  state.running = [vmx]
  await store.put({ vmx, name: 'lab' })
  await store.setPaused(vmx, true)
  assert.equal((await live()).state, 'paused')
  await store.setPaused(vmx, false)
  for (const tools of ['notRunning', 'notInstalled', 'unknown', 'error', '']) {
    state.tools = tools
    const result = await live()
    assert.equal(result.address, undefined)
    assert.ok(['notrunning', 'notinstalled', 'unavailable'].includes(result.tools))
  }
  assert.ok(!state.events.some(([type]) => type === 'ip'))
  state.tools = 'installed'
  state.ip = '192.0.2.1\n192.0.2.2'
  assert.equal((await live()).address, '')
  state.ip = ip
  assert.equal((await live()).address, ip)
})

test('address source must be one eligible literal, static IP takes precedence even without Tools', async t => {
  for (const bad of ['127.0.0.1', 'localhost', '0.0.0.0', '169.254.1.2', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '::ffff:127.0.0.1', '192.0.2.0/24', '192.0.2.1:22',
    '', '192.0.2.1,192.0.2.2', '192.0.2.1 ', null]) assert.equal(guestAddress(bad), '', String(bad))
  assert.equal(guestAddress(ip), ip)
  assert.equal(guestAddress('2001:0DB8::01'), '2001:db8::1')
  const { state, vmx, key, build } = await lab(t)
  const { service, call } = build({ staticIps: { [vmx]: moved } })
  state.running = [vmx]
  state.tools = 'error'
  const current = await service.describe(key, { live: true })
  assert.deepEqual([current.source, current.tools, current.address], ['static', 'unavailable', moved])
  assert.equal((await call('sshPlan', { id: vmx })).value.plan.host, moved)
  assert.ok(!state.events.some(([type]) => type === 'ip'))
  state.running = []
  assert.equal((await service.describe(key, { live: true })).address, undefined)
})

test('settings list is independent, Tools reads are bounded, cached and cancellable, no IP lookups during refresh', async t => {
  const { state, key, vmx, call, sshTargets, second } = await lab(t)
  state.running = [vmx]
  const visible = await call('list')
  assert.equal(visible.ok, true)
  assert.ok(!state.events.some(([type]) => type === 'tools'))
  const keys = [key, key, sshVmKey(second), 'd'.repeat(64)]
  state.reject = 403
  assert.equal((await call('sshTools', { keys })).status, 403)
  state.reject = undefined
  for (const invalid of [undefined, [ip], Array(129).fill(key)]) assert.equal((await call('sshTools', { keys: invalid })).ok, false)
  for (let i = 0; i < 2; i++) assert.deepEqual((await call('sshTools', { keys })).value, [{ key, tools: 'running' }])
  assert.deepEqual(state.events.filter(([type]) => type !== 'list'), [['tools', vmx]])
  const controller = new AbortController()
  state.onTools = opts => { assert.equal(opts.signal, controller.signal); controller.abort() }
  await assert.rejects(sshTargets.service.describe(key, { live: true, signal: controller.signal }), { name: 'AbortError' })
  assert.ok(!state.events.some(([type]) => type === 'ip'))
  assert.equal(vmxKey(vmx), path.resolve(vmx).toLowerCase())
})

const hasLifecycle = vaultRoot && existsSync(path.join(vaultRoot, 'lib', 'vm-links.js'))
if (process.env.DSH_SSH_VAULT_ROOT && !hasLifecycle) throw Error('Expected a checkout with VM link support')
const skip = !hasLifecycle && 'Set DSH_SSH_VAULT_ROOT to the other plugin checkout'
const fromVault = file => import(pathToFileURL(path.join(vaultRoot, file)).href)

test('cross-plugin contract: launch, wait for Tools, first trust, DHCP review, connection, rename and unlink', { skip }, async t => {
  const { state, dir, service, vmx, key, instance, call, store } = await lab(t)
  const { createVmLinks } = await fromVault('lib/vm-links.js')
  const { Vault } = await fromVault('lib/vault.js')
  const { createVaultApi } = await fromVault('lib/vault-api.js')
  const { createIdentityManager } = await fromVault('lib/identity.js')
  const vaultDir = path.join(dir, 'ssh-data')
  const vault = new Vault({ dir: vaultDir, keyProtection: 'file' })
  const endpoints = [], terminals = []
  const identities = createIdentityManager(vault.knownHostsPath, async target => {
    endpoints.push(target)
    return target.host + ' ' + oldPin + '\n'
  })
  const links = createVmLinks({ vault, identities, getTargets: () => service,
    terminal: async record => { terminals.push(record.host) } })
  t.after(() => { links.clear(); vault.dispose() })
  const api = createVaultApi({ vault, vaultDir, vmLinks: links })
  const vaultCall = (action, body) => post(api, '/ssh-vault/' + action, body)
  let revision = ''
  const request = async (action, fields = {}) => {
    const response = await vaultCall('vmLinks', { action, ...(action === 'view' ? { key } :
      action === 'list' ? { keys: [key] } : { key, instance, revision }), ...fields })
    assert.equal(response.ok, true, JSON.stringify(response))
    assert.doesNotMatch(JSON.stringify(response.value), /credential|privateKey|\.vmx|fixture-account|authType/)
    return response.value
  }
  const plan = (await call('sshPlan', { id: vmx, host: ip })).value.plan
  assert.equal(plan.importAllowed, true)
  const created = await vaultCall('vmCreate', { alias: plan.alias, host: plan.host, port: plan.port, shell: plan.shell,
    username: 'fixture-account', authType: 'agent', hostKeyPolicy: 'strict', confirm: true, vm: { key, instance, revision } })
  assert.equal(created.ok, true, JSON.stringify(created))
  revision = created.value.link.revision
  assert.equal((await request('list')).links[0].revision, revision)
  assert.equal((await request('check')).state, 'stopped')
  assert.deepEqual(endpoints, [])
  const start = await call('power', { id: vmx, action: 'start' })
  assert.equal(start.value.ok, true)
  assert.equal(start.value.entry.state, 'running')
  let startup = true
  state.onTools = () => { state.tools = startup ? 'notRunning' : 'running'; startup = false }
  const first = await request('check', { wait: true, timeoutMs: 12000 })
  assert.equal(first.state, 'unknown')
  assert.equal(endpoints.length, 1)
  assert.equal((await request('trust', { review: first.review, confirm: true })).trusted, true)
  assert.equal((await request('check')).state, 'ready')
  state.ip = moved
  await store.put({ vmx, name: 'different VM label' })
  const changed = await request('check')
  assert.deepEqual([changed.state, changed.oldHost, changed.address, changed.identity], ['changed', ip, moved, 'verified'])
  assert.equal((await request('view')).link.host, ip)
  const updated = await request('update', { review: changed.review, confirm: true })
  revision = updated.link.revision
  assert.equal((await request('view')).link.host, moved)
  assert.equal((await request('connect', { confirm: true })).opened, true)
  assert.deepEqual(terminals, [moved])
  assert.deepEqual(endpoints, [ip, ip, ip, moved, moved, moved].map(host => ({ host, port: 22 })))
  const renamed = await vaultCall('save', { renameFrom: plan.alias, alias: 'renamed', host: moved,
    username: 'fixture-account', authType: 'agent', port: 22, vmRevision: revision, hostKeyPolicy: 'strict' })
  assert.equal(renamed.ok, true)
  const view = await request('view')
  assert.equal(view.link.alias, 'renamed')
  revision = view.link.revision
  assert.equal((await request('unlink', { confirm: true })).link, null)
  assert.deepEqual((await request('list')).links, [])
  assert.equal((await vaultCall('list', {})).value.hosts[0].alias, 'renamed')
  assert.ok(state.events.every(([type]) => ['start', 'list', 'tools', 'ip'].includes(type)))
})

test('cross-plugin entry points: late provider, scoped service, session guard and independent disable', {
  skip: skip || (process.platform !== 'win32' && 'SSH Vault entry point supports Windows only'),
}, async t => {
  const { apply: applyVault } = await fromVault('index.js')
  const { dir, root, key, instance, dataDir } = await lab(t)
  const services = new Map(), handlers = new Map(), tools = new Set(), cleanup = []
  const ctx = {
    get: name => services.get(name),
    provide(name, service) { services.set(name, service) },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose) },
    inject([service], fn) {
      if (service === 'webServer') fn({ ...ctx, webServer: {
        register(route) { handlers.set(route.path, route.handler) },
      } })
    },
    tools: { register(tool) { tools.add(tool.name) } },
  }
  t.after(async () => { for (const fn of cleanup.reverse()) await fn() })
  const options = { vaultDir: path.join(dir, 'vault'), keyProtection: 'file', vmControl: { probeModule: false } }
  applyVault(ctx, options)
  const request = (action, fields) => post(handlers.get('/ssh-vault'), '/ssh-vault/' + action, fields)
  const view = { action: 'view', key }
  assert.equal((await request('vmLinks', view)).error.code, 'missing')
  applyVm(ctx, { dataDir, searchRoots: [root], collectMetrics: false, permissions: { schedule: false } })
  assert.ok(handlers.has('/vm-control'))
  assert.ok(tools.has('vm_config') && tools.has('ssh_hosts'))
  assert.equal(services.get('vmControlSsh').version, 1)
  assert.deepEqual((await request('vmLinks', view)).value, {
    key, instance, writable: true, link: null, terminal: false, candidates: [],
  })
  services.set('connection', { requestRejection: () => 403 })
  assert.equal((await request('vmLinks', view)).status, 403)
  assert.equal((await post(handlers.get('/vm-control'), '/vm-control/sshTools', { keys: [key] })).status, 403)
  services.delete('connection')
  services.delete('vmControlSsh')
  assert.equal((await request('vmLinks', view)).error.code, 'missing')
  applyVault(ctx, { ...options, vmControl: false })
  assert.equal((await request('vmLinks', view)).error.code, 'compat-disabled')
  assert.equal((await request('list', {})).ok, true)
})
