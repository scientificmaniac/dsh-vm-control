# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the versions follow
[Semantic Versioning](https://semver.org/).

## [1.9.0] - 2027-01-02

### Added

- DSH Agent tools now surface refusals, cancellations and unconfirmed outcomes. Read-only Agent calls cannot change VMs. Chat receipts follow the task center, where an active background task can be interrupted.
- Added passive VM observation for EnvoGraph.
- `toolsHealth` now reports the VM's effective `readOnly` state and its `guest`, `guestExec` and `capture` plugin permissions, so authorized SSH access is not confused with plugin permissions.

### Changed

- Interrupted schedules reconcile before retry. Restored task records follow the owning instance's final result. Retrying a save refreshes the visible task list.
- Readiness waits stop early with `reason: "tools-outdated"` when vmrun explicitly reports outdated VMware Tools and no static address can still succeed. Power confirmation is preserved, and timeout hints suggest verifying authorized SSH instead of repeating start.

### Fixed

- Guest details, error categories and hints now report an outdated VMware Tools version separately as `tools-outdated` instead of treating it as missing Tools or a failed guest operation. Port waits expose the marker as `toolsError`.

## [1.8.0]

- Added persistent background task history and multi-VM environments. Interrupted work stays unknown until verified.
- Improved VM state reporting, store recovery and scheduled backup handling.

## [1.7.0] - 2026-12-29

- Added VM creation, OVF/OVA migration, snapshot trees and protected revert, guest bindings and directory transfer, Tools checks, hardware settings, resource estimates and redacted per-VM logs.
- Fixed misleading green success indicators for unconfirmed single and batch power actions.
- Added guest OS icons and filtering based on VMX identifiers and VMware Tools distribution metadata.
- Link a VM to an SSH Vault host, view Tools and connection status and optionally wait after startup. Address changes require a matching host key and confirmation. Vault handles all credentials.

## [1.6.0] - 2026-12-27

This update reworks settings navigation and the per-VM operation flow, and aligns CPU/memory ranges with VMware's official single-VM specification. Offline regression expands to **178 checks passed**, with 5 SSH-vault source checks skipped by environment; this round publishes both the GitHub Release and the npm package.

### Added

- CPU and memory sliders in the config panel, with linked number inputs for exact values and a GiB conversion next to memory. Shared limits match VMware's official single-VM specs: vCPU is an integer from 1–32; memory is 4–131072 MB (4 MB–128 GB) in multiples of 4 MB. Sliders use these fixed official ranges and never read or display host resources; `vm_config` parameter descriptions, backend validation, settings hints and sliders share the same constants.
- Four new client-component regressions cover the compact list and dedicated management page, config-panel changed-field submission, slider/number-input linkage with official-limit validation, and task-first operation fields.

### Changed

- **Three settings navigation levels are separate.** Rows keep only state, specs or live usage and the current primary action; filters, multi-select and sorting expand on demand. The gear opens a dedicated management page for version and permissions, search roots, error log, port forwarding, trash and audit instead of unfolding beside the VM list. Per-VM actions live in the row's “…” menu; More actions opens a standalone page browsable by category or search, and fields appear only after a task is chosen.
- **Only changed configuration is submitted.** Editing notes or tags no longer resubmits CPU, memory and other hardware fields; hardware inputs are locked for running VMs with a shut-down hint; success shows the backend message, failure keeps input; leaving with unsaved edits asks for confirmation. Tags are normalized and compared by comma/whitespace; a custom network name is submitted only when relevant.
- **Action forms show only relevant fields.** `wait-ready` shows the port only for stage `port` or a static address, and `manageSchedule` shows interval, retention and missed policy only for `save`; required marks follow visible fields; switching actions clears input, results and the edit flag. The error log is read only when its tab is opened.
- Bilingual READMEs gain a 1.6 interaction and hardware-spec section, updated verified-environment records and npm publication steps; version bumped to 1.6.0.

### Fixed

- Fixed More actions auto-selecting wait-ready and showing its full parameter set even for stopped VMs; tasks are now chosen first and reveal relevant fields.
- Fixed edits to notes or tags submitting the whole hardware configuration; save payloads now contain only keys changed from initial values.

## [1.5.0] - 2026-12-27

This update focuses on operating scheduled jobs, preventing old backups from becoming restorable after disk deletion, cleaning guest temporary output and isolating client state. Offline regression expands to 174 checks passed, with 5 SSH-vault source checks skipped by environment. This round publishes the GitHub Release only; npm publication awaits maintainer 2FA and is deferred.

### Added

- New `manageSchedule` action (62 actions in the extended catalog now) supports `save` / `pause` / `resume` / `run` / `remove` / `reset`, plus `missedPolicy: once | skip`. Changes are stored as local overrides in `<dataDir>/scheduled/overrides.json` without rewriting Loader configuration. A caller without `retention` keeps the existing `keep` when saving other fields, so editing cannot silently erase retention policy.
- `schedules` now exposes local-override state, disable reason, running/recovery status, next due and retry times, failure category and consecutive count, missed periods, independent retention cleanup, pending state and the latest 20 attempts. Settings and the operations panel can display and manage jobs.
- Guest metrics now write into a dedicated random directory and remove the file before its directory tombstone. Cancellation, timeout or validation failure still gets an independent roughly three-second cleanup budget; an unconfirmed directory removal truthfully returns `cleaned:false`, while local temporary files are always removed.
- Five regression files with 60 automated checks: scheduling 16, backup generations and rollback 8, guest cleanup 10, snapshot notes/state 18, and independent client interactions 8. All run under `npm test`, so both the release script and GitHub Actions execute them.

### Changed

- The scheduler persists a pending ID before creating and publishes the index only after creation. On restart it reconciles the actual snapshot name or pending VMX before recording or retrying. Failures keep a fixed category and backoff capped at `min(interval, 5 minutes)`; pending or retry-waiting work cannot be bypassed by `skip`, and retention debt persists and retries independently. Manual `run` executes now without consuming a future slot.
- Before deletion, `deleteDisk` writes `.blocked` generation markers for default and current scheduled backups that reference the target disk. Restoration and retention cleanup use them to keep old backups non-restorable after a same-name disk is recreated. A pre-deletion failure removes only this attempt's markers and restores the original VMX/previous backup; archiving clears the marker.
- Snapshot notes follow the actual tree: recreating a name without a note clears the stale note, and recursive child deletion clears only notes for names that disappeared with the removed subtree and are not shared by a surviving branch. An unverifiable tree, ambiguous target or failed deletion preserves notes.
- Synchronize both READMEs, both SECURITY files, both changelogs and the 1.5.0 release notes with the new state semantics, permission trimming, temporary-data residue and offline verification boundaries.

### Fixed

- The SSH import panel now aborts stale requests and clears the old plan and unsaved input when VM identity or `knownHost` changes or the panel unmounts, so late responses cannot overwrite a new target. A failed reload no longer leaves a stale submittable form. Submitting immediately clears password/passphrase inputs and scrubs secret fields from the in-memory source object after serialization; failure never restores them.
- Without `snapshot` permission, the status card no longer offers clickable snapshot Run/save-style writes and the advanced form disables `save` / `resume` / `run` / `reset`, leaving only `pause` / `remove`, which the backend also permits. The backend continues to reject unauthorized requests independently.
- The schedule panel removes duplicate refresh timers and overlapping requests in favor of serial seven-second polling; switching VM or unmounting aborts an in-flight request and clears the timer. Guest cleanup recalculates remaining budget on each attempt, so a directory timeout in the first attempt no longer makes later retries misreport the budget as exhausted.

## [1.4.0] - 2026-12-26

This update is released as 1.4.0 with source, tests and documentation synchronized.

### Added

- `wait-ready` gains `ipMode` (`auto` / `tools` / `static`) and a `guest` stage, with explicit per-stage static-address, TCP probing and VMware Tools fallback rules. During cold boot, Tools reporting installed with a valid IP can now also satisfy Tools-based waits.
- Read-only `networkSettings` and `bridgeAdapters` queries plus `configureNetwork` and `setBridgeBinding` writes, all gated by the new default-off `networkConfig` permission. Single-DHCP-range edits are validated, backed up before writing and verified by read-back; uncertain outcomes return `unconfirmed`.
- `inspectBackups` for read-only review and `migrateBackups` for explicit archiving of old missing-disk backups. `deleteDisk` now also archives scheduled copies referencing the deleted disk as `.invalid`, and scheduled retention no longer counts invalid copies as usable slots.
- A local `vmrest` NAT-forwarding backend (`natBackend:"vmrest"`, requiring `networkAdmin`). Writes distinguish `not-sent` from an `unconfirmed` request that may already have taken effect.

### Changed

- Synchronize the Chinese and English READMEs, security notes, release notes and gap research report with the 61 extended actions, 25 permission keys, readiness behavior, real read-only validation results and the network-write boundaries that have not yet been verified on real hardware.
- Expand the regression suite to 114 offline checks passed (plus 5 SSH-vault source checks skipped by environment), adding automated coverage for the `ipMode` / `guest` loopback matrix, vmrest NAT write classification, missing-disk backup migration and disk-deletion archive handling.

### Fixed

- `inspectBackups` and `migrateBackups` now keep listing `.invalid` copies after archiving, marked `invalidated:true` and `restorable:false`. Previously a renamed default or scheduled backup disappeared from the next review. `deleteDisk` reports only the path newly archived by that deletion as `backupPath`, so an older archive cannot stand in for it. Archiving preserves the original bytes and never becomes restorable again merely because a disk is recreated under the same name.

## [1.3.0] - 2026-12-26

- Handle stale VMX locks, GBK text, complete disk detach, missing disk checks, restricted host metrics, NAT errors and static IP readiness.
- Add managed disks, snapshot and VMX backup schedules, retention and local vmrest network and DHCP actions.
- Exclude internal research reports, local caches and GitHub-only release metadata from the repository and npm package; release verification rejects accidentally packed internal reports.

## [1.2.0] - 2026-12-26

- Added readiness waits, NAT forwarding, recovery, storage reports, clone, guest operations, devices and offline maintenance.
- Added scoped access, audit, trends, batch actions and spaced VM names in commands.

## [1.1.1] - 2026-11-18

### Fixed

- **`vm_power start` with `gui: true` could never return.** The root cause was not the timeout length but that `runProcess` only listened for the child's `close` event: `close` fires once *all* stdio streams are shut, and `vmrun start <vmx> gui` spawns `vmware.exe`, which inherits those pipes. Killing `vmrun.exe` on timeout left the window holding the pipes, so `close` never arrived and the promise never settled — the host saw an unresponsive tool call rather than a timeout, and manual interruption recorded `TOOL_OUTCOME_UNKNOWN`. `exit` now schedules a 250 ms fallback settle: the normal path still lets `close` win (so stdout stays complete), while a pipe held by a grandchild is drained by the fallback. The grandchild is the VM itself, so it is never killed to close a pipe.
- **Power waits now share one budget.** The vmrun timeout and the following state confirmation were timed separately (120 s start + 45 s confirm), so a stalled call could hang for 165 s. `timeoutMs` is now the total for the whole call and confirmation gets only what is left; a 5 s minimum window is kept because `vmrun list` often reflects the new state only a few hundred ms after the command returns, and reporting "unconfirmed" without a single check would be a false negative.
- **GUI starts default to a 60 s timeout** (`GUI_START_TIMEOUT_MS`). A window appearing does not mean the VM is ready, and waiting longer only turns "started" into "timed out".
- **A vmrun timeout is no longer reported as a failed operation.** Killing the command on timeout only means it did not return in time — the start request had already been handed to VMware, so the VM may well be up. The old code reported failure, which misreported a successful start and invited a retry. Timeouts and cancellations now continue to the state confirmation and let the actual state decide, flagged as `indeterminate` in the result; only an explicit vmrun error (missing vmx, …) counts as failure. Verified live: a `gui` start given a 2 s timeout had its command killed and the tool still reported `stopped → running`, stating that the conclusion came from the actual state rather than vmrun's exit code.
- **The "suspended" state was never detected correctly.** The code looked for `<name>.vmss`, but VMware writes `<name>-<hash>.vmss` (observed: `CentOS 7-b846c30e.vmss`). Every suspended VM was therefore shown as stopped, and the `suspended` state word never appeared on a real machine — so a suspended VM neither looked suspended nor got the "start resumes it" guidance. The lookup now scans the folder for `<name>-*.vmss` while keeping the exact match, with the `-` in the prefix so `CentOS 7 最小系统` is not mistaken for a suspend image of `CentOS 7`.

### Changed

- The "unconfirmed" power result is now phrased as "issued, not confirmed" with the facts that were established, keeping "no result was seen" apart from "the operation failed" and pointing at a state read instead of a resend. `vm.powerTimeout` is replaced by `vm.powerIssuedUnconfirmed` + `vm.powerFacts`.
- Tool descriptions now say to prefer `gui=false`, that the timeout is a total for the call, and not to resend on an unconfirmed result.
- A confirmed headless start adds a line noting it is faster than a GUI start and needs no desktop session.
- New regression tests: `runProcess` must settle on time when a grandchild inherits the pipes; the confirmation budget must not exceed `timeoutMs`; a timeout must be treated as an unknown outcome rather than a failure; explicit errors must still fail; the renderer must state where the conclusion came from; suspend images must be found under VMware's `<name>-<hash>.vmss` naming without misfiring on a name that shares the prefix.

## [1.1.0] - 2026-11-15

### Added

- dsh-ssh-vault integration: the "SSH import" action on a VM card turns the address, port, user and auth into one vault entry and writes it on confirm; `vm_config action=ssh` returns the same proposal plus where to click.
- The proposal asks VMware Tools for the guest IP; when it is unavailable the field stays empty with a hint instead of inventing an address.
- Alias normalisation: non-ASCII folded into separators, with a deterministic `-2` suffix when two VMs collide (ordered by vmx path codepoints, so the result is identical across platforms).
- Default key detection (`~/.ssh/id_ed25519` → `id_ecdsa` → `id_rsa`); a hit makes key auth the default, so key users really do get one click.
- Three distinct probe outcomes (not installed / not authenticated / other) each get their own message; when the sibling is absent the SSH command stays copyable and nothing else is locked.
- `test/ssh-vault-link.mjs`: loads the sibling's real source, starts an in-memory vault and submits our payload, verifying the field contract, alias validation, overwrite semantics and that passwords never come back out.

### Changed

- `vm_config` gained the `ssh` action and a `host` parameter; the tool description explains why the model cannot write the vault itself (the ciphertext only answers to the sibling's key).
- Import follows `permissions.config`; probing and copying do not.
- Version bumped to 1.1.0.

## [1.0.0] - 2026-11-15

First release.

### Added

- Four model-facing tools: `vm_list` (state, spec, live resource use, network, path), `vm_power` (start, stop, suspend, pause, unpause, reset, status), `vm_snapshot` (list, create, revert, delete), `vm_config` (show, rewrite VMX parameters, register, unregister, delete).
- "VMware VMs" settings page: state and resource cards, power actions with soft/hard strength, snapshot panel, parameter panel, three deletion semantics (drop entry / move to trash / delete with files), search-root management, error-log switch.
- `/vm` command for the conversation: list, single-VM detail, power actions, snapshots.
- In-conversation cards for all four tools, plus a dock panel that shows `/vm` output in a fresh session where the chat view is not yet active.
- Permission model: `permissions.power/snapshot/config/delete`, with `delete` off by default; enforced in both the tool layer and the settings API.
- `vmrun` discovery (config → environment → Windows registry → install dirs → PATH) and automatic host type negotiation (ws / player / fusion).
- Capability probing: version and command list parsed from `vmrun`'s own usage text; the UI disables unsupported buttons accordingly.
- Failure classification: vm-missing / vm-state / busy / tools / permission / encrypted / bad-host-type / vmrun-missing / timeout, each with a "where to fix it" line.
- Power actions wait for and confirm the state change, and report "issued but unconfirmed" when the state does not settle.
- Host-side resource sampling: PowerShell on Windows (CPU %, working set, private bytes, threads, IO), `ps` fallback on macOS/Linux (CPU, RSS).
- Chinese / English throughout, following DSH's Settings → General → Language; both the UI and tool output switch.
- Zero dependencies, zero build: plain ESM on the host, hand-written React elements on the client.

### Design notes

- **Running state comes from `vmrun list`.** Leftover `.vmx.lck` directories survive crashes and hard power-offs; trusting them reported powered-off VMs as running. The file heuristic is now only a fallback when the list cannot be read.
- **Pause state is recorded by the plugin.** `vmrun list` counts paused VMs as running and exposes no second status bit, so a VM paused from the VMware window shows as running.
- **Rename and delete require explicit intent.** Deleting needs a mode, and `purge` needs `confirm`; VMs sharing a name are listed with their path, and ambiguous lookups fail instead of guessing.
