import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, open, readFile, readdir, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { guestMetrics } from '../lib/guest-metrics.js'

const METRICS = '25\n512\n128\n2048\n1024'

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

// The guest filesystem is backed by a real directory. Delayed output is opened by
// full path only when the guest finishes, so a deleted parent really yields
// ENOENT. An already-open handle keeps its unlinked inode and writes to it without
// ever restoring a directory entry.
async function makeGuest(t, family, { holdWrite = false, openBeforeWait = false, busyDirectory = false, raceDeleteFile = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-v150-guest-cleanup-'))
  const calls = []
  const permit = deferred()
  if (!holdWrite) permit.resolve()
  let guestDir
  let guestFile
  let hostDir
  let output
  let scriptStarted
  let finished
  let writeOutcome
  let raced = false
  const started = deferred()
  let guestFinished

  const fake = {
    supports: async () => true,
    releaseWrite: () => permit.resolve(),
    scriptStarted: started.promise,
    get calls() { return calls },
    get output() { return output },
    get hostDir() { return hostDir },
    get guestDir() { return guestDir },
    get guestFile() { return guestFile },
    get writeOutcome() { return writeOutcome },
    get finished() { return guestFinished },
  }

  async function runGuest(opts) {
    let opened
    if (openBeforeWait) opened = await open(output, 'w')
    started.resolve()
    const job = (async () => {
      await permit.promise
      let handle = opened
      try {
        if (!handle) handle = await open(output, 'w')
        await handle.writeFile(METRICS)
        writeOutcome = { written: true, bytes: Buffer.byteLength(METRICS) }
        return writeOutcome
      } catch (error) {
        writeOutcome = { written: false, code: error.code }
        return writeOutcome
      } finally {
        if (handle) await handle.close().catch(() => undefined)
      }
    })()
    guestFinished = job
    return await new Promise(resolve => {
      let settled = false
      let timer
      const finish = result => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const onAbort = () => finish({ ok: false, timedOut: false, aborted: true, category: 'timeout' })
      if (opts.signal?.aborted) return onAbort()
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => finish({ ok: false, timedOut: true, aborted: false, category: 'timeout' }), opts.timeoutMs ?? 60000)
      job.then(outcome => finish(outcome.written
        ? { ok: true, timedOut: false, aborted: false }
        : { ok: false, timedOut: false, aborted: false, category: 'unknown' }))
    })
  }

  async function dispatch(argv, opts) {
    switch (argv[0]) {
      case 'createDirectoryInGuest':
        guestDir = argv[2]
        guestFile = guestDir + (family === 'windows' ? '\\result.txt' : '/result.txt')
        hostDir = path.join(root, 'guest')
        await mkdir(hostDir)
        output = path.join(hostDir, 'result.txt')
        if (busyDirectory) await writeFile(path.join(hostDir, 'busy.tmp'), 'cannot remove yet')
        return { ok: true, timedOut: false, aborted: false }
      case 'runScriptInGuest':
      case 'runProgramInGuest':
        return runGuest(opts)
      case 'CopyFileFromGuestToHost':
        try {
          await writeFile(argv[3], await readFile(output))
          return { ok: true, timedOut: false, aborted: false }
        } catch {
          return { ok: false, timedOut: false, aborted: false, category: 'unknown' }
        }
      case 'deleteFileInGuest':
        if (raceDeleteFile && !raced) {
          raced = true
          await unlink(output).catch(() => undefined)
        }
        try {
          await unlink(output)
          return { ok: true, timedOut: false, aborted: false }
        } catch (error) {
          return { ok: false, timedOut: false, aborted: false, category: error.code === 'ENOENT' ? 'file-not-found' : 'unknown' }
        }
      case 'deleteDirectoryInGuest':
        try {
          await rmdir(hostDir)
          return { ok: true, timedOut: false, aborted: false }
        } catch (error) {
          return { ok: false, timedOut: false, aborted: false, category: error.code === 'ENOTEMPTY' ? 'directory-not-empty' : 'unknown' }
        }
      default:
        throw new Error('Unexpected fake vmrun command: ' + argv[0])
    }
  }

  fake.run = async (argv, opts = {}) => {
    const row = { command: argv[0], argv: [...argv], timeoutMs: opts.timeoutMs, signalAbortedAtStart: opts.signal?.aborted === true }
    calls.push(row)
    row.result = await dispatch(argv, opts)
    return row.result
  }

  t.after(async () => {
    permit.resolve()
    if (guestFinished) await guestFinished
    await rm(root, { recursive: true, force: true })
  })
  return fake
}

