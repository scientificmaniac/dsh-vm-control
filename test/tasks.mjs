import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { catalog, formCatalog } from '../lib/catalog.js'
import { History } from '../lib/history.js'
import { Inventory } from '../lib/inventory.js'
import { createOperations } from '../lib/operations.js'
import { Store } from '../lib/store.js'
import { taskCenter } from '../lib/tasks.js'
import { createVmApi } from '../lib/vm-api.js'
import { runProcess, Vmrun } from '../lib/vmrun.js'

const template = 'displayName = "Source"\nguestOS = "ubuntu-64"\nmemsize = "512"\n'
const permissions = { clone: true, ovf: true, provision: true, maintenance: true, transfer: true }

function hold() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { resolve, promise }
}

async function until(read, matches = Boolean) {
  const end = Date.now() + 10000
  for (;;) {
    const value = await read()
    if (matches(value)) return value
    if (Date.now() >= end) assert.fail('Timed out waiting for task state: ' + JSON.stringify(value))
    await delay(10)
  }
}

async function post(handler, action, body = {}, res = new EventEmitter()) {
  let value
  res.writeHead = status => { res.status = status }
  res.end = data => { if (res.status === 200) value = JSON.parse(data) }
  await handler({ method: 'POST', url: '/vm-control/' + action,
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }, res)
  return value
}

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-'))
  const folder = path.join(root, 'vms')
  const dataDir = path.join(root, 'data')
  const vmx = path.join(folder, 'source.vmx')
  await mkdir(folder)
  await writeFile(vmx, template)
  const run = { calls: 0, async native(argv) {
    if (argv[0] === 'clone') await writeFile(argv[2], template)
    return { ok: true, stdout: 'NEVER_STORE_TOOL_OUTPUT' }
  } }
  const vmrun = {
    supports: async () => true,
    probe: async () => ({ found: true, commands: ['clone'] }), invalidateList() {},
    list: async () => ({ ok: true, vms: run.running ? [vmx] : [] }),
    async run(argv, options) { run.calls++; return run.native(argv, options) },
    describeFailure: result => 'DO_NOT_LOG_' + result.stderr,
  }
  const create = (policy = {}, grants = permissions) => {
    const store = new Store({ dir: dataDir, roots: [folder] })
    const history = new History(dataDir)
    const inventory = new Inventory({ store, history, policy, vmrun, metrics: false, trashDir: path.join(dataDir, 'trash') })
    const opts = { store, inventory, dataDir, permissions: grants }
    const api = createVmApi(opts)
    const execute = createOperations(opts)
    const tasks = taskCenter(inventory)
    return { ...opts, tasks, history, api, execute, request: (action, body) => post(api, action, body),
      task: async id => (await tasks.list({ taskId: id })).tasks[0],
      finished: id => until(async () => (await tasks.list({ taskId: id })).tasks[0], row => row && row.status !== 'running'),
    }
  }
  const main = create()
  t.after(async () => {
    await main.tasks.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const input = { id: vmx, confirm: true, background: true, name: '复制 Copy', destination: path.join(root, 'new VM') }
  return { ...main, root, vmx, folder, create, run, input, dir: main.tasks.dir }
}

test('task catalog is explicit and the original action, policy and trust checks precede admission', async t => {
  const { create, request, run, input, tasks, inventory } = await setup(t)
  for (const spec of formCatalog().filter(item => item.background)) {
    assert.ok(catalog[spec.key].scope && spec.confirm)
    assert.ok(!spec.inputs.some(field => ['script', 'keys', 'argv', 'password'].includes(field.key)))
  }
  const res = new EventEmitter()
  await post(createVmApi({ inventory, permissions, requestRejection: () => 403 }), 'tasks', {}, res)
  assert.equal(res.status, 403)
  for (const ctx of [create({}, {}), create({ readOnly: true }), create({ allowVms: [input.id] }),
    create({ readOnlyVms: [input.id] }), create({ readOnlyVms: [path.join(input.destination, input.name + '.vmx')] })]) {
    assert.equal((await ctx.request('clone', input)).ok, false)
  }
  for (const patch of [{ confirm: false }, { name: undefined }, { id: 'missing' }, { requestId: '../../invalid' }, { timeoutMs: -1 }]) {
    assert.equal((await request('clone', { ...input, ...patch })).ok, false)
  }
  assert.equal((await request('uploadDirectory', { ...input, hostPath: input.destination, guestPath: '/a' })).ok, false)
  assert.equal((await request('history', input)).ok, false)
  assert.equal((await request('tasks', { taskId: '../data' })).ok, false)
  assert.equal((await tasks.list()).total, 0)
  assert.equal(run.calls, 0)
})

test('accepted work outlives its HTTP response and holds an exclusive source and destination until verified', async t => {
  const { input, request, run, inventory, history, vmx, task, finished, dir, api } = await setup(t)
  const gate = hold()
  const started = hold()
  const requestId = randomUUID()
  const taskFile = path.join(dir, requestId + '.json')
  run.native = async (args, opts) => {
    assert.equal(JSON.parse(await readFile(taskFile, 'utf8')).status, 'running')
    opts.onPercent(47)
    opts.onPercent(10)
    opts.onPercent(100)
    started.resolve(opts.signal)
    await gate.promise
    await writeFile(args[2], template)
    return { ok: true, stdout: 'NEVER_STORE_TOOL_OUTPUT' }
  }
  const res = new EventEmitter()
  const reply = await post(api, 'clone', { ...input, requestId, signal: {}, password: 'secret-key' }, res)
  res.emit('close')
  try {
    assert.equal(reply.value.accepted, true)
    assert.equal(reply.value.task.id, requestId)
    assert.equal(reply.value.task.status, 'running')
    assert.equal((await started.promise).aborted, false)
    const row = await task(requestId)
    assert.equal(row.phase, 'clone')
    assert.equal(row.percent, 47)
    assert.equal(row.channel, 'settings')
    assert.equal((await request('list')).value.taskSummary.running, 1)
    assert.equal((await request('tasks', { taskId: requestId })).value.tasks[0].id, requestId)
    assert.equal((await history.audit(inventory)).length, 0)
    await assert.rejects(inventory.exclusive(vmx, () => {}), /busy/)
    assert.equal((await request('clone', { ...input, requestId })).ok, false)
    assert.equal((await request('clone', { ...input, name: 'other', destination: input.destination + '2' })).ok, false)
    assert.equal(run.calls, 1)
  } finally { gate.resolve() }
  const row = await finished(requestId)
  assert.equal(row.status, 'succeeded')
  assert.equal(row.percent, 100)
  assert.equal(row.phase, 'register')
  assert.equal(row.result.registered, true)
  assert.equal(row.targetVmx, (await inventory.resolve(input.name)).vmx)
  assert.ok(row.finishedAt >= row.startedAt)
  const events = await history.audit(inventory)
  assert.deepEqual(events.filter(event => event.action === 'clone' && event.result === 'ok').map(e => e.channel), ['settings'])
  assert.equal(JSON.parse(await readFile(taskFile, 'utf8')).status, 'succeeded')
  assert.doesNotMatch(await readFile(taskFile, 'utf8'), /secret-key|password|stdout|NEVER_STORE|signal/)
})

test('terminal records survive restart, respect both VM endpoints and never trigger resubmission', async t => {
  const { input, execute, create, finished, run } = await setup(t)
  const receipt = await execute('clone', input, undefined, 'tool')
  const row = await finished(receipt.task.id)
  const fresh = create()
  assert.deepEqual(await fresh.task(row.id), row)
  assert.equal((await create({ allowVms: [row.vmx] }).tasks.list()).total, 0)
  assert.equal((await create({ allowVms: [row.targetVmx] }).tasks.list()).total, 0)
  assert.equal((await create({ allowVms: [row.vmx, row.targetVmx], readOnly: true }).tasks.list()).total, 1)
  await assert.rejects(fresh.execute('clone', { ...input, requestId: row.id, name: 'Other', destination: input.destination + '2' }))
  assert.equal(run.calls, 1)
})

test('a process lost mid-operation is unknown on every reload, even if the VMX exists', async t => {
  const { input, create, run, dataDir, vmx, folder } = await setup(t)
  const id = randomUUID()
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', [
    "import { Store } from './lib/store.js'",
    "import { Inventory } from './lib/inventory.js'",
    "import { createOperations } from './lib/operations.js'",
    "import { writeFile } from 'node:fs/promises'",
    'const store = new Store(' + JSON.stringify({ dir: dataDir, roots: [folder] }) + ')',
    'const vmrun = { supports: () => true, list: () => ({ok:true, vms:[]}), run: async args => {',
    '  await writeFile(args[2], "partial"); process.exit(42)',
    '} }',
    'const inventory = new Inventory({ store, vmrun, trashDir: ' + JSON.stringify(path.join(dataDir, 'trash')) + ' })',
    'await createOperations({ inventory, permissions: { clone: true } })("clone", ' + JSON.stringify({ ...input, requestId: id }) + ')',
  ].join('\n')], { cwd, windowsHide: true, encoding: 'utf8', timeout: 15000 })
  assert.equal(child.status, 42, child.stderr)
  for (let i = 0; i < 2; i++) {
    const fresh = create()
    const row = await fresh.task(id)
    assert.equal(row.vmx, vmx)
    assert.equal(row.status, 'unknown')
    assert.equal(row.reason, 'interrupted')
    assert.equal(row.finishedAt, undefined)
    assert.equal(await readFile(row.targetVmx, 'utf8'), 'partial')
    assert.equal((await fresh.request('clone', { ...input, requestId: id })).ok, false)
    assert.equal((await fresh.tasks.list()).running, 0)
    assert.equal(run.calls, 0)
  }
})

