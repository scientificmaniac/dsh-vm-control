import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Inventory } from '../lib/inventory.js'
import { createOperations } from '../lib/operations.js'
import { Store } from '../lib/store.js'
import { createVmApi } from '../lib/vm-api.js'
import { commandArgs, parseCommand } from '../lib/command.js'

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-env-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const dir = path.join(root, 'data')
  const machines = path.join(root, 'vms')
  await mkdir(machines)
  const members = ['web', 'data base', '中文'].map(name => path.join(machines, name + '.vmx'))
  const file = path.join(dir, 'environments.json')
  for (const member of members) await writeFile(member, 'guestOS = "ubuntu-64"')
  const host = (policy = {}, permissions = { config: true }) => {
    const store = new Store({ dir, roots: [machines] })
    const vmrun = { list: async () => ({ ok: true, vms: [] }), probe: async () => ({ found: true }) }
    const inventory = new Inventory({ policy, store, vmrun, metrics: false, trashDir: path.join(dir, 'trash') })
    const operations = createOperations({ inventory, permissions })
    const api = createVmApi({ inventory, store, permissions, operations, dataDir: dir })
    const call = async (action, args = {}) => {
      let result
      await api({ url: '/vm-control/' + action, method: 'POST', async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(args))
      } }, { writeHead() {}, end(value) { result = JSON.parse(value) } })
      return result
    }
    return { store, inventory, operations, call }
  }
  return { ...host(), root, file, members, host }
}

const ref = row => ({ environmentId: row.id, environmentRevision: row.revision, confirm: true })

async function current(operations, taskId, ready = () => true) {
  for (let i = 0; i < 500; i++) {
    const [row] = (await operations('tasks', { taskId })).tasks
    if (row && ready(row)) return row
    await delay(10)
  }
  assert.fail('No matching task update')
}

test('overlapping environments preserve order across restart and never rewrite VMX, tags or registration', async t => {
  const { members, call, store, host } = await fixture(t)
  const [web, db, other] = members
  await store.put({ vmx: web, name: 'web', tags: ['keep'] })
  const before = await readFile(store.filePath)
  const input = { name: '  Lab A  ', members: [db, web], confirm: true }
  const a = (await call('saveEnvironment', input)).value.environment
  const b = (await call('saveEnvironment', { ...input, name: 'Lab B', members: [other, db] })).value.environment
  assert.deepEqual(a.members, [db, web])
  assert.equal(a.name, 'Lab A')
  assert.notEqual(a.id, b.id)
  assert.deepEqual((await host().call('list')).value.environments, [a, b])
  assert.deepEqual((await host().operations('environments', {})).environments, [a, b])
  const change = { ...ref(a), members: [web, db], name: '部署' }
  const parsed = parseCommand('saveEnvironment ' + JSON.stringify(change))
  const updated = (await host().operations(parsed.action, commandArgs(parsed.action, parsed.rest))).environment
  assert.deepEqual(updated.members, change.members)
  assert.equal(updated.id, a.id)
  assert.notEqual(updated.revision, a.revision)
  assert.equal((await call('removeEnvironment', ref(a))).ok, false)
  assert.equal((await call('removeEnvironment', ref(updated))).ok, true)
  assert.deepEqual((await host().call('environments')).value.environments, [b])
  assert.deepEqual(await readFile(store.filePath), before)
  for (const vmx of members) assert.equal(await readFile(vmx, 'utf8'), 'guestOS = "ubuntu-64"')
})