for (const family of ['linux', 'windows']) {
  test(`${family}: timeout before the delayed guest write is tombstoned by directory removal`, async t => {
    const guest = await makeGuest(t, family, { holdWrite: true })
    const result = await guestMetrics(guest, { vmx: 'fixture.vmx', guestFamily: family }, { timeoutMs: 70 })
    assert.deepEqual(result, { ok: false, reason: 'unconfirmed', cleaned: true })
    assert.equal(guest.writeOutcome, undefined, 'the guest has not attempted its late write yet')
    assert.equal(guest.calls[0].command, 'createDirectoryInGuest')
    assert.equal(guest.calls[1].command, family === 'windows' ? 'runProgramInGuest' : 'runScriptInGuest')
    assert.equal(guest.calls[1].result.timedOut, true)
    assert.deepEqual(guest.calls.slice(2).map(call => call.command), ['deleteFileInGuest', 'deleteDirectoryInGuest'])
    assert.equal(guest.calls[2].result.ok, false, 'the result file did not exist yet')
    assert.equal(guest.calls[2].signalAbortedAtStart, false)
    assert.equal(guest.calls[3].result.ok, true)
    assert.equal(guest.calls[3].signalAbortedAtStart, false)
    assert.ok(guest.calls[2].timeoutMs > 0 && guest.calls[2].timeoutMs <= 600)
    assert.ok(guest.calls[3].timeoutMs > 0 && guest.calls[3].timeoutMs <= 1200)
    await assert.rejects(stat(guest.hostDir), { code: 'ENOENT' })

    guest.releaseWrite()
    assert.deepEqual(await guest.finished, { written: false, code: 'ENOENT' })
    await assert.rejects(stat(guest.hostDir), { code: 'ENOENT' })
    await assert.rejects(stat(guest.output), { code: 'ENOENT' })
  })

  test(`${family}: external abort does not cancel directory-tombstone cleanup`, async t => {
    const guest = await makeGuest(t, family, { holdWrite: true })
    const controller = new AbortController()
    const pending = guestMetrics(guest, { vmx: 'fixture.vmx', guestFamily: family }, { timeoutMs: 5000, signal: controller.signal })
    await guest.scriptStarted
    controller.abort()
    assert.deepEqual(await pending, { ok: false, reason: 'unconfirmed', cleaned: true })
    assert.equal(guest.calls[1].result.aborted, true)
    const cleanup = guest.calls.slice(2)
    assert.deepEqual(cleanup.map(call => call.command), ['deleteFileInGuest', 'deleteDirectoryInGuest'])
    for (const call of cleanup) assert.equal(call.signalAbortedAtStart, false, 'cleanup uses its own live deadline, not the aborted caller signal')
    assert.equal(cleanup[1].result.ok, true)
    await assert.rejects(stat(guest.hostDir), { code: 'ENOENT' })

    guest.releaseWrite()
    assert.deepEqual(await guest.finished, { written: false, code: 'ENOENT' })
    await assert.rejects(stat(guest.output), { code: 'ENOENT' })
  })
}

