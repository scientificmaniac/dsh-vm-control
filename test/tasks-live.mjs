// Opt-in integration test against the installed VMware CLI. Only operate on
// blank, never-booted VMs owned by this test. Never publish an HTTP listener.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { apply } from '../index.js'

const root = await mkdtemp(path.resolve('.dsh-tasks-'))
const dataDir = path.join(root, 'data')
const machines = path.join(root, 'machines')
const created = new Map()

function mount() {
  let handle
  const disposers = []
  const ctx = {
    get: () => undefined,
    tools: { register() {} },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    inject([service], fn) { if (service === 'webServer') fn(ctx) },
    webServer: { register(spec) { handle = spec.handler } },
  }
  apply(ctx, { dataDir, searchRoots: [machines], collectMetrics: false,
    permissions: { provision: true, clone: true, ovf: true, disk: true, config: true, snapshot: true } })
  return {
    async close() { for (const dispose of disposers.splice(0)) await dispose() },
    async request(action, body = {}) {
      let reply
      await handle({ method: 'POST', url: '/vm-control/' + action,
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
      }, { writeHead() {}, end(text) { reply = JSON.parse(text) } })
      return reply
    },
  }
}

let host
async function call(action, body) {
  const reply = await host.request(action, body)
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value
}

async function run(action, args, expected = 'succeeded') {
  const requestId = randomUUID()
  const ticket = await call(action, { confirm: true, timeoutMs: 90000, ...args, background: true, requestId })
  assert.ok(ticket.accepted && ticket.task.id === requestId && ticket.task.status === 'running')
  const record = path.join(dataDir, 'tasks', requestId + '.json')
  assert.equal(JSON.parse(await readFile(record, 'utf8')).id, requestId)
  const phases = new Set([ticket.task.phase])
  const deadline = Date.now() + 120000
  for (;;) {
    const [row] = (await call('tasks', { taskId: requestId })).tasks
    phases.add(row.phase)
    if (row.status !== 'running') {
      assert.equal(row.status, expected, JSON.stringify(row))
      assert.equal(JSON.parse(await readFile(record, 'utf8')).status, expected)
      assert.equal(row.percent === 100, expected === 'succeeded')
      created.set(requestId, row)
      console.log('OK', action, row.status, row.reason ?? '', [...phases].join(' -> '), row.finishedAt - row.startedAt + 'ms')
      return row
    }
    if (Date.now() > deadline) assert.fail('No final receipt for ' + action)
    await delay(25)
  }
}

try {
  await mkdir(machines)
  host = mount()
  const env = await call('list')
  assert.equal(env.vms.length, 0)
  assert.ok(env.vmrun.found && ['diskMaintenance', 'ovftool'].every(key => env.platformTools.includes(key)))
  console.log('VMware', env.vmrun.version, env.vmrun.hostType)
  const input = { name: 'DSH Blank', destination: path.join(machines, 'Blank'), guestOS: 'ubuntu-64',
    cpus: 2, memoryMB: 1024, nicMode: 'hostonly', capacityGB: 1 }
  const source = await run('createVm', input)
  const id = source.targetVmx
  assert.ok(source.result.installationRequired && source.result.registered)
  assert.equal((await call('storage', { id })).disks[0].capacityBytes, 2 ** 30)
  const copy = await run('clone', { id, name: 'DSH Clone', destination: path.join(machines, 'Clone'), cloneType: 'full' })
  assert.ok(copy.result.registered)
  assert.equal((await call('storage', { id: copy.targetVmx })).disks[0].capacityBytes, 2 ** 30)
  for (const packageFormat of ['ova', 'ovf']) {
    const output = await run('exportOvf', { id, packageFormat, name: 'DSH package', destination: path.join(root, packageFormat) })
    assert.equal((await stat(output.result.file)).size, output.result.bytes)
    const imported = await run('importOvf', { packagePath: output.result.file, name: 'DSH ' + packageFormat,
      destination: path.join(machines, '回导 ' + packageFormat) })
    assert.equal((await call('storage', { id: imported.targetVmx })).disks[0].capacityBytes, 2 ** 30)
  }
  await run('createDisk', { id, device: 'sata0:2', diskName: 'extra.vmdk', capacityGB: 1 })
  await run('diskMaintenance', { id, device: 'sata0:2', operation: 'expand', capacityGB: 2 })
  assert.ok((await call('storage', { id })).disks.some(disk => disk.capacityBytes === 2 ** 31))
  const failed = await run('createVm', input, 'failed')
  assert.equal(failed.reason, 'destination')
  const lost = await run('exportOvf', { id, packageFormat: 'ova', name: 'Short',
    destination: path.join(root, 'Deadline'), timeoutMs: 1 }, 'unknown')
  assert.equal(lost.reason, 'timeout')
  const members = [id, copy.targetVmx]
  const { environment } = await call('saveEnvironment', { name: 'Offline lab', members, confirm: true })
  const ref = { environmentId: environment.id, environmentRevision: environment.revision }
  const name = 'DSH offline baseline'
  const batch = await run('snapshotEnvironment', { ...ref, members, name })
  assert.deepEqual(batch.members, members.map(vmx => ({ vmx, status: 'succeeded' })))
  assert.deepEqual(batch.progress, { completed: 2, total: 2 })
  for (const vmx of members) {
    const { snapshots } = await call('snapshots', { id: vmx })
    assert.equal(snapshots.filter(s => s.name === name).length, 1)
  }
  const before = await readdir(root)
  await host.close()
  host = mount()
  const restored = await call('tasks')
  assert.equal(restored.running, 0)
  assert.equal(restored.total, created.size)
  for (const row of restored.tasks) {
    assert.deepEqual(row, created.get(row.id))
    assert.equal(row.status === 'unknown', row.id === lost.id)
  }
  assert.equal((await host.request('createVm', { ...input, confirm: true, background: true, requestId: source.id })).ok, false)
  const list = await call('list', { refresh: true })
  assert.deepEqual(list.environments, [environment])
  assert.equal((await call('removeEnvironment', { ...ref, confirm: true })).removed, environment.id)
  assert.equal((await call('list')).vms.length, list.vms.length)
  assert.equal(list.vms.length, 4)
  assert.ok(list.vms.every(vm => vm.registered && vm.state === 'stopped' && vm.cpus === 2 && vm.memoryMB === 1024))
  assert.deepEqual(await readdir(root), before)
  console.log('OK', restored.total, 'records restored after plugin remount, four registered offline VMs, no resubmission')
} finally {
  await host?.close()
  assert.equal(path.dirname(root), process.cwd())
  assert.ok(path.basename(root).startsWith('.dsh-tasks-'))
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
