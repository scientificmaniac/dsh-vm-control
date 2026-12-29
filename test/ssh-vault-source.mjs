// Test-only opt-in path, never used by the production plugins.
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const override = process.env.DSH_SSH_VAULT_ROOT
export const vaultRoot = override ? resolve(override) : [
  resolve(root, '..', 'dsh-ssh-vault'),
  resolve(root, '..', 'dsh-ssh-vault-main', 'dsh-ssh-vault-main'),
].find(dir => existsSync(join(dir, 'lib', 'vault-api.js')))
if (override && !existsSync(join(vaultRoot, 'lib', 'vault-api.js'))) {
  throw new Error('DSH_SSH_VAULT_ROOT does not point to an SSH Vault source checkout.')
}