test('group writes require config and confirmation; policies hide whole environments and reject hidden members', async t => {
  const { members, file, call, host } = await fixture(t)
  const input = { name: 'hidden', members, confirm: true }
  const group = (await call('saveEnvironment', input)).value.environment
  const bytes = await readFile(file)
  const restricted = host({ allowVms: members.slice(0, 2) })
  assert.deepEqual((await restricted.call('list')).value.environments, [])
  assert.deepEqual((await restricted.call('environments')).value.environments, [])
  assert.equal((await restricted.call('removeEnvironment', ref(group))).ok, false)
  assert.equal((await restricted.call('saveEnvironment', { ...input, name: 'new' })).ok, false)
  assert.equal((await restricted.call('saveEnvironment', { ...input, ...ref(group), members: members.slice(0, 1) })).ok, false)
  for (const c of [host({}, {}), host({ readOnly: true })]) {
    assert.equal((await c.call('saveEnvironment', input)).error.code, 'permission-denied')
    assert.equal((await c.call('removeEnvironment', ref(group))).error.code, 'permission-denied')
    assert.deepEqual((await c.call('environments')).value.environments, [group])
    await assert.rejects(c.operations('saveEnvironment', input))
  }
  assert.equal((await call('removeEnvironment', { ...ref(group), confirm: false })).ok, false)
  assert.deepEqual(await readFile(file), bytes)
})

test('membership validation, revision conflicts and concurrent writers preserve unrelated environments', async t => {
  const { root, call, members, host } = await fixture(t)
  const input = { name: 'Example', members, confirm: true }
  for (const patch of [{ name: 'a'.repeat(65) }, { name: 'a\nb' }, { members: [] }, { confirm: false },
    { members: [members[0], members[0]] }, { members: ['web'] }, { members: [path.join(root, 'missing.vmx')] }]) {
    assert.equal((await call('saveEnvironment', { ...input, ...patch })).ok, false)
  }
  const results = await Promise.all(['First', 'Second'].map(name => host().call('saveEnvironment', { ...input, name })))
  assert.ok(results.every(r => r.ok))
  assert.equal((await call('saveEnvironment', { ...input, name: 'first' })).ok, false)
  assert.equal((await call('environments')).value.environments.length, 2)
  const current = results[0].value.environment
  const edits = await Promise.all(['New A', 'New B'].map(name =>
    host().call('saveEnvironment', { ...input, ...ref(current), name })))
  assert.equal(edits.filter(r => r.ok).length, 1)
  const removed = members[0]
  await rm(removed)
  const refreshed = host()
  const old = results[1].value.environment
  const rename = await refreshed.call('saveEnvironment', { ...input, ...ref(old), name: 'Offline' })
  assert.deepEqual(rename.value.environment.members, members)
  assert.equal((await refreshed.call('saveEnvironment', input)).ok, false)
})

test('a damaged environment file is preserved and cannot disable the rest of the settings page', async t => {
  const { members, file, call } = await fixture(t)
  const input = { name: 'Test', members, confirm: true }
  assert.ok((await call('saveEnvironment', input)).ok)
  await writeFile(file, '{truncated')
  const list = (await call('list')).value
  assert.ok(list.environmentError)
  assert.deepEqual(list.environments, [])
  assert.equal(list.vms.length, members.length)
  assert.equal((await call('saveEnvironment', input)).ok, false)
  assert.equal(await readFile(file, 'utf8'), '{truncated')
})

test('batch admission requires the reviewed revision, order, exact visible writable members and action permission', async t => {
  const { members, call, host } = await fixture(t)
  const [web, db, other] = members
  const group = (await call('saveEnvironment', { name: 'Lab', members: [db, web], confirm: true })).value.environment
  const input = { ...ref(group), members: [db, web], background: true }
  for (const restricted of [host(), host({ readOnlyVms: [web] }, { power: true }),
    host({ readOnly: true }, { power: true }), host({ allowVms: [web] }, { power: true })]) {
    assert.equal((await restricted.call('startEnvironment', input)).ok, false)
  }
  const power = host({}, { power: true })
  for (const patch of [{ confirm: false }, { environmentRevision: group.id }, { members: [] },
    { members: [web, db] }, { members: [db, db] }, { members: [other] }, { members: ['web'] }]) {
    assert.equal((await power.call('startEnvironment', { ...input, ...patch })).ok, false)
  }
  assert.equal((await power.call('stopEnvironment', input)).ok, false)
  assert.equal((await power.call('snapshotEnvironment', { ...input, name: 'foo' })).ok, false)
  await rm(db)
  assert.equal((await power.call('startEnvironment', input)).ok, false)
  assert.equal((await power.operations('tasks', {})).total, 0)
})

