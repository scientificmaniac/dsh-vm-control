<div align="center">

# dsh-vm-control

[简体中文](README.zh-CN.md) | **English**

![dsh-vm-control banner for VMware virtual machine management in DeepSeek Harness](assets/readme-poster.webp)

**VMware VM management for the DeepSeek Harness: power, snapshots, live resource use, network layout and VMX parameters in one place.**

<!-- npm -->
[![npm version](https://img.shields.io/npm/v/dsh-vm-control.svg)](https://www.npmjs.com/package/dsh-vm-control)
[![npm downloads](https://img.shields.io/npm/dm/dsh-vm-control.svg)](https://www.npmjs.com/package/dsh-vm-control)
[![npm license](https://img.shields.io/npm/l/dsh-vm-control.svg)](https://www.npmjs.com/package/dsh-vm-control)
[![node](https://img.shields.io/node/v/dsh-vm-control.svg)](https://nodejs.org/)
[![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

<!-- repo -->
[![tests](https://github.com/scientificmaniac/dsh-vm-control/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/scientificmaniac/dsh-vm-control/actions/workflows/test.yml)
[![GitHub stars](https://img.shields.io/github/stars/scientificmaniac/dsh-vm-control.svg)](https://github.com/scientificmaniac/dsh-vm-control)
[![GitHub issues](https://img.shields.io/github/issues/scientificmaniac/dsh-vm-control.svg)](https://github.com/scientificmaniac/dsh-vm-control/issues)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/scientificmaniac/dsh-vm-control/pulls)

[Changelog](CHANGELOG.md) · [Security](SECURITY.md)

</div>

## Overview

The plugin drives VMware's own `vmrun` (shipped with Workstation / Player / Fusion) and offers three complementary surfaces:

- **Four model-facing tools** — `vm_list`, `vm_power`, `vm_snapshot`, `vm_config`. The agent addresses VMs by name or vmx path.
- **Settings panel** — a compact VM list with status and live resource use or hardware specs. Select a name for NICs and paths and to manage snapshots and configuration, or use the row’s **…** menu for actions. Settings live behind the gear in a separate management page, and each VM’s operations open on their own page where fields appear after choosing a task. CPU and memory configuration offers both sliders and exact inputs within VMware’s official specs. Refresh pauses while the page is hidden.
- **`/vm` command** — inspect state, power and snapshot without going through the model.
- Link a VM to an SSH Vault host, view Tools and connection status and optionally wait after startup. Address changes require a matching host key and confirmation. Vault handles all credentials.

The plugin manages local VMware installations. Offline disk maintenance uses VMware Virtual Disk Manager. Disk format conversion is out of scope.

### Guest OS icons

The VM list and per-VM pages use built-in SVG icons. Hover over an icon to see the system name and VMX `guestOS` ID. Search, filters and grouping use the same names. VMware Tools may have recorded a Linux distribution such as Kali on a VM configured as Debian. The plugin shows both when available, without starting the VM or fetching icons over the network.

See the [guest OS and icon reference (Chinese)](GUEST_OS.zh-CN.md). Check product, version and architecture support in the [Broadcom Compatibility Guide](https://compatibilityguide.broadcom.com/search?program=software).

## Screenshots

The plugin interface is shown with sample VM data.

### Virtual machine list

![Dark-mode virtual machine list showing guest OS icons, power states, and CPU and memory usage](assets/screenshots/vm-list-en.webp)

### Snapshot management

![Debian VM snapshot page showing the current restore point and controls to create, revert, or delete snapshots](assets/screenshots/snapshots-en.webp)

### CPU, memory, and network settings

![Virtual hardware settings with vCPU and memory sliders, exact-value inputs, and the network adapter mode](assets/screenshots/vm-config-en.webp)

## Requirements

| Item | Requirement |
| --- | --- |
| Node | ≥ 20 |
| VMware | Workstation Pro / Workstation / Player / Fusion (all ship `vmrun`) |
| Platform | Windows, macOS, Linux |
| Access | The DSH account must be able to read/write the VM folders; GUI starts need an interactive desktop session |

`vmrun` discovery order: explicit `vmrunPath` → `VMRUN_PATH` → Windows registry (`HKLM\SOFTWARE\...\VMware Workstation|Player`) → common install dirs → `PATH`. When nothing is found, both the tools and the settings page say what to install or which field to set instead of surfacing an `ENOENT`.

## Install

```bash
dsh plugin --profile desktop install dsh-vm-control
# or, inside the checkout
dsh plugin --profile desktop install .
```

**Restart DSH afterwards** — host-side tools and routes are loaded at startup.

## Quick start

1. Open **Settings → VMware VMs**.
2. Open the gear in the upper right and add your VM folder under **Search roots** (for example `E:\Virtual Machines`). Existing `*.vmx` files and new VMs appear automatically. Use **Add VM** for individual files.
3. Use **Start**, **Stop** or **Resume** on the row. Stop asks for confirmation and uses soft shutdown. Select a name to manage snapshots and configuration or open **Power options** for other startup and shutdown modes.
4. In the conversation, ask "start Kali and tell me how much memory it uses" — the model calls `vm_power` then `vm_list`.

## Creation, migration and maintenance

Enable only the Loader permissions you need. `permissions.provision`, `permissions.ovf` and `permissions.logs` default to false. Use absolute host paths and new destination directories under existing parents.

- **Create VM** from the Add panel. Pick an x64 OS, optional local ISO, CPU layout, memory, disk and network. Set `vdiskmanagerPath` if automatic discovery fails. The plugin registers a hardware version 20 EFI VM with a sparse disk. Boot and install the OS separately.
- **Windows 11** templates require 2 vCPUs, 4096 MB RAM and 64 GB disk at minimum and enable Secure Boot. Configure encryption and TPM 2.0 in VMware and check [processor and other requirements](https://learn.microsoft.com/en-us/windows/whats-new/windows-11-requirements). vTPM is read-only. Hidden properties remain unknown.
- **OVF/OVA** uses the [official OVF Tool](https://developer.broadcom.com/tools/open-virtualization-format-ovf-tool/latest/) or `ovftoolPath`. Import a local single-VM package from Add. Keep OVF companion files together. Export a stopped VM from its actions. Export excludes ISO images and rejects encrypted or TPM-equipped VMs. Inspect any partial output before retrying in a new directory.
- **Snapshots** show a tree and a branch deletion preview. Refresh after tree changes. Revert first creates and checks a retained recovery snapshot and stops if verification fails. Use `protect:false` only to explicitly waive protection.
- **Guest operations** use a per-VM DSH credential reference and username in Configuration (`config`), with options to inherit `guestCredentials` or disable access. Tools health checks skip authentication. Directory transfers require `guestExec`, `transfer`, `exchangeRoot`, Windows PowerShell or GNU find on Linux and a new destination. Limits are 2048 entries, 32 levels and 4 GiB. Interrupted transfers can leave partial output.
- **Hardware** supports sockets × cores per socket, plus NIC model and Secure Boot under `devices`. Before batch start, clone, expansion and disk or VM creation, settings estimate free RAM and volume space as applicable. Sparse disks use logical capacity and expansion uses the increase. Estimates do not reserve space or affect slider ranges.
- **Power** shows confirmed in green, executed without verified state in blue, unknown in orange and failed in red. Refresh before retrying. Per-VM log filtering and export use a redacted tail of up to 512 KiB and 1500 lines. With auditing enabled, the view highlights the last failed operation and one minute on either side.

Use `vm_config` actions `createVm`, `importOvf`, `exportOvf`, `toolsHealth`, `uploadDirectory`, `downloadDirectory` and `vmLogs`. See `/vm help` for arguments.

## Tools

In the tested DSH Desktop 0.4.1-alpha.1 profile, the default `ptc` preset exposes `run_code`. For example, use `inspect(await tools.vm_config({ action: "tasks" }))`. The `standard` and `minimal` presets list the four tools directly. The `chat` preset omits them. Subagents inherit applicable tool restrictions. Host approval, read-only sessions and plugin permissions apply independently of `confirm: true`.

A background receipt with `accepted: true` means the task was admitted. Query `vm_config` with `action: "tasks"` and the returned `task.id` as `taskId`. Only `succeeded` confirms completion. Chat cards follow receipt status. Cancellation in the task center requests an interruption and leaves prior changes in place. Check VMware and the destination before resubmitting if the result is `unknown`, marked `VM_UNCONFIRMED` or unavailable.

| Tool | Purpose | Typical phrasing |
| --- | --- | --- |
| `vm_list` | State, spec, live resource use, NICs, path; `vm=` for one VM | "which VMs are running" |
| `vm_power` | `start` / `stop` / `suspend` / `pause` / `unpause` / `reset` / `status` / `wait-ready` | "shut CentOS 7 down" |
| `vm_snapshot` | `list` / `create` / `revert` / `delete` | "snapshot Ubuntu before the upgrade" |
| `vm_config` | `list` / `show` / `set` / `networks` / `ssh` / `register` / `unregister` / `delete` plus the extended actions below | "give Kali 4 vCPUs" |

Conventions:

- **State is checked before acting.** `vm_power` refuses a nonsensical transition with an explanation instead of letting vmrun return `The virtual machine is not powered on`.
- **Actions are confirmed.** A successful `vmrun start` only means the command was accepted; the tool waits for the state to actually change and otherwise reports "issued but unconfirmed" rather than claiming success. An unconfirmed result means "no result was seen", not "the operation failed" — read the state again instead of resending. `timeoutMs` is the total budget for the whole call (vmrun plus the confirmation that follows), not a separate timer for each.
- **A timeout is not a failure.** Killing vmrun on timeout only means it did not return in time; the start request had already reached VMware. The tool therefore does not report failure — it reads the real state and concludes from that, saying so in the output. Only an explicit vmrun error (a missing vmx, say) counts as failure.
- **Prefer a headless start.** `gui: true` waits for the VMware window, is markedly slower and needs a desktop session; use the default `nogui` for scripted work and open the VMware window separately when someone needs to watch. GUI starts therefore get their own 60 s default timeout.
- **Two strengths.** `stop` / `suspend` / `reset` default to `soft` (ask the guest, needs VMware Tools); `hard` cuts power.
- **Encrypted VMs** use `credential_ref` (a DSH credential name). Only the reference is stored, and the password is fetched only when VMware reports that the VM is encrypted.
- **Three deletion semantics.** `keep_files` (drop the entry), default (move the folder into the plugin trash), `purge` (`vmrun deleteVM`, files included — needs `confirm` and `permissions.delete`).

## `/vm` command

```
/vm                                   list every VM
/vm Kali Linux status                 detail for one VM (with snapshots)
/vm Kali Linux start                  power on (also stop / suspend / pause / resume / reset)
/vm Kali Linux snapshots              list snapshots
/vm Kali Linux snap before-upgrade    create a snapshot
/vm Kali Linux delete confirm         move into the plugin trash (needs permissions.delete)
```

## dsh-ssh-vault integration

Enable both plugins in DSH. Open VM details or **… → SSH connection**. Choose an existing host and confirm, or select **Create and link** to use the SSH Vault editor. Duplicate aliases, including case variants, cannot overwrite a record. Legacy import hints require manual selection. Change or remove a link without deleting either account.

The list shows the alias, SSH results from the past minute and VMware Tools status. Tools samples are cached for about 30 seconds. Refresh never initiates SSH. Normal Start is unchanged. **Start and check SSH** and **Wait and check SSH** wait up to two minutes. Cancel stops the check and leaves VM power unchanged. Diagnostics check service availability and host identity. Login success is established in the terminal.

Checks require a running VM confirmed by `vmrun list`. The single literal IP in `staticIps` for that VMX takes precedence over the current VMware Tools address. Without either, checks stop. There is no fallback to the old endpoint, other devices or other ports. Only direct routes are supported. Enable `localTerminal: true` in Vault to open a confirmed interactive terminal on the Windows desktop running DSH.

First trust is available only for an unchanged endpoint. Verify the SHA256 fingerprint independently on the VM console. After a DHCP change, review both addresses, port and identity. Only a matching old key without conflicts allows migration. Approval expires after two minutes and works once. Vault rechecks the VM, address source, fingerprint and record revision. It keeps the old pin, adds the matching key and clears the previous endpoint’s remote folder mappings, sync baselines and probe cache. Different keys, missing old trust, occupied targets and pending key rotation block migration.

Vault keeps a unique link ID in its own encrypted host record with a normalized VMX path digest and a VM UUID digest when available. Display names, aliases and IPs may change. A different UUID requires review. Unlink before moving the VMX. Recreating an alias or restoring a backup does not restore a link. Manually editing the host, port or jump requires confirmation to detach.

Both plugins use the `vmControlSsh` and `sshVaultVmEditor` Cordis services in the same DSH instance. `POST /vm-control/sshTools` reads Tools status only. `POST /ssh-vault/vmLinks` lists, views, links, unlinks, checks, trusts, updates and connects without accepting credentials or a network destination. Vault’s editor uses `POST /ssh-vault/vmCreate` for create-and-link only. Writes require host authorization, writable VM access, `permissions.config` and confirmation. Starting requires `permissions.power`. Unlock a locked vault first. If Vault is missing, outdated or disabled via `vmControl: false`, command copying and VM controls remain available.

Set `DSH_SSH_VAULT_ROOT` to the SSH Vault checkout and run `npm test`. `test/ssh-lifecycle.mjs` uses temporary VMX and vault files with simulated vmrun, key exchange and terminal launch. Cross-repository cases skip if the other checkout is absent. For live verification, exercise startup, cancellation, independent host-key comparison, DHCP changes and unlinking.

## Troubleshooting and backup handling

### The VM started but Tools is unavailable

1. For SSH work, check `vm_power` with `action=status`. If the VM is stopped and startup is authorized, use `{"vm":"CentOS 7","action":"start","gui":false}` without a stage. For a running VM, proceed directly to the SSH check. Power and VMX queries work without a guest IP.
2. When starting with a stage, `confirmed: true` and `to: "running"` confirm power even if the requested readiness check fails. The tool error preserves that distinction. A standalone wait with `reached: "running"` observed the VM running during polling. Do not repeat start on `waitingFor: "tools"`. An explicit Tools version error ends a wait early with `reason: "tools-outdated"` only when no static probe can still succeed.
3. If you have an authorized, verified SSH Vault host, use its saved alias with `ssh_probe` and run any necessary read-only checks with `ssh_run`. With `staticIps`, `stage: "port"` tests TCP connectivity alone. It cannot confirm an SSH login or Tools health.
4. Call `vm_config` with `{"vm":"CentOS 7","action":"toolsHealth"}` to check `health`, `readOnly` and effective plugin permissions without logging in. Root SSH access grants no plugin permissions. Check read-only policies first. Authorized Loader changes require a DSH restart.

| Guest operation | Required plugin permission |
| --- | --- |
| `listProcessesInGuest` | `permissions.guest` |
| `guestMetrics` | `permissions.guestExec` |
| `captureScreen` | `permissions.capture` |

**Container tests on shared VMs**  An image pull timeout does not justify a shutdown or `dockerd` restart. Preserve existing services. Verify the source and digest before importing an image offline. Clean up only resources created for this task and unused by others. Check Node, npm, pnpm and Corepack inside the selected Playwright image. Install missing project versions in an isolated container. The image used in the reported CentOS 7 run lacked pnpm and Corepack. Other tags may differ.

### Networking, waits and backups

- A vmrest write that could not establish a connection returns `ok:false`, `reason:"not-sent"`, `sent:false` (for example `code:"ECONNREFUSED"`). Check the service, port and TLS settings; HTTP 4xx responses are errors. A disconnect after connecting, timeout after dispatch, HTTP 202 or 5xx leaves the write `unconfirmed`: it may have taken effect, so verify the network, forwarding rule or DHCP binding before retrying.
- Check `ok` and `reached` first on a readiness result, then `waitingFor` on timeout. With `staticIps`, `port` in `auto` / `static` mode probes only the static address and does not fall back to Tools; `ip` / `guest` in `auto` mode do fall back; `tools` never probes static TCP. See the readiness matrix below. Allow extra time for cold boots via `timeoutMs`, or `readyTimeoutMs` when passed to `start`.
- After `deleteDisk`, both the default `.bak` and this VM's **scheduled backups** are checked: copies that reference the deleted disk are renamed to unique `.invalid` archives. The result reports `backupStatus:"invalidated"` and `backupPath`. Until a new usable backup exists, the latest invalid archive remains available for read-only inspection. Recreating the same filename does not allow restoration. If archiving returns `archive-failed`, the disk has already been deleted; review the remaining backup so you do not delete it again. Older missing-disk backups are not rewritten automatically: preview them with `inspectBackups`, then explicitly archive them with `migrateBackups confirm=true`. Never restore them manually. Deleting the archived files remains your decision.

## Settings interaction and hardware specs in 1.6

- **Three navigation levels stay separate.** Rows keep only state, specs or live usage and the currently available primary action (Start / Stop / Resume); Filters, Select and sorting expand on demand. The gear opens a dedicated management page for version and permissions, search roots, diagnostics, port forwarding, trash and audit, instead of unfolding beside the VM list. The GitHub and npm buttons at the bottom open the repository and package page.
- **Pick a task first, then fill in its fields.** The row’s **…** menu holds common actions and **More actions**. **More actions** is a separate page where actions can be browsed by category or searched; a task’s fields appear only after it is selected. For example `wait-ready` starts with just the stage selector and shows the port field only for `port`, with no unrelated fields for `running`; `manageSchedule` shows interval, retention and missed-policy fields only for `save`. Switching actions clears the previous inputs and result, and leaving with unsaved changes to a confirm-style action or to search roots asks first.
- **Only changed fields are submitted.** The configuration panel diffs against the values shown when it opened, so editing a note alone does not resubmit CPU, memory or NIC settings, and a tag list that differs only in commas or spacing is not a change. A successful save shows the message returned by the backend.
- **CPU and memory follow official specs.** The configuration panel offers side-by-side vCPU and memory sliders, each paired with an exact number input; the memory field also shows the GiB equivalent. Ranges follow VMware’s official single-VM specification: whole vCPUs from 1 to 32, and memory from 4 to 131072 MB (4 MB–128 GB, in 4 MB steps). Memory slider stops use common sizes (4 MB, 256 MB, 512 MB, 1 GB, 2 GB, 3 GB, 4 GB and upward to 128 GB); exact values go in the number input. The settings page, `vm_config` descriptions and backend validation share these limits. Slider ranges are fixed to the official specs and neither read nor display host resources; whether the host can actually back a configuration is left to VMware when saving.

## Scheduling, backup and guest safety in 1.5

- **Scheduled jobs can now be operated and adjusted safely.** The new `manageSchedule` action (gated by `permissions.schedule`) supports `save` / `pause` / `resume` / `run` / `remove` / `reset`, both in settings and the operations panel. `schedules` now reports whether local policy overrides the configured job, why it is disabled (paused, read-only or missing permission), running and recovery state, next due/retry time, last success and failure category, consecutive failures, missed periods, independent retention-cleanup state and the latest 20 attempts (limited fields only, never raw error text). Timestamps remain Unix milliseconds and the UI formats them in local time.
- **Local overrides never rewrite Loader configuration.** Save, pause, resume, remove and reset atomically update `<dataDir>/scheduled/overrides.json`; `reset` removes the local override and restores the configured source. Pausing or removing a job does not delete existing snapshots, backups or archives. `intervalMinutes` is 1–525600; `keep` is 1–10000 and omitted means no automatic pruning; `missedPolicy` defaults to `once` (combine missed periods into one catch-up) and accepts `skip`. Without `snapshot` permission, snapshot `save` / `resume` / `run` / `reset` are disabled in the UI and rejected by the backend, while `pause` / `remove` remain available to stop a job. Without `retention`, `keep` is trimmed from the view; saving other fields preserves the existing `keep`, but that caller cannot perform retention cleanup.
- **The scheduler advances from persisted state and does not report failure as success.** While DSH is running it checks about once a minute and once immediately on mount; nothing runs while DSH is stopped. It persists a pending ID before creating anything and publishes the job index only after completion. After an interruption, later checks first reconcile the actual snapshot name or scheduled VMX bytes before deciding whether to record or retry. Failures retain a fixed category and capped backoff (`min(interval, 5 minutes)`); `interrupted` awaits the next check. `skip` cannot bypass reconciliation while an operation is pending or awaiting retry. `run` starts now and applies retention; an early manual run does not consume a future slot. Retention cleanup has separate persisted state and retries, survives creation failures, and prunes only old records owned by that job, never manual snapshots or unknown files. Old `.bak.invalid` archives consume no usable slot and are never auto-pruned. These semantics are verified with offline loopback, simulated `vmrun`, clock and fault injection; full crash/restart timing has not been replicated on real VMware for 1.5.
- **Old VMX backups cannot come back to life around disk deletion.** For the default backup and current scheduled copies that reference the disk being deleted, `deleteDisk` writes a `.blocked` guard bound to the physical backup generation before `unlink`. A new backup created at the same path with identical bytes is a new generation and ignores the stale guard. If a VMX edit or guard preparation fails before deletion, the plugin removes only this attempt's guards and restores the original VMX/previous backup while the original disk identity survives; once deletion has happened, invalidation/archiving semantics apply. Successful archiving clears the marker; `.invalid` archives remain inspectable but non-restorable. These guards are conservative plugin defenses, not filesystem ACLs, encryption or secure erasure; a crash can leave markers or archives that require manual inspection.
- **Snapshot notes follow the snapshots that actually disappear.** Recreating a name with a note updates the note and timestamp; recreating it without a note clears the stale note so an old description is not attached to a new snapshot, while creating another unnamed snapshot leaves existing notes alone. Single deletion clears that name. Recursive child deletion first reads and validates a unique target in the real snapshot tree, then clears only notes for names that disappeared with that subtree and are not reused by a surviving branch. A missing/ambiguous tree or failed deletion preserves the previous notes.
- **Guest metrics clean up private output by removing the file and then its directory.** Every collection creates a fresh random directory under `/tmp` on Linux or `%TEMP%` on Windows and removes both local and guest artifacts; the Linux script sets `umask 077`. After a collection timeout or external cancellation, cleanup gets its own roughly three-second budget, removes the file again and retries directory removal. Only successful directory removal reports `cleaned:true`; an unconfirmed result is `cleaned:false`, and the local temporary directory is always removed. A leftover guest directory requires manual inspection: `cleaned:false` does not mean nothing remains.
- **Historical 1.5 behavior · SSH import and schedule panels cannot be overwritten by stale work.** The SSH panel keys a plan by VM identity and `knownHost`: switching target or unmounting aborts the old request, discards the old plan and unsaved input, and late responses cannot overwrite the current target. A failed reload leaves no stale submittable form. Saving immediately clears password or key-passphrase input and scrubs secrets from the in-memory source object after the request body has been serialized; the outgoing same-origin save request still carries that credential as required by the vault protocol. Neither success, a business rejection nor a network error restores input, and switching auth method clears entered secrets too. After selecting `schedules`, the operations panel polls serially every seven seconds; changing VM or unmounting aborts the request and clears the timer. Without `snapshot` permission, the status card hides Run now and the advanced form disables related writes; the server enforces the same rule independently.

## New in 1.3

- `/vm Ubuntu createDisk {"device":"scsi0:1","diskName":"data.vmdk","capacityGB":1,"confirm":true}` uses the `disk` permission and vdiskmanager to create an unformatted, single-file sparse VMDK. `capacityGB` is 1–65536; `diskAdapter` defaults to lsilogic and also accepts buslogic or ide. Choose a free controller slot. `media detach` needs `devices`, clears the whole slot and preserves the file. Permanent `deleteDisk` requires `diskDelete`, the original device, exact filename and confirmation. Only disks this plugin created for this VM with a matching identity qualify; ownership records live in `dataDir/managed-disks`, outside the VM folder. Verify external, unregistered and linked-clone references first. Missing disks block VMX restoration.
- **Disk-deletion backup protection**: the default `.bak` written before deletion and scheduled copies still referencing the deleted disk are renamed to `.invalid` archives. Their bytes are preserved, but the plugin refuses to restore them. `inspectBackups` is a read-only overview of default and scheduled copies with `missingDisks`, `invalidated` and `restorable`; it does not need `restore`, is always allowed and changes nothing. `migrateBackups confirm=true` requires `restore` and archives only old indexed copies that reference missing disks; it never deletes `.invalid` files. Renaming is not a secure erase: copies may still contain sensitive VMX data and need manual cleanup when no longer needed.
- Set `staticIps` to a map of absolute VMX paths to literal IP addresses. Readiness `stage` accepts `running`, `tools`, `ip`, `port` and `guest`. `ipMode` defaults to `auto`; `tools` uses only VMware Tools, while `static` requires a configured static address and uses only that address. Only `ip`, `port` and `guest` resolve an address.

| Stage | `ipMode:auto` (default) | `ipMode:tools` | `ipMode:static` |
| --- | --- | --- | --- |
| `running` | VM is running | same | same |
| `tools` | Tools is running, or reported installed with a valid guest IP; never probes static TCP | same | same |
| `ip` | With a static binding, probe its TCP first; on failure fall back to Tools for a valid IP | Ignore static bindings; obtain the IP through Tools | Require a static binding; only a reachable static TCP succeeds, with no fallback |
| `port` | With a static binding, probe only that TCP; no Tools check and no fallback. Without one, connect to the Tools IP | Ignore static bindings; connect to the Tools IP | Require a static binding; only a reachable static TCP succeeds, with no fallback |
| `guest` | With a static binding, probe its TCP first; on failure fall back to Tools (running, or installed with a valid IP) | Tools only | Require a static binding; only a reachable static TCP succeeds, with no fallback |

  TCP probes use `port` (default 22). `ipSource=static` / `readyVia=tcp` only proves the configured address accepts the port connection; it does not verify guest identity or Tools health. A `port` stage using `auto` with a static binding does not fall back to Tools; raise `timeoutMs` for slow boots or use a suitable mode deliberately. On timeout, inspect `ok` and `reached`: a port wait that obtained a Tools IP but never reached TCP may report `reached:"ip"`, `waitingFor:"port"` and still carry `readyVia:"tools"` from obtaining the address. Standalone `wait-ready` with `ipMode:static` fails at probe time when no static binding exists; `start` rejects it before powering on. SSH import prefers a manually entered address, then the static address.
- Set `permissions.schedule` and configure `schedules` with objects containing an absolute VMX path in `vm`, `kind` (snapshot or backup), `intervalMinutes` and `keep`. The first check runs at startup, then every minute. Snapshot jobs also need `permissions.snapshot`. Backup jobs copy only powered-off VMX files, never disk contents. Explicitly enable `permissions.retention` to prune recorded items down to `keep` after success; child snapshots are not deleted recursively. `schedules` lists IDs for `backup` and `restoreBackup` using `backupId`; without an ID the last-edited `.bak` is used. Scheduled copies archived as `.invalid` are no longer eligible backups, do not occupy effective `keep` slots and are not removed by retention. See the [configuration example](README.zh-CN.md#13-新增操作).
- **vmrest**: with an existing trusted local service, set `permissions.networkAdmin` and `vmrest` with `username`, `credentialRef`, optional `port` (8697) and `tls` (false). Only 127.0.0.1 is used. Default HTTP sends Basic credentials in cleartext, so enable only for a trusted local service; `tls:true` uses HTTPS with certificate verification. `createNetwork` accepts `network` and `networkType` (nat or hostOnly). `dhcpBindings`, `setDhcpBinding` and `deleteDhcpBinding` use the network, MAC for changes and guestIp for assignment. Writes need `confirm:true`. The plugin neither starts the service nor elevates.
- `portforwards`, `setPortForwarding` and `deletePortForwarding` use vmrun by default. Passing `natBackend:"vmrest"` for a call uses the configured local REST service and requires `networkAdmin` (not `network`). Results distinguish `not-sent` from `unconfirmed` as described above. For errors on the vmrun backend, check administrator rights, the NAT service and port conflicts.
- **Windows host network settings, without vmrest**: all four actions below belong to `permissions.networkConfig`, which defaults to off and is also unavailable when top-level `readOnly:true`; this includes both read-only queries. Non-Windows platforms are rejected.

| Action | Inputs | Effect |
| --- | --- | --- |
| `networkSettings` | `network` | Read VMware's configuration for that VMnet and return validated NAT / DHCP `settings` |
| `bridgeAdapters` | none | List physical adapter GUIDs, names and `vmware_bridge` binding `enabled` state |
| `configureNetwork` | `network`, `confirm:true`, optional `subnet`, `mask`, `hostIp`, `gateway`, `dhcpStart`, `dhcpEnd` | Change NAT / hostOnly settings for a single DHCP range. A no-op returns `changed:false` without elevation; a change requires administrator rights |
| `setBridgeBinding` | `adapterId` (physical GUID), `enabled`, `confirm:true` | Toggle only the VMware bridge protocol binding on that adapter, read it back and return `adapters` |

  `configureNetwork` requires Windows administrator rights and `vnetlib64.exe` beside `vmrun`; without elevation it returns a clear error. Before writing, it saves the original VMware configuration files plus `settings.json` under `dataDir/network-backups/VMnetN-*`, and refuses to write if another process changed them after inspection. Success returns `settings` and `backupPath`. On an explicit failure it attempts the inverse edits: only a verified read-back returns `reason:"rolled-back"`; timeout, cancellation or an unverified result returns `reason:"unconfirmed"` (possibly with `rolledBack:false`, `failedStep`) rather than blindly rolling back. Confirm no other VMware network operation is running. Changing a VMnet or bridge binding can interrupt guest or host connectivity; inspect first and keep the returned backup directory. `setBridgeBinding` returns `ok:false`, `reason:"unconfirmed"`, `adapterId` when read-back differs; check the physical adapter manually. The native `networkEditor` remains available for VMware's own network editing.
- `CreateTempfileInGuest` needs `guestWrite`. `downloadPhotonVM` requires `download` and a new directory. Run `npm run test:disk-live` for an isolated, temporary offline Workstation VM test.

## Extended operations in 1.2

Open the gear for version information, permissions, search roots, diagnostics, port forwarding, trash and audit. Choose **… → More actions** on a VM for a separate actions page, browsable by category or search, where the fields appear after picking a task. Use **Filters** to filter, sort or group the list and **Select** to confirm a batch start, soft stop or snapshot. The GitHub and npm buttons at the bottom open the repository and package page. Run `/vm help` for the action and parameter list. Extended actions share names across `vm_config`, POST routes and commands. Changes require `confirm: true`.

```text
/vm "Kali Linux" wait-ready port 22
/vm Ubuntu storage
/vm Ubuntu backup
/vm networks
/vm portforwards VMnet8
/vm trash
```

Use `vm_power` with `action=wait-ready` or pass `stage` and `ipMode` on start. Stages are running, tools, ip, port and guest; modes are auto, tools and static (see the readiness matrix in 1.3). Default polling is 2500 ms for up to 240 s. Set timeoutMs for a standalone wait or readyTimeoutMs after start. Check the VM before retrying an unconfirmed action.

Extended permissions default to false. Enable only the ones needed under `permissions`. The scopes are `network` (vmrun NAT forwarding), `hostNetwork` (launch the native editor), `networkAdmin` (local vmrest network/DHCP actions and vmrest NAT forwarding), `networkConfig` (Windows host network queries and changes), `download`, `restore` (trash / VMX restore and `migrateBackups`), `clone`, `devices` (including detach by `media`), `capture`, `maintenance`, `disk`, `diskDelete`, `shares`, `variables`, `guest`, `guestExec`, `guestWrite` (including `CreateTempfileInGuest`), `guestControl` and `transfer`. Separate toggles `schedule` (automated jobs; snapshot jobs also need `snapshot`) and `retention` (prune this job's old records after success) are false by default. `inspectBackups` is read-only and always available. Set top-level `readOnly`, `allowVms` or `readOnlyVms` for VM access; a read-only instance also disables `networkConfig` queries. Both lists use absolute VMX paths. An empty allowlist hides all VMs.

Map absolute VMX paths to `{ username, credentialRef }` under `guestCredentials`. Guest operations need running VMware Tools. Guest credentials may be visible in the process list. Configure a dedicated `exchangeRoot` for new shares and transfers. Screenshots go to dataDir/screenshots. Back up disks before maintenance and avoid linked or shared disks. Old trash entries need a new destination directory on the same volume. Cross-volume trash stores files under `.dsh-vm-control-trash` alongside the original VM folder.

Default retention is 500 audit events and 5000 host samples. Set `audit: false` or `collectMetrics: false` to disable these independently. List refreshes collect samples. Optional background sampling uses `sampleIntervalMs` of at least 5000. `cpuAlert` defaults to 90 and `rssAlertMB` to 8192. Storage uses file lengths and snapshot estimates include delta disks.

## Permissions

The base permissions are listed below. Every new scope defaults to off.

| Scope | Default | Covers |
| --- | --- | --- |
| `power` | `true` | start, stop, suspend, pause, unpause, reset |
| `snapshot` | `true` | create / revert / delete snapshots (listing is always allowed) |
| `config` | `true` | VMX rewrites, register / unregister |
| `delete` | **`false`** | All three `delete` modes. `unregister` uses `config`. |

A disabled capability is refused **twice**: once in the tool layer and once in the settings API. Gating only one of them would leave the other as a bypass. The refusal message says it is a plugin configuration, not a VMware rejection.

```yaml
- id: vm-control
  name: 'dsh-vm-control'
  config:
    permissions:
      delete: false      # set true and restart DSH when you need purge
```

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `dataDir` | `%DSH_HOME%/vm-control` | Plugin data (`vms.json`, logs, trash) |
| `searchRoots` | platform VMware folders | Written on first run; the settings page then owns the list |
| `scanDepth` | `3` | Scan depth; deeper VMs must be added individually or the value raised |
| `vmrunPath` | auto-discovered | Absolute path to `vmrun` |
| `vmType` | `auto` | `ws` / `player` / `fusion` / `auto` (auto tries each) |
| `vmrunTimeoutMs` | `90000` | Default timeout per vmrun call |
| `timeoutMs` | per action | Total budget for a whole power call (vmrun plus confirmation); GUI starts default to 60 s |
| `permissions` | see above | Base and extended capabilities |
| `collectMetrics` | `true` | Sample host-side CPU/memory use |
| `logging` | `false` | `true` or `{ enabled, dir, maxBytes }`; controls diagnostics independently of audit history |
| `staticIps` | unset | Map of absolute VMX paths to literal IP addresses for static readiness probes and SSH-import suggestions; does not verify ownership of the address |
| `schedules` | `[]` | Scheduled jobs with absolute `vm`, `kind` (`backup` / `snapshot`), `intervalMinutes`, optional `keep` (1–10000) and `missedPolicy` (`once` default / `skip`); active when `permissions.schedule` is enabled. Changes from settings or `manageSchedule` are stored as local overrides in `<dataDir>/scheduled/overrides.json` and do not rewrite the configured source |
| `vmrest` | unset | `{ port, username, credentialRef, tls }` for the local REST service; `tls` defaults to false; DHCP queries and writes also require `permissions.networkAdmin` |
| `audit`, `sampleIntervalMs`, `cpuAlert`, `rssAlertMB` | `true`, background sampling off, `90`, `8192` | Audit and host-sampling controls and thresholds; `audit:false` disables audit, `collectMetrics:false` disables sampling |
| `readOnly`, `allowVms`, `readOnlyVms` | `false`, unrestricted, `[]` | Global read-only mode (also disables `networkConfig` queries); allowlist and read-only VM list use absolute VMX paths; an empty allowlist hides all VMs |

## How state and resources are determined

This decides whether the numbers on screen can be trusted:

- **Running state comes from `vmrun list`.** It also counts paused VMs as running, so "paused" is remembered by the plugin (written after a `pause`). A VM paused from the VMware window shows as running — a known difference that has no command-line equivalent.
- **Leftover `.vmx.lck` directories are not evidence.** VMware does not clean them up after a crash or a hard power-off; an earlier implementation trusted them and reported seven powered-off VMs as running. The file heuristic is now only used when `vmrun list` fails.
- **Suspended** is detected by the `.vmss` image: a suspend is a power-off plus a memory image, so `vmrun list` omits it. Note that VMware names it `<name>-<hash>.vmss` (for example `CentOS 7-b846c30e.vmss`); the hash is generated by VMware and never written into the vmx, so the folder is scanned by prefix rather than by building a fixed file name.
- **Resource use comes from host processes.** Each running VM has a `vmware-vmx` process whose command line names the vmx it serves, so the process → VM mapping is exact. Windows gets CPU %, working set, private bytes, threads and IO from one PowerShell call; macOS and Linux use `ps` for CPU and RSS. Linux can also use `/proc` for threads and IO rates.
- **Network layout comes from the VMX**: connection type (nat / bridged / hostonly / custom), virtual network (`vnet` on 17.x, `networkName` on older builds), device model and MAC. The in-guest IP needs VMware Tools and is fetched on demand only.
- **Sampling failures never hide the list**: the columns go empty with a reason and the VMs stay manageable.

## Error handling

vmrun errors are English prose where the same `Cannot open VM` may mean a bad path or a lock. Failures are classified, and each category carries where to fix it:

| Category | Meaning |
| --- | --- |
| `vm-missing` | the vmx is gone, moved, or its disk is unmounted |
| `vm-state` | the current state does not allow this action |
| `busy` | files are in use by another VMware window or a transition |
| `tools` | VMware Tools or a guest operation failed |
| `tools-outdated` | vmrun explicitly reported an outdated VMware Tools version |
| `permission` | the host refused a file or process operation |
| `encrypted` | the VM is encrypted and needs `-vp` (configure `credential_ref`) |
| `bad-host-type` | wrong `-T` (ws / player / fusion) |
| `vmrun-missing` | `vmrun` not found |
| `timeout` | no answer within the limit; check the state before retrying |

In the management page opened from the settings gear, the error log is read only when its tab is opened. Logging is off by default; when enabled, tool and API failures are written with a stack to `dataDir/logs/diagnostics.log`, and anything shaped like `-vp <password>` is redacted first.

## Version compatibility and extensibility

- **Capability probing, not version-number comparison.** The plugin runs `vmrun` once with no arguments and parses its usage text, so "does this build support `deleteVM` / `clone` / `listHostNetworks`" has a definite answer; the UI disables unsupported buttons and the tools explain what the build lacks.
- **Host type is negotiated.** With `vmType: auto`, `ws` / `player` / `fusion` are each tried once with `list`, and the first success wins for the whole session.
- **Adding an action**: a method in `lib/vmrun.js` (argument assembly + timeout), semantic checks in `lib/inventory.js` (state, permission boundary), exposure in `index.js` / `lib/vm-api.js`, and one human sentence in `lib/format.js`. The layering is deliberate: new actions do not touch the rest of the UI.
- **Adding a tool**: register it in `index.js` and add its name to the `tool.call.toolview` key list in `client.js` to inherit the same card.

## Known limitations

- VMs paused from the VMware window appear as running.
- macOS exposes CPU and RSS. Linux thread and IO metrics depend on access to `/proc`.
- VMX rewrites require a fresh, complete running list and a powered-off VM. Suspend images and disk or memory locks block changes. Residual `.vmx.lck` directories are left untouched.
- `purge` is irreversible; the trash only moves the folder and does not use the OS recycle bin.
- `.bak.invalid` archives produced by `deleteDisk` are renames plus a plugin restoration block, not a secure erase; retention never removes these archives, so dispose of them manually. Ownership and known snapshot checks cannot discover every external or unregistered reference.
- Scheduled jobs only advance while DSH is running; nothing executes while DSH is stopped. Catch-up and retries converge from persisted state on a best-effort basis and are not database transactions or cross-process locks. `cleaned:false` means guest-directory removal was not confirmed; local temporary files are removed, but a remaining guest copy needs manual handling. Scheduling, rollback and cleanup tests for 1.5 use offline simulation, not real VMware fault injection.
- `configureNetwork` and `setBridgeBinding` are Windows host-network writes requiring administrator rights and a working VMware `vnetlib64.exe`; they are unavailable on other platforms and may interrupt connectivity. After a timeout or `unconfirmed`, check VMware's network editor and actual connectivity before deciding whether to retry.
- vmrest actions only contact the configured local service; the plugin neither installs nor starts it nor elevates privileges. HTTP is the default. The actual result of creating networks, changing DHCP reservations or rolling back depends on that vmrest / VMware service.
- An encrypted VM's password can only reach vmrun on its command line (`-vp`) — VMware offers no other channel — so it is visible in the local process list for that process's lifetime. The plugin only does this when VMware asks for it.
- Only local VMware products are managed; ESXi / vCenter (`-T viserver`) is out of scope.
- CPU and memory ranges are fixed to VMware's official single-VM specs of 32 vCPUs and 128 GB and do not follow host resources. `vm_config set` or settings input beyond those ranges is rejected by the plugin; a value inside the range that the host cannot actually provide is rejected by VMware when saving.

## Security

- The settings API lives under `/vm-control/` and goes through the host's `connection.requestRejection` (Host/Origin checks plus browser authentication), the same gate as the built-in `/api`.
- VM actions resolve an allowed inventory item. Clone, restore, media and transfer paths have specific validation. See [Security](SECURITY.md).
- "Open folder" only opens paths the plugin computed itself (VM folder, trash, log folder) and ignores caller-supplied paths.

## Project layout

| File | Responsibility |
| --- | --- |
| `index.js` | Entry point: the four tools, permission gates, `/vm` command, settings route and locale sync |
| `client.js` | Browser half: settings page, tool cards, `/vm` command view, dock fallback panel |
| `lib/vmrun.js` | vmrun discovery, host-type negotiation, capability probing, command wrapper, failure classification |
| `lib/vmx.js` | VMX text parsing and targeted rewrites (a `.bak` is left behind) |
| `lib/inventory.js` | Merges "the vmx on disk", "what vmrun says is running" and "what the plugin remembers" into one table, and owns the state-aware actions |
| `lib/metrics.js` | Host process sampling (PowerShell / `ps`) and byte formatting |
| `lib/store.js` | `vms.json` reads and writes: atomic, serialized, self-healing |
| `lib/vm-api.js` | Settings API `/vm-control/*` (trust gate + second permission check) |
| `lib/format.js` | Renders data into model-readable text |
| `lib/readiness.js` | `wait-ready` state machine: Tools / static-IP probes, port and guest stages, `ipMode` |
| `lib/encoding.js`, `lib/disks.js`, `lib/schedules.js` | Legacy GBK / encoding handling; managed-disk creation and deletion; scheduled snapshots, VMX backups, indexes and retention |
| `lib/recovery.js` | VMX backup previews, missing-disk checks, invalid archives and old-backup migration; shares invalidation markers with scheduled jobs |
| `lib/vmrest.js`, `lib/windows-network.js` | Local vmrest REST client and NAT backend; Windows Workstation host-network inspection, `configureNetwork` writes and bridge binding |
| `lib/i18n.js`, `lib/locales/vm.js` | Bilingual messages and runtime switching |
| `lib/diagnostics.js` | Optional error log (redacts `-vp` passwords before writing) |
| `test/*.mjs` | Unit, API, client smoke and read-only live tests |

The layering rule is simple: a new action puts **argument assembly in `vmrun.js`, semantic checks in `inventory.js`, exposure in `index.js` / `vm-api.js`, and one human sentence in `format.js`**. That keeps new actions out of the UI and prevents "the tool can do it, the panel cannot" from becoming two implementations.

## Verified environment

| Environment | Result |
| --- | --- |
| Windows 11 · VMware Workstation 17.6 (vmrun 1.17.0) · Node 26 | 7 real VMs: state, spec, NICs, disks, host network table and process sampling all pass |
| Windows 11 · VMware Workstation 17.6 (vmrun 1.17.0) · Node 26 · released v1.3.0 baseline | 110 offline checks passed (5 SSH-vault source checks skipped without the sibling source). A real CentOS 7 guest verified 1/2/3 GB disks, cold-boot recognition, write protection while running, full-slot detach, permanent deletion, missing-disk guards, VMX backup/restore, scheduled snapshots and retention, static-IP probing, cloning past a stale lock, GBK reads and live metrics. Host-network writes through vmrest were not exercised on real hardware at that time |
| Same host · released v1.4.0 real-scenario retest | `npm test` passed **114 checks** (60 unit, 19 API, 5 client-smoke, 30 extended); 5 SSH-vault source checks were skipped by environment; `npm run check` passed. Four new regression groups cover the `ipMode` / `guest` loopback matrix, vmrest NAT write classification, missing-disk backup archiving/migration/retention and same-name disk recreation, and `deleteDisk` automatically archiving default and scheduled backups. Real VMware read-only `networkSettings` parsed `VMnet1/2/3/8`, `bridgeAdapters` listed 2 physical adapters, and three same-value `configureNetwork` calls returned `changed:false`. Real vmrest read-only checks received HTTP 401 for a wrong password, returned empty NAT-forwarding and DHCP-binding lists with valid authentication, and stopped listening after shutdown. The account is not an administrator: actual `configureNetwork` / `setBridgeBinding` changes, rollback or elevation and writes to real vmrest were **not exercised on real hardware**; those write and failure branches are covered only by offline loopback stubs |
| Same host · v1.5.0 offline regression (Node v26.13.0) | `npm test` passed **174 checks**: 60 unit, 19 API, 5 client-smoke, 30 extended and 60 new v1.5 checks (16 scheduling, 8 recovery/anti-resurrection, 10 guest cleanup, 18 state/snapshot notes and 8 independent client interactions); the 5 SSH-vault source checks were skipped because the sibling source is absent. `npm run check` and the release build passed. The v1.5 coverage uses temporary directories, real Store persistence, node:vm client hooks and simulated vmrun/clock/faults; it adds no real VMware write or real-guest fault-injection claim. |
| v1.7.0 · Windows, Node 26.13.0 | 214 checks passed with local SSH Vault source. A disposable, powered-off VM passed creation, OVF and OVA round trips, protected revert and branch deletion with VMware tools. Guest directory transfers used local helpers and simulated calls. |
| Same host · v1.6.0 offline regression (Node v26.13.0) | `npm test` passed **178 checks**: 60 unit, 19 API, 5 client-smoke, 30 extended, 52 v1.5 checks and 12 independent client interactions; the 5 SSH-vault source checks were skipped because the sibling source is absent. `npm run check` and the release build passed. New v1.6 client regressions cover the compact list, config panel submitting only changed fields, CPU/memory slider and number-input linkage with official-spec validation, and action fields appearing after task selection. A headless-browser review also exercised settings management, the action directory, the config panel and sliders against simulated API data; no real VMware write was involved. |
| dsh-ssh-vault 2.3.0 (real source, temp vault) | Password and key auth saves, overwrite semantics, alias validation and masked listing all pass |
| A machine without VMware | Unit / API / client tests pass; the list and tools explain what to install |

macOS (Fusion) and Linux share the same code paths and the `ps` sampler, but have not been exercised on a real Fusion host. If you hit a difference, an issue with the `vmrun` version and output is welcome.

## Releasing

There is no compile step (plain ESM on the host, hand-written React elements on the client), so "build" here means **verify**:

```bash
npm run check      # version, changelog and release notes agree, plus module syntax
npm run release    # check → tests → pack → artifact verification
npm run pack:dist  # pack without tests (offline packaging)
```

`npm run release` writes `dist/dsh-vm-control-<version>.tgz` and `SHA256SUMS.txt`, then asserts the tarball contains `index.js`, `client.js`, `lib/**`, `cordis.patch.yml`, `dsh-market-entry.yml`, `README*` and `LICENSE`, and that `test/`, `scripts/`, `RELEASE_NOTES/`, `node_modules`, `.github`, `.npm-cache/` and internal research reports stayed out.

**Cutting a release**

1. Bump the version in `package.json`, add the same section to both `CHANGELOG` files, and write `RELEASE_NOTES/v<version>.md`;
2. `npm run release` — any disagreement between those three fails immediately instead of in CI;
3. Commit, tag, push:

   ```bash
   git commit -am "chore(release): v1.1.0"
   git tag -a v1.1.0 -m "dsh-vm-control 1.1.0"
   git push origin main && git push origin v1.1.0
   ```

4. The tag triggers `.github/workflows/release.yml`, which **re-runs** the tests and packaging (no reuse of older artifacts), then attaches the `.tgz` and `SHA256SUMS.txt` to a GitHub Release whose body comes from `RELEASE_NOTES/v<version>.md`.
5. To publish to npm, run this from the maintainer's machine against the official registry (some accounts may require a 2FA one-time code):

   ```bash
   npm publish --registry=https://registry.npmjs.org
   ```

   npm packs the same commit locally, so the file contents match the Actions artifacts, but tarball timestamps and checksums belong to their respective channel.

`SHA256SUMS.txt` describes **the artifact built by Actions**. Re-running `npm run release` locally produces slightly different bytes (npm writes file mtimes into the tar headers), so trust the checksum attached to the release; the package *contents* are verified entry by entry in step 5 and match locally.

A tag that disagrees with `package.json` makes the release job fail — a mislabelled release is worse than no release.

## Tests

```bash
npm test                                   # unit + API + client + extended + v1.5/v1.6 offline regression, no VMware required
node test/live.mjs                         # read-only live run against the local VMware
node test/live.mjs "E:\Virtual Machines"   # explicit search root
```

The live test never powers, snapshots or deletes anything; it verifies version detection, the real `vmrun list`, real VMX parsing, the host network table and process sampling. The test suites cover the following areas.

- `test/extended.mjs` covers extended actions, permission checks, failures, temporary VM files and a loopback TCP service.
- `test/v150-schedules.mjs` (16) covers local overrides and permissions, manual runs, `once` / `skip` catch-up, failure backoff, retention debt, write-ahead pending recovery, restarts and corrupt indexes; `test/v150-recovery.mjs` (8) covers backup-generation guards, archive visibility, disk-deletion rollback and retention filtering; `test/v150-guest-cleanup.mjs` (10) covers Linux/Windows timeout, cancellation, failed directory tombstones and truthful `cleaned`; `test/v150-state.mjs` covers metrics and snapshot cleanup. `test/v150-client-tests.mjs` drives real client components for SSH target isolation, schedule polling, permission buttons and retention display, plus the v1.6 compact list, config-panel changed-field submission, slider and official-spec validation, and task-first action fields.
- `test/disk-live.mjs` (`npm run test:disk-live`) drives real vdiskmanager / vmrun against an isolated fake Workstation VM in a temporary directory and cleans it up; it is not a real guest test.
- `test/unit.mjs` — parsing, classification, storage, inventory semantics, permissions and the SSH import suggestions (with vmrun replaced by a fake);
- `test/api.mjs` — the settings API envelope, trust gate, second permission check and path sourcing;
- `test/client-smoke.mjs` — runs the `client.js` factory inside `node:vm` and checks the registration wiring plus zh/en dictionary parity;
- `test/ssh-vault-link.mjs` checks legacy saves. See `test/ssh-lifecycle.mjs` for the live contract.
- `test/live.mjs` — read-only verification against a real VMware installation.

`ssh-vault-link` needs dsh-ssh-vault cloned next to this repository; when it is absent the test prints a skip line and exits 0, so CI never fails because of a sibling that is not there.

## License

MIT
