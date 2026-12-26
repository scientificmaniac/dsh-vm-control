# Security notes

## Threat model

The plugin runs locally and operates on local VMware virtual machines and their files. It assumes:

- the OS account running DSH is trusted;
- the DSH web server has already authenticated the request and checked its origin, per host policy;
- VMware, `vmrun` and the VM disks all belong to the same user.

It does **not** try to defend against: a local administrator, an attacker who already holds a DSH session, or a tampered VMware installation.

## Settings API

- Routes live under `/vm-control/` and accept POST only.
- Every request first passes the host's `connection.requestRejection` (Host/Origin checks plus browser authentication). When that service is absent (non-web setups) the request is allowed through and the host's own auth layer is the backstop — the same trade-off as the built-in `/api`.
- VM targets resolve against the allowed inventory. Restore and clone require new directories. Transfers and new share paths are restricted to exchangeRoot. Only authorize trusted paths and guests.
- Guest credentials are resolved from configured DSH references. The local process list can expose `-gu/-gp`. Keep secrets out of scripts, keystrokes and variable values. Default audit records include VM paths and outcomes. Use `audit: false` to disable them.
- `register` requires an absolute path, a `.vmx` suffix and an existing file; directories and other extensions are rejected.
- "Open folder" only opens paths the plugin computed itself (VM folder, trash, log folder).
- Permissions are enforced a second time here, so a capability disabled in `permissions` cannot be reached by bypassing the tool layer.

## Passwords

- The plugin stores **no password**. An encrypted VM only carries a `credential_ref` (a DSH credential name); the host credential service resolves the value when needed.
- The password is requested only after `vmrun` reports that the VM is encrypted, and is handed to `vmrun` via `-vp`. VMware offers no other channel, so it is visible in the local process list for that process's lifetime. That exposure cannot be removed inside this plugin; it simply does not occur unless you manage encrypted VMs.
- The diagnostics log redacts anything shaped like `-vp <password>`, `password=...` or `passphrase=...` before writing. That is a guard rail, not a complete DLP.

## Cross-plugin import (dsh-ssh-vault)

- This plugin **never holds the vault key** and never reads or writes ssh-vault's data files. The browser submits to ssh-vault's own `/ssh-vault/save`: same origin, cookies included, the same trust level as saving on its settings page.
- The imported fields are a fixed allow-list (`SSH_VAULT_SAVE_FIELDS` in `lib/ssh-import.js`); `sudoPassword`, `bindAddress`, key uploads and renames are out of scope.
- The SSH password exists only inside that one request: this plugin does not persist it, log it, read the vault back, or reuse the VM encryption password as an SSH password.
- Probing (`POST ssh-vault/list`) is read-only, and the sibling's list is already masked (addresses and users are obfuscated, passwords never returned).
- When the sibling is missing or the request is not trusted, the panel degrades to a copyable command — no permission changes, no new write path.
- The import button follows `permissions.config`; disabling it removes only this write path, leaving power, snapshots and parameters untouched.
- On submit the client immediately clears password/passphrase inputs and scrubs secrets from the in-memory source object after serialization; the outgoing same-origin save request still carries the credential as required by the vault protocol. Changing target or `knownHost`, or unmounting, aborts an older read and clears its form; a late response cannot refill or overwrite the current plan, and a failed reload leaves no stale submittable form. This prevents stale UI state and unnecessary in-memory retention; it does not change the trust boundary that the browser, DSH host or vault can observe this credential in transit.

## Destructive operations