test('failed commands, unreadable outputs, explicit timeouts and aborts remain distinct; no raw errors are stored', async t => {
  const { input, execute, run, finished, dir, create, history, inventory } = await setup(t)
  for (const [expected, reason, result] of [
    ['failed', 'tool', { ok: false, code: 1, stderr: 'SECRET' }],
    ['unknown', 'unconfirmed', { ok: true }],
    ['unknown', 'timeout', { ok: false, timedOut: true }],
    ['unknown', 'aborted', { ok: false, aborted: true }],
  ]) {
    run.native = () => result
    const key = randomUUID()
    const receipt = await execute('clone', { ...input, requestId: key, destination: input.destination + key })
    const row = await finished(key)
    assert.equal(receipt.task.id, row.id)
    assert.deepEqual([row.status, row.reason], [expected, reason])
    assert.notEqual(row.percent, 100)
    assert.deepEqual(await create().task(key), row)
    assert.doesNotMatch(await readFile(path.join(dir, key + '.json'), 'utf8'), /SECRET|DO_NOT_LOG|stderr/)
  }
  assert.equal(run.calls, 4)
  assert.deepEqual((await history.audit(inventory)).map(e => e.result), ['unconfirmed', 'unconfirmed', 'unconfirmed', 'failed'])
})

test('shutdown stops local work, records uncertainty and does not accept more jobs', async t => {
  const { input, execute, tasks, create, run } = await setup(t)
  const started = hold()
  run.native = (_, { signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ ok: false, aborted: true }), { once: true })
    started.resolve()
  })
  const ticket = await execute('clone', input)
  await started.promise
  await tasks.close()
  const row = await create().task(ticket.task.id)
  assert.equal(row.status, 'unknown')
  assert.equal(row.reason, 'interrupted')
  await assert.rejects(execute('clone', input))
  assert.equal(run.calls, 1)
})

