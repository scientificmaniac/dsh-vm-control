import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { replaceFile } from '../lib/files.js'
import { TaskCenter } from '../lib/tasks.js'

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

const quietLogger = () => ({ warnings: [], warn(message) { this.warnings.push(message) } })
const fileFor = (dir, id) => path.join(dir, id + '.json')
const readJson = async file => JSON.parse(await readFile(file, 'utf8'))
const cloneMeta = root => ({ channel: 'api', action: 'clone',
  vmx: path.join(root, 'source.vmx'), targetVmx: path.join(root, 'target.vmx') })
const inventoryFor = dataDir => ({ store: { dir: dataDir }, visible: () => true, allowed: false })

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-v180-tasks-'))
  const dataDir = path.join(root, 'data')
  const tasksDir = path.join(dataDir, 'tasks')
  await mkdir(tasksDir, { recursive: true })
  const centers = []
  const make = (options = {}, logger = quietLogger()) => {
    const center = new TaskCenter(inventoryFor(dataDir), logger, options)
    centers.push(center)
    return { center, logger }
  }
  t.after(async () => {
    for (const center of centers) await center.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return { root, dataDir, tasksDir, make, meta: cloneMeta(root) }
}

async function seedTerminal(tasksDir, root, count) {
  const ids = []
  for (let i = 0; i < count; i++) {
    const id = randomUUID()
    const at = 1000 + i * 2
    const row = { version: 1, id, action: 'clone', channel: 'api', status: 'succeeded', phase: 'register',
      vmx: path.join(root, 'source.vmx'), targetVmx: path.join(root, 'seed-' + i + '.vmx'),
      startedAt: at, updatedAt: at + 1, finishedAt: at + 1, result: { registered: true } }
    await writeFile(fileFor(tasksDir, id), JSON.stringify(row))
    ids.push(id)
  }
  return ids
}

test('failed terminal save keeps the result in memory but marks it unpersisted, warns, and retries into a clean record', async t => {
  const { tasksDir, make, meta } = await fixture(t)
  let failTerminal = true
  let replaceCalls = 0
  const replace = async (target, data) => {
    replaceCalls++
    if (failTerminal && JSON.parse(data).status !== 'running') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    return replaceFile(target, data)
  }
  const { center, logger } = make({ replaceFile: replace, retryDelayMs: 1 })
  const id = randomUUID()
  let workCalls = 0
  const value = await center.run(meta, async () => {
    workCalls++
    return { ok: true, registered: true }
  }, { requestId: id })
  assert.equal(value.ok, true)
  assert.equal(workCalls, 1)
  assert.equal(replaceCalls, 1)

  const failed = (await center.list({ taskId: id })).tasks[0]
  assert.equal(failed.status, 'succeeded')
  assert.equal(failed.percent, 100)
  assert.equal(failed.result.registered, true)
  assert.equal(failed.persisted, false)
  assert.equal(failed.persistError, 'storage')
  assert.equal(failed.canRetryPersist, true)
  assert.equal(failed.storageError, true)
  const view = await center.list()
  assert.equal(view.warning, true)
  assert.equal(view.unpersisted, 1)
  const summary = await center.list({ limit: 0 })
  assert.deepEqual(summary.tasks, [])
  assert.equal(summary.total, 1)
  assert.equal(summary.warning, true)
  assert.equal(summary.unpersisted, 1)
  const onDisk = await readJson(fileFor(tasksDir, id))
  assert.equal(onDisk.status, 'running')
  assert.equal(onDisk.result, undefined)

  failTerminal = false
  const before = replaceCalls
  const retried = await center.retryPersist(id)
  assert.equal(retried.persisted, true)
  assert.equal(replaceCalls - before, 1)
  for (const field of ['persisted', 'persistError', 'canRetryPersist', 'storageError']) {
    assert.equal(field in retried.task, false, field + ' must be cleared from memory')
  }
  assert.equal(retried.task.status, 'succeeded')
  assert.equal(retried.task.result.registered, true)
  assert.equal((await center.list()).warning, false)
  assert.equal((await center.list()).unpersisted, 0)
  const saved = await readJson(fileFor(tasksDir, id))
  assert.equal(saved.status, 'succeeded')
  assert.equal(saved.percent, 100)
  assert.equal(saved.result.registered, true)
  for (const field of ['persisted', 'persistError', 'canRetryPersist', 'storageError']) {
    assert.equal(field in saved, false, field + ' must not be persisted')
  }
  assert.equal(workCalls, 1)
  const again = await center.retryPersist(id)
  assert.equal(again.persisted, true)
  assert.equal(replaceCalls - before, 1)

  const { center: reloaded, logger: reloadedLogger } = make()
  const fresh = await reloaded.list()
  assert.equal(fresh.warning, false)
  assert.equal(fresh.unpersisted, 0)
  const loaded = fresh.tasks.find(task => task.id === id)
  assert.equal(loaded.status, 'succeeded')
  assert.equal(loaded.result.registered, true)
  assert.equal(loaded.persisted, undefined)
  assert.equal(reloadedLogger.warnings.length, 0)
  assert.deepEqual(logger.warnings, ['vm-control: task result could not be saved'])
})

test('retryPersist attempts are bounded and never re-run the operation', async t => {
  const { make, meta } = await fixture(t)
  let attempts = 0
  const replace = async () => {
    attempts++
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
  }
  const { center } = make({ replaceFile: replace, retryDelayMs: 1 })
  const id = randomUUID()
  let workCalls = 0
  await center.run(meta, async () => {
    workCalls++
    return { ok: true, registered: true }
  }, { requestId: id })
  assert.equal(attempts, 1)
  const retried = await center.retryPersist(id)
  assert.equal(attempts, 4)
  assert.equal(retried.persisted, false)
  assert.equal(retried.task.persisted, false)
  assert.equal(retried.task.canRetryPersist, true)
  assert.equal(workCalls, 1)
  const view = await center.list()
  assert.equal(view.warning, true)
  assert.equal(view.unpersisted, 1)
})

test('real replacement failure is marked unpersisted and default retryPersist recovers', async t => {
  const { tasksDir, make, meta } = await fixture(t)
  const { center, logger } = make()
  const id = randomUUID()
  let workCalls = 0
  await center.run(meta, async () => {
    workCalls++
    // replaceFile refuses to overwrite a directory, simulating a real FS failure.
    await unlink(fileFor(tasksDir, id))
    await mkdir(fileFor(tasksDir, id))
    return { ok: true, registered: true }
  }, { requestId: id })
  assert.equal(workCalls, 1)
  const failed = (await center.list({ taskId: id })).tasks[0]
  assert.equal(failed.status, 'succeeded')
  assert.equal(failed.persisted, false)
  assert.equal(failed.canRetryPersist, true)
  assert.equal((await center.list()).warning, true)
  assert.equal((await center.list({ limit: 0 })).unpersisted, 1)
  await rm(fileFor(tasksDir, id), { recursive: true, force: true })
  const retried = await center.retryPersist(id)
  assert.equal(retried.persisted, true)
  assert.equal(retried.task.persisted, undefined)
  assert.equal((await center.list()).warning, false)
  const saved = await readJson(fileFor(tasksDir, id))
  assert.equal(saved.status, 'succeeded')
  assert.equal(saved.result.registered, true)
  assert.equal(workCalls, 1)
  assert.equal(logger.warnings.length, 1)
})

test('a second instance keeps foreign running records during load/trim and still trims its own excess history', async t => {
  const { root, tasksDir, make, meta } = await fixture(t)
  const { center: a } = make()
  const idA = randomUUID()
  const started = hold()
  const release = hold()
  const runningA = a.run({ ...meta, targetVmx: path.join(root, 'running-target.vmx') }, async () => {
    started.resolve()
    await release.promise
    return { ok: true, registered: true }
  }, { requestId: idA })
  await started.promise
  assert.equal((await a.list({ taskId: idA })).tasks[0].status, 'running')
  // Make the live record look oldest so the old in-memory trim would unlink it.
  const live = await readJson(fileFor(tasksDir, idA))
  // Keep the original admission identity. Trim orders records by updatedAt.
  live.updatedAt = 1
  await writeFile(fileFor(tasksDir, idA), JSON.stringify(live))
  const seeded = await seedTerminal(tasksDir, root, 205)

  const { center: b } = make()
  const view = await b.list()
  assert.equal(view.total, 201)
  assert.equal(view.unknown, 1)
  assert.equal(view.running, 0)
  assert.equal(view.warning, false)
  const rowA = view.tasks.find(task => task.id === idA)
  assert.equal(rowA.status, 'unknown')
  assert.equal(rowA.reason, 'interrupted')
  assert.equal((await readJson(fileFor(tasksDir, idA))).status, 'running')
  for (let i = 0; i < 5; i++) {
    assert.equal((await readdir(tasksDir)).includes(seeded[i] + '.json'), false, 'oldest terminal row should be trimmed')
  }
  for (let i = 5; i < 205; i++) {
    assert.equal((await readdir(tasksDir)).includes(seeded[i] + '.json'), true, 'remaining terminal history should be kept')
  }
  const names = await readdir(tasksDir)
  assert.equal(names.length, 201)
  assert.ok(names.includes(idA + '.json'))

  release.resolve()
  await runningA
  const finishedA = (await a.list({ taskId: idA })).tasks[0]
  assert.equal(finishedA.status, 'succeeded')
  assert.equal(finishedA.persisted, undefined)
  const persistedA = await readJson(fileFor(tasksDir, idA))
  assert.equal(persistedA.status, 'succeeded')
  assert.equal(persistedA.result.registered, true)
  // A read-only observer must converge without starting another job to trigger trim.
  const refreshed = await b.list({ taskId: idA })
  assert.equal(refreshed.unknown, 0)
  assert.equal(refreshed.tasks[0].status, 'succeeded')
})

test('trim rechecks the disk running state before unlinking a stale terminal row', async t => {
  const { root, tasksDir, make, meta } = await fixture(t)
  const seeded = await seedTerminal(tasksDir, root, 201)
  const { center } = make()
  assert.equal((await center.list()).total, 200)
  assert.equal((await readdir(tasksDir)).includes(seeded[0] + '.json'), false)
  const stale = seeded[1]
  const raw = await readJson(fileFor(tasksDir, stale))
  raw.status = 'running'
  delete raw.finishedAt
  delete raw.result
  await writeFile(fileFor(tasksDir, stale), JSON.stringify(raw))

  const id = randomUUID()
  await center.run({ ...meta, targetVmx: path.join(root, 'new-target.vmx') }, async () => ({ ok: true, registered: true }), { requestId: id })
  const row = (await center.list({ taskId: id })).tasks[0]
  assert.equal(row.status, 'succeeded')
  assert.equal((await readJson(fileFor(tasksDir, stale))).status, 'running')
  const files = await readdir(tasksDir)
  assert.ok(files.includes(stale + '.json'))
  assert.ok(files.includes(id + '.json'))
  let succeeded = 0
  let active = 0
  for (const name of files) {
    const status = (await readJson(path.join(tasksDir, name))).status
    if (status === 'succeeded') succeeded++
    if (status === 'running') active++
  }
  assert.equal(succeeded, 200)
  assert.equal(active, 1)
  const view = await center.list()
  assert.equal(view.running, 0)
  assert.equal(view.warning, false)
})

test('switching from transfer to cleanup clears the old phase percent, counts and queued disk state', async t => {
  const { tasksDir, make, meta } = await fixture(t)
  const { center, logger } = make()
  const id = randomUUID()
  const atTransfer = hold()
  const releaseTransfer = hold()
  const atCleanup = hold()
  const releaseCleanup = hold()
  const accepted = await center.run(meta, async ({ progress, onPercent }) => {
    progress('transfer', { completed: 3, total: 10, bytes: 300 })
    onPercent(30)
    atTransfer.resolve()
    await releaseTransfer.promise
    progress('cleanup')
    atCleanup.resolve()
    await releaseCleanup.promise
    return { ok: true, registered: true }
  }, { background: true, requestId: id })
  assert.equal(accepted.accepted, true)
  await atTransfer.promise
  const transfer = await until(async () => (await center.list({ taskId: id })).tasks[0],
    row => row?.phase === 'transfer' && row.percent === 30)
  assert.deepEqual(transfer.progress, { completed: 3, total: 10, bytes: 300 })
  assert.equal(transfer.percent, 30)
  assert.equal(transfer.overallPercent, undefined)

  releaseTransfer.resolve()
  await atCleanup.promise
  const cleanup = await until(async () => (await center.list({ taskId: id })).tasks[0], row => row?.phase === 'cleanup')
  assert.equal(cleanup.status, 'running')
  assert.equal('percent' in cleanup, false)
  assert.equal('progress' in cleanup, false)
  assert.equal('overallPercent' in cleanup, false)
  const diskClean = await until(async () => {
    try { return await readJson(fileFor(tasksDir, id)) } catch { return null }
  }, row => row?.phase === 'cleanup')
  assert.equal(diskClean.status, 'running')
  assert.equal('percent' in diskClean, false)
  assert.equal('progress' in diskClean, false)
  assert.equal('overallPercent' in diskClean, false)

  releaseCleanup.resolve()
  const done = await until(async () => (await center.list({ taskId: id })).tasks[0], row => row && row.status !== 'running')
  assert.equal(done.status, 'succeeded')
  assert.equal(done.phase, 'cleanup')
  assert.equal(done.percent, 100)
  assert.equal('progress' in done, false)
  assert.equal('overallPercent' in done, false)
  const diskDone = await readJson(fileFor(tasksDir, id))
  assert.equal(diskDone.status, 'succeeded')
  assert.equal(diskDone.percent, 100)
  assert.equal('progress' in diskDone, false)
  assert.equal(logger.warnings.length, 0)
})

test('percent belongs to the current phase and same-phase counts stay independent', async t => {
  const { make, meta } = await fixture(t)
  const { center } = make()
  const id = randomUUID()
  const atTransfer = hold()
  const releaseTransfer = hold()
  const atCleanup = hold()
  const releaseCleanup = hold()
  const atVerify = hold()
  const releaseVerify = hold()
  await center.run(meta, async ({ progress, onPercent }) => {
    progress('transfer', { completed: 1, total: 4 })
    onPercent(10)
    onPercent(5)
    onPercent(10)
    onPercent(100)
    onPercent(20)
    atTransfer.resolve()
    await releaseTransfer.promise
    progress('cleanup')
    onPercent(15)
    atCleanup.resolve()
    await releaseCleanup.promise
    progress('verify', { completed: 2, total: 3 })
    onPercent(60)
    progress('verify', { completed: 3, total: 3, files: 3 })
    atVerify.resolve()
    await releaseVerify.promise
    return { ok: true, registered: true }
  }, { background: true, requestId: id })
  await atTransfer.promise
  const transfer = await until(async () => (await center.list({ taskId: id })).tasks[0],
    row => row?.phase === 'transfer' && row.percent === 20)
  assert.deepEqual(transfer.progress, { completed: 1, total: 4 })

  releaseTransfer.resolve()
  await atCleanup.promise
  const cleanup = await until(async () => (await center.list({ taskId: id })).tasks[0],
    row => row?.phase === 'cleanup' && row.percent === 15)
  assert.equal('progress' in cleanup, false)

  releaseCleanup.resolve()
  await atVerify.promise
  const verify = await until(async () => (await center.list({ taskId: id })).tasks[0],
    row => row?.phase === 'verify' && row.percent === 60 && row.progress?.files === 3)
  assert.deepEqual(verify.progress, { completed: 3, total: 3, files: 3 })
  assert.equal(verify.overallPercent, undefined)

  releaseVerify.resolve()
  const done = await until(async () => (await center.list({ taskId: id })).tasks[0], row => row && row.status !== 'running')
  assert.equal(done.status, 'succeeded')
  assert.equal(done.phase, 'verify')
  assert.equal(done.percent, 100)
})