- **Managed disks and invalid backups**: ownership records live in `dataDir/managed-disks`, outside VM folders. `diskDelete` permanently removes disk files. Verify that no unregistered, shared or linked-clone references exist; the plugin can only check its own records and known snapshots. `deleteDisk` renames the default `.bak` and scheduled copies that reference the deleted disk to `.invalid`. This prevents accidental restoration, **not** secure erasure or sanitization: copies may still contain sensitive VMX configuration. Retention never removes these archives; a trusted administrator must dispose of them when no longer needed. If archiving fails, the disk is already gone, so do not blindly retry deletion. `inspectBackups` is read-only. `migrateBackups` requires `restore` and confirmation, archives only indexed old copies that reference missing disks and never deletes `.invalid` files.
- **Backup-generation guards**: before deletion, the plugin writes `.blocked` sidecar markers for default and current scheduled backups that reference the target disk, keyed to a generation derived from device, inode and birth time. Restoration and retention cleanup check the marker, so a new backup rebuilt at the same path does not inherit an older backup's invalidation. If a pre-deletion step fails, the plugin removes only its own markers and attempts to restore the original VMX/previous backup while the original disk identity survives. A crash can conservatively leave a marker or an earlier backup's temporary copy for manual inspection. These markers and `.invalid` archives are neither encryption nor sanitization; a local user or administrator able to modify the VM directory can remove or bypass them, so they prevent accidental restoration only within the plugin's own paths. Crash recovery, rollback and retention filtering are currently covered by offline fault injection, not a guarantee under real VMware failures.
- **Scheduled jobs**: enabling `schedule` permits unattended execution when jobs are due. Cleanup is gated separately by `retention` and only prunes old items recorded in the job's own index after success; it does not recursively delete child snapshots. Backups copy powered-off VMX text only and do not protect VMDK data. `.invalid` archives do not occupy active retention slots and are not pruned automatically. Job configuration, indexes, pending records, failure and cleanup state live under `dataDir/scheduled`; local policy overrides do not rewrite Loader configuration. These files can reveal VM paths, schedules and execution times, and a pending VMX backup is still plaintext, so restrict directory ACLs and volume access. Revoked grants prevent unauthorized writes or cleanup; a caller without `retention` cannot change existing `keep`, so an edit does not silently erase policy. UI hiding/disabling is only mistake prevention; the backend rechecks write, snapshot and retention grants on `manageSchedule`, scheduler ticks and recovery. Scheduling relies on in-process exclusion, persisted markers and later polling for best-effort recovery, not cross-process locks or an exactly-once transaction; inspect uncertain or unavailable cleanup results manually.
- **Guest temporary output**: `guestMetrics` writes a one-shot result under a private random guest directory, then removes the file and directory. Failed guest deletion or external cancellation gets independent, bounded retries; if directory removal cannot be confirmed the result is `cleaned:false` and a temporary directory or file may remain for a trusted administrator to inspect and remove. This reduces metric-output residue; it is not a substitute for guest account isolation, and do not rely on it for sensitive data on untrusted multi-user guests. The Linux script sets `umask 077`; Windows directories/files inherit the temp directory's system and account ACLs.
- **vmrest**: requests go only to the fixed loopback address when `networkAdmin` is enabled and `username` plus `credentialRef` are configured; caller-supplied URLs are not followed. Default HTTP sends Basic-auth credentials in cleartext, so enable it only for a trusted local service. Use `tls:true` for transport protection and ensure the server certificate is trusted. A write that never established a connection returns `not-sent`. A disconnect after connecting, timeout after dispatch, HTTP 202 or 5xx returns `unconfirmed`: the request may already have taken effect, so verify forwarding rules, networks or DHCP bindings before retrying.
- **Windows host-network writes**: `networkConfig` defaults to off; `networkSettings` and `bridgeAdapters` queries are also gated by that scope and by global read-only mode. `configureNetwork` requires administrator rights and `vnetlib64.exe` beside `vmrun`. It saves copies of the original VMware network configuration under `dataDir/network-backups` and checks state before and after writing. Those copies may reveal sensitive topology and should be access-restricted. Writes may interrupt host or guest networking. Only an inverse sequence verified by read-back returns `rolled-back`; timeout, cancellation or an unverifiable outcome returns `unconfirmed` rather than blindly retrying or rolling back. `setBridgeBinding` changes only the VMware bridge binding on the selected physical adapter; a differing read-back returns `unconfirmed`, so check connectivity manually. Never pass untrusted input as an administrator script or adapter identifier.
- **Static reachability**: bind only trusted static IP addresses. A TCP connection proves only that the port on that address accepts connections, not guest identity or Tools health. Host-network writes that the current account cannot perform are never attempted as a fallback.

- Deletion has three semantics; the default moves the folder to the plugin trash. Deleting files requires `permissions.delete: true` **and** `confirm: true`.
- Before moving a VM folder the plugin checks for other `.vmx` files inside it and refuses, so nobody's second VM gets carried along.
- VMX edits require a verified powered-off VM without a suspend image. The original is backed up to `<vmx>.dsh-vm-control.bak`.
- Power actions check the current state first, so "stopping an already stopped VM" does not happen. `hard` cuts power immediately, like pulling the plug, and can corrupt the guest filesystem.

## Reporting

Use the repository's issue template. Do not paste passwords, VM paths or raw logs into a public issue.