test('only a confirmed local cancellation interrupts detached work, a late success stays unknown', async t => {
  const { tasks, request, create, history, inventory, vmx, input } = await setup(t)
  const started = hold(), release = hold()
  const receipt = await tasks.run({ channel: 'tool', action: 'clone', vmx, targetVmx: path.join(input.destination, 'copy.vmx') },
    async ({ signal }) => {
      started.resolve(signal)
      await release.promise
      return { ok: true, registered: true }
    }, { background: true })
  const signal = await started.promise
  const taskId = receipt.task.id
  const cancel = { taskId, confirm: true }
  try {
    assert.equal((await request('tasks', { taskId })).value.tasks[0].canCancel, true)
    assert.equal((await request('cancelTask', { taskId })).ok, false)
    const restricted = createVmApi({ inventory, permissions: { clone: false } })
    assert.equal((await post(restricted, 'cancelTask', cancel)).ok, false)
    const other = create()
    assert.equal((await other.request('cancelTask', cancel)).ok, false)
    assert.equal(signal.aborted, false)
    assert.equal((await request('cancelTask', cancel)).value.cancelRequested, true)
    assert.equal(signal.aborted, true)
    const pending = (await tasks.list()).tasks[0]
    assert.equal(pending.status, 'running')
    assert.equal(pending.cancelRequested, true)
    assert.equal(pending.canCancel, undefined)
    await assert.rejects(tasks.run({ action: 'clone', channel: 'tool', vmx }, () => assert.fail('duplicate work'), {}))
  } finally { release.resolve() }
  const row = await until(async () => (await tasks.list()).tasks[0], task => task.status !== 'running')
  assert.equal(row.status, 'unknown')
  assert.equal(row.reason, 'aborted')
  assert.equal(row.percent, undefined)
  assert.equal(row.result.registered, undefined)
  assert.equal((await request('cancelTask', cancel)).ok, false)
  assert.equal((await create().task(taskId)).status, 'unknown')
  assert.equal((await history.audit(inventory)).find(e => e.action === 'clone').result, 'unconfirmed')
})