test('environment tasks persist in-flight members, exclude conflicts and stop on an uncertain power result', async t => {
  const { members, call, host } = await fixture(t)
  const { operations, inventory } = host({}, { power: true })
  const group = (await call('saveEnvironment', { name: 'Lab', members, confirm: true })).value.environment
  const input = { ...ref(group), members, background: true }
  const issued = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  inventory.power = async (vmx, action, { mode }) => {
    issued.push([vmx, action, mode])
    if (vmx === members[0]) return { ok: true }
    await gate
    return { ok: false, result: { timedOut: true, stderr: 'never persist' }, reason: 'unconfirmed' }
  }
  const { task, accepted } = await operations('startEnvironment', input)
  assert.ok(accepted)
  try {
    const row = await current(operations, task.id, () => issued.length === 2)
    assert.deepEqual(row.progress, { completed: 1, total: 3 })
    assert.deepEqual(row.members.map(m => m.status), ['succeeded', 'running', 'pending'])
    await assert.rejects(operations('startEnvironment', { ...input, members: [members[2]] }))
    const recovered = await current(host().operations, task.id)
    assert.equal(recovered.status, 'unknown')
    assert.equal(recovered.reason, 'interrupted')
    assert.deepEqual(recovered.members.map(m => m.status), ['succeeded', 'unknown', 'skipped'])
    assert.equal((await host({ allowVms: members.slice(0, 2) }).operations('tasks', {})).total, 0)
  } finally { release() }
  const row = await current(operations, task.id, r => r.status !== 'running')
  assert.equal(row.status, 'unknown')
  assert.equal(row.reason, 'timeout')
  assert.deepEqual(row.members.map(m => m.status), ['succeeded', 'unknown', 'skipped'])
  assert.deepEqual(issued, members.slice(0, 2).map(file => [file, 'start', 'soft']))
  assert.doesNotMatch(JSON.stringify(row), /never persist/)
  assert.deepEqual(await current(host().operations, task.id), row)
})

test('soft shutdown uses the exact reverse subset and stops at failure, snapshots require a unique observed result', async t => {
  const { members, call, host } = await fixture(t)
  const { operations, inventory } = host({}, { power: true, snapshot: true })
  const group = (await call('saveEnvironment', { name: 'Lab', members, confirm: true })).value.environment
  const input = { ...ref(group), members: [members[2], members[0]] }
  const issued = []
  inventory.power = async (file, action, opts) => {
    issued.push([file, action, opts.mode])
    return { ok: true }
  }
  assert.equal((await operations('stopEnvironment', input)).ok, true)
  assert.deepEqual(issued, input.members.map(file => [file, 'stop', 'soft']))
  inventory.power = async () => ({ ok: false, reason: 'state' })
  const failed = await operations('startEnvironment', { ...ref(group), members })
  assert.equal(failed.ok, false)
  assert.deepEqual(failed.members.map(m => m.status), ['failed', 'skipped', 'skipped'])
  const name = 'before upgrade'
  const snapshot = { ...ref(group), members, name }
  let calls = 0
  inventory.snapshots = async () => ({ ok: true, snapshots: [{ name }] })
  inventory.createSnapshot = async () => { calls++; return { ok: true, snapshots: [] } }
  const duplicate = await operations('snapshotEnvironment', snapshot)
  assert.equal(duplicate.reason, 'snapshot')
  assert.equal(calls, 0)
  inventory.snapshots = async () => ({ ok: true, snapshots: [] })
  const uncertain = await operations('snapshotEnvironment', snapshot)
  assert.equal(calls, 1)
  assert.deepEqual(uncertain.members.map(m => m.status), ['unknown', 'skipped', 'skipped'])
  const rows = (await host().operations('tasks', {})).tasks
  assert.equal(rows.filter(row => row.status === 'failed').length, 2)
  assert.equal(rows.filter(row => row.status === 'succeeded').length, 1)
  assert.equal(rows.filter(row => row.status === 'unknown').length, 1)
})
