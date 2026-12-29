// Opt-in smoke check for the fixed manifest helpers, locally, without a VM or login.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { windowsHelper, linuxHelper, parseManifest } from '../lib/guest-transfer.js'

const exec = promisify(execFile)
const windows = process.platform === 'win32'
const families = process.argv.slice(2)
for (const family of families.length ? families : [windows ? 'windows' : 'linux']) {
  const folder = await mkdtemp(path.resolve('.dsh-helper-'))
  try {
    const name = "Demo's 目录"
    const guest = path.join(folder, name)
    const manifest = 'manifest'
    const bash = windows ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '/bin/sh'
    const target = windows && family === 'linux' ? '/' + guest[0].toLowerCase() + guest.slice(2).replaceAll('\\', '/') : guest
    const data = Buffer.from(target).toString('base64')
    const run = async upload => {
      const options = { cwd: folder, timeout: 15000, windowsHide: true }
      if (family === 'windows') await exec('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command', windowsHelper(data, manifest, upload),
      ], options)
      else await exec(bash, ['-c', linuxHelper(data, manifest, upload)], options)
      const rows = parseManifest(await readFile(path.join(folder, manifest)))
      await rm(path.join(folder, manifest))
      return rows
    }
    assert.deepEqual(await run(true), [])
    await assert.rejects(run(true), 'Existing directory must not be overwritten')
    await mkdir(path.join(guest, 'empty'))
    await mkdir(path.join(guest, 'sub'))
    await writeFile(path.join(guest, 'sub', '样例 file.txt'), 'Hello!')
    const rows = await run(false)
    assert.deepEqual(rows.map(r => r.relative).sort(), ['empty', 'sub', 'sub/样例 file.txt'])
    assert.equal(rows.find(r => r.type === 'f').size, 6)
    console.log('OK', family, 'guest helper (local shell)')
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 })
  }
}