test('save retry returns an awaited, policy-filtered task view and does not replay work', async t => {
  const { tasks, request, vmx, input, create } = await setup(t)
  const taskId = randomUUID()
  let calls = 0
  await tasks.run({ channel: 'tool', action: 'clone', vmx, targetVmx: path.join(input.destination, 'copy.vmx') },
    async () => { calls++; return { ok: true } }, { requestId: taskId })
  const response = await request('tasks', { taskId, retry: true })
  assert.equal(response.value.retried.persisted, true)
  assert.equal(response.value.tasks[0].id, taskId)
  assert.equal(response.value.unpersisted, 0)
  const hidden = create({ allowVms: [vmx] })
  assert.equal((await hidden.request('tasks', { taskId, retry: true })).ok, false)
  assert.equal(calls, 1)
})

test('synchronous callers still wait, can abort and see the original result', async t => {
  const { input, execute, tasks, run } = await setup(t)
  const controller = new AbortController()
  const started = hold()
  run.native = (_, { signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ ok: false, aborted: true }), { once: true })
    started.resolve()
  })
  const waiting = execute('clone', { ...input, background: false }, controller.signal, 'command')
  await started.promise
  assert.equal((await tasks.list()).running, 1)
  controller.abort()
  assert.equal((await waiting).reason, 'unconfirmed')
  const [row] = (await tasks.list()).tasks
  assert.equal(row.status, 'unknown')
  assert.equal(row.channel, 'command')
})

test('task admission fails closed on a storage error; a single corrupt record cannot hide valid tasks', async t => {
  const { input, execute, run, dir, dataDir, create } = await setup(t)
  await mkdir(dataDir)
  await writeFile(dir, 'NOT A DIRECTORY')
  await assert.rejects(execute('clone', input))
  assert.equal(run.calls, 0)
  assert.equal(await readFile(dir, 'utf8'), 'NOT A DIRECTORY')
  await rm(dir)
  await execute('clone', { ...input, background: false })
  await writeFile(path.join(dir, randomUUID() + '.json'), '{not json')
  const fresh = await create().tasks.list()
  assert.equal(fresh.total, 1)
  assert.equal(fresh.tasks[0].status, 'succeeded')
  assert.equal(fresh.warning, true)
  assert.equal((await readdir(dir)).length, 2)
})

test('native progress is numeric and tolerates split chunks, redraws and unrelated output', async () => {
  const seen = []
  const result = await runProcess(process.execPath, ['-e',
    'process.stdout.write("filename 91%\\rProgress: 2"); setTimeout(()=>process.stdout.write("4%\\rDisk create: 56%\\r188%\\n100%"),40)'],
  { onPercent: value => seen.push(value) })
  assert.equal(result.code, 0)
  assert.deepEqual(seen, [24, 56, 100])
})

test('Agent read-only mode reaches native and nested calls without changing the tool roster', async t => {
  const { dataDir, folder, vmx } = await setup(t)
  const tools = new Map(), disposers = [], resolutions = []
  const session = {}, token = Symbol('ptc')
  const policy = { resolve(request) { resolutions.push(request); return { mode: 'read-only' } } }
  apply({
    get(key) { return key === 'sandboxPolicy' ? policy : undefined }, inject() {},
    effect(fn) { const off = fn(); if (typeof off === 'function') disposers.push(off) },
    tools: { register(spec) { tools.set(spec.name, spec.execute) } },
  }, { dataDir, searchRoots: [folder], collectMetrics: false, permissions })
  t.after(async () => { for (const off of disposers) await off() })
  assert.deepEqual([...tools.keys()].sort(), ['vm_config', 'vm_list', 'vm_power', 'vm_snapshot'])
  const agent = { session }
  const power = t.mock.method(Inventory.prototype, 'power', async () => assert.fail('power must not run'))
  for (const [tool, action] of [['vm_power', 'start'], ['vm_snapshot', 'create'], ['vm_config', 'set'],
    ['vm_config', 'delete'], ['vm_config', 'clone'], ['vm_config', 'manageSchedule']]) {
    await assert.rejects(tools.get(tool)({ action, vm: vmx, confirm: true }, { agent }), /只读|read-only/)
  }
  await assert.rejects(tools.get('vm_power')({ action: 'reset', vm: vmx }, { agent, parent: { token } }), /只读|read-only/)
  assert.deepEqual(resolutions.at(-1), { session, parent: token })
  assert.equal(power.mock.callCount(), 0)
  assert.equal(JSON.parse(await tools.get('vm_config')({ action: 'tasks' }, { agent })).total, 0)
})

