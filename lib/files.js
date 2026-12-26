import { randomUUID } from 'node:crypto'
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
