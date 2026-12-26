import { open, readdir, statfs, lstat } from 'node:fs/promises'
import path from 'node:path'
import { parseVmx } from './vmx.js'
import { decodeVmText } from './encoding.js'

// Read only the bounded descriptor area. Never follow extent or parent paths from disk.
async function descriptor(file, size) {
  const fd = await open(file, 'r')
  try {
    const buf = Buffer.alloc(Math.min(size, 65536))
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0)
    const text = buf.subarray(0, bytesRead).toString('latin1')
    const capacity = text.startsWith('KDMV') && bytesRead >= 20 ? Number(buf.readBigUInt64LE(12))
      : [...text.matchAll(/^(?:RW|RDONLY|NOACCESS)\s+(\d+)\s+/gm)].reduce((sum, m) => sum + Number(m[1]), 0)
    const rawParent = /^parentFileNameHint\s*=\s*"([^"]+)"/mi.exec(text)?.[1]
    return {
      capacityBytes: capacity && Number.isSafeInteger(capacity * 512) ? capacity * 512 : undefined,
      parent: rawParent && decodeVmText(Buffer.from(rawParent, 'latin1')).text,
    }
  } finally { await fd.close() }
}

export async function storageInfo(entry, signal) {
  const result = { totalBytes: 0, diskBytes: 0, snapshotBytes: 0, deltaBytes: 0, files: 0, disks: [], snapshots: [], skipped: 0, truncated: false }
  const fs = await statfs(entry.folder).catch(() => null)
  if (fs) result.freeBytes = fs.bavail * fs.bsize
  let visited = 0
  const walk = async (dir, depth) => {
    for (const f of await readdir(dir, { withFileTypes: true })) {
      signal?.throwIfAborted()
      if (++visited > 20000) { result.truncated = true; return }
      const target = path.join(dir, f.name)
      if (f.isSymbolicLink()) { result.skipped++; continue }
      if (f.isDirectory()) {
        if (depth >= 6) result.truncated = true
        else await walk(target, depth + 1).catch(e => { signal?.throwIfAborted(); result.skipped++ })
        continue
      }
      if (!f.isFile()) continue
      const stat = await lstat(target).catch(() => null)
      if (!stat?.isFile()) { result.skipped++; continue }
      const file = path.relative(entry.folder, target)
      result.files++
      result.totalBytes += stat.size
      if (/\.vmdk$/i.test(file)) {
        const delta = /-\d{6}(?:-(?:[sf]\d+|delta|sesparse))?\.vmdk$/i.test(file)
        const extent = /-(?:[sf]\d+|flat|delta|sesparse)\.vmdk$/i.test(file)
        result.diskBytes += stat.size
        if (delta) result.deltaBytes += stat.size
        const meta = extent ? {} : await descriptor(target, stat.size).catch(() => { result.skipped++; return {} })
        result.disks.push({ file, bytes: stat.size, delta, ...meta })
      } else if (/\.(?:vmsn|vmsd)$|-Snapshot\d+\.vmem$/i.test(file)) {
        result.snapshotBytes += stat.size
        if (/\.vmsd$/i.test(file) && stat.size < 2 ** 20) {
          const fd = await open(target, 'r')
          try {
            const { entries } = parseVmx(decodeVmText(await fd.readFile()).text)
            for (const key of Object.keys(entries).filter(k => /^snapshot\d+\.displayName$/i.test(k))) {
              const prefix = key.split('.')[0] + '.'
              const disks = Object.keys(entries).filter(k => k.startsWith(prefix) && /\.disk\d+\.fileName$/i.test(k)).map(k => entries[k])
              result.snapshots.push({ name: entries[key], uid: entries[prefix + 'uid'], parent: entries[prefix + 'parent'], file: entries[prefix + 'filename'], disks })
            }
          } finally { await fd.close() }
        }
      }
    }
  }
  await walk(entry.folder, 0)
  // Delta VMDKs overlap diskBytes. They count only once in totalBytes.
  result.snapshotBytes += result.deltaBytes
  result.attached = entry.disks.filter(d => d.present && d.kind === 'disk').map(d => d.fileName)
  return result
}