test('native tools reject refused, incomplete and cancelled operations while retaining audit distinctions', async t => {
  const { dataDir, folder, vmx } = await setup(t)
  const tools = new Map(), disposers = []
  apply({
    get() {}, inject() {},
    effect(fn) { const off = fn(); if (typeof off === 'function') disposers.push(off) },
    tools: { register(spec) { tools.set(spec.name, spec.execute) } },
  }, { dataDir, searchRoots: [folder], collectMetrics: false })
  t.after(async () => { for (const off of disposers) await off() })
  const entry = { name: 'Source', vmx, state: 'stopped', nics: [] }
  const power = t.mock.method(Inventory.prototype, 'power', async () => ({
    action: 'unpause', ok: false, reason: 'state', status: 'failed', from: 'stopped', entry,
  }))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(tools.get('vm_power')({ action: 'start', vm: vmx }, controller), { name: 'AbortError' })
  assert.equal(power.mock.callCount(), 0)
  await assert.rejects(tools.get('vm_power')({ action: 'unpause', vm: vmx }), /unpause/)
  power.mock.mockImplementation(async () => ({ action: 'reset', ok: false, reason: 'unconfirmed', status: 'executed', entry }))
  await assert.rejects(tools.get('vm_power')({ action: 'reset', vm: vmx }), /VM_UNCONFIRMED/)
  t.mock.method(Inventory.prototype, 'configure', async () => ({ ok: false, entry, reason: 'memory' }))
  await assert.rejects(tools.get('vm_config')({ action: 'set', vm: vmx, memoryMB: -1 }))
  t.mock.method(Inventory.prototype, 'createSnapshot', async () => ({ ok: false, result: { code: 1, stderr: 'refused' } }))
  await assert.rejects(tools.get('vm_snapshot')({ action: 'create', vm: vmx, name: 's' }), /refused/)
  const wait = new AbortController()
  t.mock.method(Inventory.prototype, 'waitReady', async () => {
    wait.abort()
    return { ok: false, reason: 'cancelled' }
  })
  await assert.rejects(tools.get('vm_power')({ action: 'wait-ready', vm: vmx }, wait), { name: 'AbortError' })
  const audit = JSON.parse(await readFile(path.join(dataDir, 'audit.json'), 'utf8'))
  assert.deepEqual(audit.map(e => e.result), ['unconfirmed', 'failed', 'unconfirmed', 'failed', 'failed', 'unconfirmed'])
})

test('the host tool, /vm command and settings API share a single task center and never audit polling', async t => {
  t.mock.method(Vmrun.prototype, 'probe', async () => ({ found: false }))
  t.mock.method(Vmrun.prototype, 'list', async () => ({ ok: true, vms: [] }))
  const { dataDir, folder, root } = await setup(t)
  const tools = new Map()
  const disposers = []
  let command, handler
  const ctx = {
    get: () => undefined,
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    inject([service], fn) { if (service === 'commands' || service === 'webServer') fn(ctx) },
    tools: { register(spec) { tools.set(spec.name, spec) } },
    commands: { register(spec) { command = spec } },
    webServer: { register(spec) { handler = spec.handler } },
  }
  apply(ctx, { searchRoots: [folder], dataDir, collectMetrics: false, permissions, ovftoolPath: path.join(root, 'missing') })
  t.after(async () => { for (const dispose of disposers) await dispose() })
  const config = tools.get('vm_config')
  const defaults = (await post(handler, 'list')).value.permissions
  for (const scope of ['power', 'snapshot', 'config']) assert.equal(defaults[scope], true)
  assert.equal(defaults.delete, false)
  assert.ok(config.parameters.properties.action.enum.includes('tasks'))
  assert.ok(config.parameters.properties.background)
  const ticket = JSON.parse(await config.execute({ action: 'importOvf', background: true, confirm: true,
    packagePath: path.join(root, 'none.ova'), name: 'demo', destination: path.join(root, 'out') }))
  const taskId = ticket.task.id
  const row = await until(async () => (await post(handler, 'tasks', { taskId })).value.tasks[0], r => r.status !== 'running')
  assert.equal(row.channel, 'tool')
  assert.equal(row.status, 'failed')
  const reply = await command.handler({ rawInput: 'tasks ' + taskId })
  assert.equal(JSON.parse(reply.text).tasks[0].id, taskId)
  assert.equal(JSON.parse(await config.execute({ action: 'tasks' })).tasks[0].id, taskId)
  const audit = JSON.parse(await readFile(path.join(dataDir, 'audit.json'), 'utf8'))
  assert.deepEqual(audit.map(row => [row.action, row.result]), [['importOvf', 'failed']])
})
