import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
export async function inspect(file) {
  try {
    return await lstat(file)
  } catch (e) {
    if (e.code === 'ENOENT') return undefined
    throw e
  }
}

// A new backup can have identical VMX bytes and the same pathname. Bind each
// deletion marker to the actual backup file rather than just the disk name.
export async function backupGuard(file) {
  const stat = await lstat(file, { bigint: true })
  if (!stat.isFile() || !stat.ino) throw new Error('Cannot identify backup file')
  const generation = [stat.dev, stat.ino, stat.birthtimeNs].join('/')
  const key = createHash('sha256').update(generation).digest('hex').slice(0, 32)
  return file + '.' + key + '.blocked'
}

export async function blockedBackup(file) {
  return !!await inspect(await backupGuard(file))
}

export function inside(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate))
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

export async function requireNewDirectory(dir, inventory) {
  if (!path.isAbsolute(dir) || inside(inventory.trashDir, dir) || await inspect(dir)) {
    throw new Error('Expected a new absolute destination directory outside trash: ' + dir)
  }
  if (!(await inspect(path.dirname(dir)))?.isDirectory()) throw new Error('Destination parent directory is missing or linked')
}

export async function replaceFile(target, data) {
  const original = await inspect(target)
  if (original && !original.isFile()) throw new Error('Refusing to overwrite link or non-file')
  const temp = target + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, data, { flag: 'wx', mode: original?.mode ?? 0o600 })
    await rename(temp, target)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

export async function backupVmx(vmx) {
  const backupPath = vmx + '.dsh-vm-control.bak'
  await replaceFile(backupPath, await readFile(vmx))
  return backupPath
}