// Node 20 on Windows unlinks the open file but cannot remove its parent until the
// handle closes, so this host-backed fixture cannot emulate a Linux guest there.
// Node 22+ and POSIX hosts use the real unlinked-inode behaviour.
test('an already-open guest output remains an unlinked inode and never restores a path', {
  skip: process.platform === 'win32' && Number(process.versions.node.split('.')[0]) < 22
    ? 'Node 20 on Windows cannot remove a directory containing an open, unlinked file'
    : false,
}, async t => {
  const guest = await makeGuest(t, 'linux', { holdWrite: true, openBeforeWait: true })
  const controller = new AbortController()
  const pending = guestMetrics(guest, { vmx: 'fixture.vmx', guestFamily: 'linux' }, { timeoutMs: 5000, signal: controller.signal })
  await guest.scriptStarted
  assert.deepEqual(await readdir(guest.hostDir), ['result.txt'], 'the guest opened result.txt before cancellation')
  controller.abort()
  assert.deepEqual(await pending, { ok: false, reason: 'unconfirmed', cleaned: true })
  await assert.rejects(stat(guest.output), { code: 'ENOENT' })
  await assert.rejects(readdir(guest.hostDir), { code: 'ENOENT' })

  guest.releaseWrite()
  assert.deepEqual(await guest.finished, { written: true, bytes: Buffer.byteLength(METRICS) })
  assert.equal(guest.writeOutcome.written, true, 'the held file descriptor still writes to its unlinked inode')
  await assert.rejects(stat(guest.output), { code: 'ENOENT' })
  await assert.rejects(readdir(guest.hostDir), { code: 'ENOENT' })
})

for (const family of ['linux', 'windows']) {
  test(`${family}: deleteFile ENOENT is harmless when deleting the private directory succeeds`, async t => {
    const guest = await makeGuest(t, family, { raceDeleteFile: true })
    const result = await guestMetrics(guest, { vmx: 'fixture.vmx', guestFamily: family }, { timeoutMs: 5000 })
    assert.equal(result.ok, true)
    assert.equal(result.cleaned, true)
    const cleanup = guest.calls.filter(call => call.command === 'deleteFileInGuest' || call.command === 'deleteDirectoryInGuest')
    assert.deepEqual(cleanup.map(call => call.command), ['deleteFileInGuest', 'deleteDirectoryInGuest'])
    assert.equal(cleanup[0].result.ok, false)
    assert.equal(cleanup[0].result.category, 'file-not-found')
    assert.equal(cleanup[1].result.ok, true)
    await assert.rejects(stat(guest.hostDir), { code: 'ENOENT' })
  })
}

for (const family of ['linux', 'windows']) {
  test(`${family}: failed directory removal reports cleaned false after honest retries`, async t => {
    const guest = await makeGuest(t, family, { busyDirectory: true })
    const result = await guestMetrics(guest, { vmx: 'fixture.vmx', guestFamily: family }, { timeoutMs: 5000 })
    assert.equal(result.ok, true)
    assert.equal(result.cleaned, false)
    const removedFiles = guest.calls.filter(call => call.command === 'deleteFileInGuest')
    const removedDirs = guest.calls.filter(call => call.command === 'deleteDirectoryInGuest')
    assert.equal(removedFiles.length, 4)
    assert.equal(removedDirs.length, 4)
    assert.equal(removedFiles[0].result.ok, true)
    assert.ok(removedFiles.slice(1).every(call => call.result.ok === false))
    for (const call of removedDirs) {
      assert.equal(call.result.ok, false)
      assert.equal(call.result.category, 'directory-not-empty')
    }
    assert.deepEqual(await readdir(guest.hostDir), ['busy.tmp'])
    assert.ok(guest.calls.indexOf(removedDirs[0]) < guest.calls.indexOf(removedFiles[1]), 'each retry deletes the file before trying the directory')
  })
}

test('late guest write still lands when directory cleanup really fails; cleaned false is truthful', async t => {
  const guest = await makeGuest(t, 'linux', { holdWrite: true, busyDirectory: true })
  const result = await guestMetrics(guest, { vmx: 'fixture.vmx', guestFamily: 'linux' }, { timeoutMs: 70 })
  assert.deepEqual(result, { ok: false, reason: 'unconfirmed', cleaned: false })
  assert.equal(guest.writeOutcome, undefined)
  guest.releaseWrite()
  assert.deepEqual(await guest.finished, { written: true, bytes: Buffer.byteLength(METRICS) })
  assert.equal(await readFile(guest.output, 'utf8'), METRICS)
  assert.deepEqual((await readdir(guest.hostDir)).sort(), ['busy.tmp', 'result.txt'])
})
