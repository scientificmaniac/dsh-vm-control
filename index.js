/**
 * VMware 虚拟机插件 —— 让智能体与用户一起管理本机的 VMware 虚拟机。
 *
 * 暴露四个模型面向的工具：
 * - `vm_list`     列出虚拟机：运行状态、规格、实时占用、网络与路径
 * - `vm_power`    启动 / 关机 / 挂起 / 暂停 / 恢复 / 重置，并在之后确认状态真的变了
 * - `vm_snapshot` 列出 / 创建 / 回滚 / 删除快照
 * - `vm_config`   查看与改写 VMX 参数，登记 / 取消登记 / 删除虚拟机
 *
 * 另有两条面向人的通道：设置页（`client.js` + `lib/vm-api.js`）与对话里的 `/vm` 命令。
 *
 * 新动作通过共享目录校验能力、权限与参数。每台虚拟机还要通过 Inventory 的访问策略。
 *
 * @module dsh-vm-control
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { createScheduler } from './lib/schedules.js'
import { Diagnostics } from './lib/diagnostics.js'
import {
  LOCALE_SETTINGS_NAMESPACE,
  applyPreference,
  onLocaleChange,
  readLocalePreference,
  t,
} from './lib/i18n.js'
import { Inventory } from './lib/inventory.js'
import { MAX_MEMORY_MB, MAX_VCPUS } from './lib/hardware.js'
import {
  entrySummary,
  isPowerAction,
  renderConfigOutcome,
  renderDetail,
  renderList,
  renderPowerOutcome,
  renderRemoveOutcome,
  renderSnapshots,
  stateLabel,
} from './lib/format.js'
import { assertSupportedPlatform } from './lib/platform.js'
import { aliasFor, buildSshPlan, renderSshPlan } from './lib/ssh-import.js'
import { Store } from './lib/store.js'
import { API_PREFIX, createVmApi } from './lib/vm-api.js'
import { createSshTargetService } from './lib/ssh-target.js'
import { Vmrun } from './lib/vmrun.js'
import { actionHelp, catalog, extraProperties, scopes } from './lib/catalog.js'
import { createOperations } from './lib/operations.js'
import { History, outcomeState, recordOutcome } from './lib/history.js'
import { taskCenter } from './lib/tasks.js'
import { parseCommand, commandArgs } from './lib/command.js'

/** 插件名（同时是 Loader 行的 id）。 */
export const name = 'vm-control'
/** 依赖的 Host 服务：没有工具注册表就无法工作。 */
export const inject = ['tools']

// DSH's process sandbox cannot mediate a plugin-owned vmrun process. Honour
// the effective read-only mode for Agent mutations, including PTC children.
// Tool visibility and approval decisions remain owned by the host.
function changesVm(tool, args) {
  const action = String(args?.action ?? 'list').toLowerCase()
  if (tool === 'vm_list') return false
  if (tool === 'vm_power') return !['status', 'wait-ready'].includes(action)
  if (tool === 'vm_snapshot') return action !== 'list'
  if (action === 'tasks') return args.retry === true
  if (catalog[args?.action]) return catalog[args.action].confirm
  return ['set', 'register', 'unregister', 'delete'].includes(action)
}

/**
 * 权限默认值。
 *
 * `delete` 默认关闭不是保守，而是因为它的三个模式里有一个不可撤销：`purge` 会连磁盘
 * 一起删掉。默认打开它等于把「误删一台刚装好的虚拟机」变成一次普通的工具调用。
 */
const DEFAULT_PERMISSIONS = Object.freeze({
  ...Object.fromEntries(scopes.map(scope => [scope, false])),
  power: true,
  snapshot: true,
  config: true,
  delete: false,
  schedule: false,
  retention: false,
})

/** 配置允许的权限键。 */
const PERMISSION_SCOPES = Object.freeze(Object.keys(DEFAULT_PERMISSIONS))

/**
 * 默认数据目录：与 DSH 其它私有数据同处一地。
 * @returns 绝对路径。
 */
export function defaultDataDir() {
  const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
  return path.join(home, 'vm-control')
}

/**
 * 首次运行时使用的搜索目录。
 *
 * 只给 VMware 自己会用的默认位置——插件没有能力猜出「你把虚拟机放在 E 盘」，
 * 猜错的结果是首次打开设置页一台虚拟机也看不到，所以宁可给一个真实存在可能很高的
 * 位置，并把「添加搜索目录」放在界面最显眼的地方。
 *
 * @param platform - `process.platform`。
 * @returns 绝对路径数组。
 */
export function defaultSearchRoots(platform = process.platform) {
  const home = homedir()
  if (platform === 'win32') return [path.join(home, 'Documents', 'Virtual Machines')]
  if (platform === 'darwin') return [path.join(home, 'Virtual Machines'), path.join(home, 'Documents', 'Virtual Machines')]
  return [path.join(home, 'vmware'), path.join(home, 'Virtual Machines')]
}

/**
 * 把字符串结果包装成最小可用的工具定义。
 * @param options - 工具名、描述、参数与执行函数。
 * @returns 可直接注册的工具定义。
 */
function textTool({ name: toolName, description, parameters, execute }) {
  return {
    name: toolName,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value) }],
    },
    execute,
  }
}

/**
 * 把配置里的权限合并进默认值。
 * @param raw - Loader 行里的 `permissions`。
 * @returns 完整的权限对象。
 */
function normalizePermissions(raw) {
  const result = { ...DEFAULT_PERMISSIONS }
  if (raw === null || typeof raw !== 'object') return result
  for (const scope of PERMISSION_SCOPES) {
    if (typeof raw[scope] === 'boolean') result[scope] = raw[scope]
  }
  return result
}

/**
 * 插件入口。
 * @param ctx - 插件上下文。
 * @param config - Loader 行中的配置。
 */
export function apply(ctx, config = {}) {
  assertSupportedPlatform()

  const dataDir = typeof config.dataDir === 'string' && config.dataDir.length > 0 ? config.dataDir : defaultDataDir()
  const permissions = normalizePermissions(config.permissions)
  if (config.readOnly === true) for (const key of PERMISSION_SCOPES) permissions[key] = false
  const collectMetrics = config.collectMetrics !== false
  const scanDepth = Number.isFinite(config.scanDepth) ? config.scanDepth : undefined
  const defaultTimeoutMs = Number.isFinite(config.timeoutMs) ? config.timeoutMs : undefined

  // —— 可开关的诊断日志 ——
  //
  // 默认关闭，关着的时候不写内存也不碰磁盘。打开之后工具与设置接口的失败会带堆栈落盘。
  // 配置形态两种都认：`logging: true` 与 `logging: { enabled, dir, maxBytes }`。
  const loggingConfig = typeof config.logging === 'object' && config.logging !== null ? config.logging : {}
  const diagnostics = new Diagnostics({
    dir: typeof loggingConfig.dir === 'string' && loggingConfig.dir.length > 0 ? loggingConfig.dir : path.join(dataDir, 'logs'),
    enabled: typeof config.logging === 'boolean' ? config.logging : loggingConfig.enabled === true,
    mirror: ctx.logger,
    maxBytes: Number.isFinite(loggingConfig.maxBytes) ? loggingConfig.maxBytes : undefined,
  })

  const store = new Store({
    dir: dataDir,
    roots: Array.isArray(config.searchRoots) && config.searchRoots.length > 0
      ? config.searchRoots.filter((root) => typeof root === 'string' && root.length > 0)
      : defaultSearchRoots(),
    logger: diagnostics.logger,
  })

  const vmrun = new Vmrun({
    configuredPath: typeof config.vmrunPath === 'string' && config.vmrunPath.length > 0 ? config.vmrunPath : undefined,
    hostType: typeof config.vmType === 'string' ? config.vmType : 'auto',
    timeoutMs: Number.isFinite(config.vmrunTimeoutMs) ? config.vmrunTimeoutMs : 90000,
    logger: diagnostics.logger,
  })

  const history = new History(dataDir, {
    audit: config.audit !== false, cpuAlert: config.cpuAlert, rssAlertMB: config.rssAlertMB, logger: diagnostics.logger,
  })
  const inventory = new Inventory({
    history, policy: config,
    store,
    vmrun,
    trashDir: path.join(dataDir, 'trash'),
    scanDepth,
    metrics: collectMetrics,
    logger: diagnostics.logger,
  })

  const sshTargets = createSshTargetService(inventory, permissions)
  // Optional, scoped to this Cordis host. A missing or duplicate provider
  // cannot prevent normal VM management from loading.
  try { ctx.provide?.('vmControlSsh', sshTargets.service) }
  catch { diagnostics.logger.warn?.('vm-control: SSH integration unavailable') }
  // Optional read-only projection. No guest calls, metrics, history or pause cleanup.
  try {
    ctx.provide?.('vmControlObservation', Object.freeze({
      version: 1, snapshot: () => inventory.observe(),
    }))
  } catch { /* optional on older hosts */ }
  const operations = createOperations({ inventory, permissions, config, credentials: () => ctx.get('credentials'),
    passwordFor: record => resolveVmPassword(record), onPower: vmx => sshTargets.invalidate(vmx) })
  ctx.effect(() => {
    const tasks = taskCenter(inventory, diagnostics.logger)
    void tasks.ready()
    return () => tasks.close()
  }, 'vm-control: background tasks')
  if (permissions.schedule) {
    const tick = createScheduler({ inventory, config, permissions, logger: diagnostics.logger })
    ctx.effect(() => {
      const controller = new AbortController()
      const run = () => tick(undefined, controller.signal)
      const timer = setInterval(run, 60000)
      timer.unref?.()
      void run()
      return () => { clearInterval(timer); controller.abort() }
    }, 'vm-control: schedules')
  }
  if (collectMetrics && Number.isFinite(config.sampleIntervalMs) && config.sampleIntervalMs >= 5000) {
    ctx.effect(() => {
      let busy = false
      const timer = setInterval(async () => {
        if (busy) return
        busy = true
        try { await inventory.list() } catch { diagnostics.logger.warn?.('VM sampling failed') }
        finally { busy = false }
      }, Math.min(config.sampleIntervalMs, 86400000))
      timer.unref?.()
      return () => clearInterval(timer)
    }, 'vm-control: metrics')
  }

  /**
   * 权限闸门：没开就直接抛错，错误消息说明这是插件配置而不是 VMware 的拒绝。
   * @param scope - `power` / `snapshot` / `config` / `delete`。
   */
  const requirePermission = (scope) => {
    if (permissions[scope] === true) return
    throw new Error(t('vm.permissionDenied', { scope }))
  }

  /**
   * 把工具的 `execute` 包一层：失败写诊断日志，然后原样抛出。
   * @param toolName - 工具名。
   * @param execute - 原执行函数。
   * @returns 包好的执行函数。
   */
  const traceTool = (toolName, execute) => async (args, exec) => {
    try {
      return await history.trace('tool', [toolName, args?.action].filter(Boolean).join('.'), async () => {
        exec?.signal?.throwIfAborted()
        const session = exec?.agent?.session
        if (session && changesVm(toolName, args)) {
          const policy = ctx.get('sandboxPolicy')?.resolve({ session, parent: exec.parent?.token })
          if (policy?.mode === 'read-only') throw new Error(t('vm.agentReadOnly'))
        }
        try {
          return await execute(args, exec ?? {})
        } finally {
          // Preserve DSH's cancellation identity even if a worker returned a
          // structured unconfirmed result while the caller was cancelling.
          if (exec?.signal?.aborted) {
            recordOutcome({ aborted: true })
            exec.signal.throwIfAborted()
          }
        }
      })
    } catch (error) {
      if (!catalog[args?.action]) diagnostics.error('tool:' + toolName, error, { vm: args?.vm, action: args?.action })
      throw error
    }
  }

  /**
   * 注册工具：在 `textTool` 之上补上失败日志。
   * @param spec - 工具定义。
   * @returns 可直接交给 `ctx.tools.register` 的定义。
   */
  const registerTool = (spec) => textTool({ ...spec, execute: traceTool(spec.name, spec.execute) })

  /**
   * 解析一次性加密口令：只经由 DSH 凭据服务，插件不保存明文。
   *
   * 只有 vmrun 明确报「这台虚拟机是加密的」时才会被调用，因此绝大多数调用既不会读凭据，
   * 也不会让口令出现在任何命令行上。
   *
   * @param record - 插件记录（可能带 credentialRef）。
   * @returns 口令；没有配置时返回 undefined。
   */
  const resolveVmPassword = async (record) => {
    const ref = typeof record?.credentialRef === 'string' ? record.credentialRef.trim() : ''
    if (ref.length === 0) return undefined
    const credentials = ctx.get('credentials')
    if (credentials === undefined) throw new Error(t('err.credentialsAbsent', { ref }))
    const resolved = await credentials.resolve(ref)
    if (resolved === undefined || typeof resolved.value !== 'string') throw new Error(t('err.credentialUnresolved', { ref }))
    return resolved.value
  }

  /**
   * 把 vmrun 失败交给统一渲染。
   * @param result - vmrun 结果。
   * @returns 文本。
   */
  const describeFailure = (result) => vmrun.describeFailure(recordOutcome(result))
  const networks = async () => {
    const listed = await inventory.hostNetworks()
    if (!listed.ok) throw new Error(describeFailure(listed.error))
    return listed.networks.map(row => [row.name, row.type, row.subnet, row.mask, row.dhcp && 'DHCP=' + row.dhcp].filter(Boolean).join('  ')).join('\n') || t('vm.field.none')
  }
  const renderOperation = value => JSON.stringify(value, null, 2)

  // DSH treats every returned string as a successful native or PTC call.
  // Keep receipts machine-readable and propagate unsuccessful operations
  // through the host's error channel, including their recovery instructions.
  const toolResult = (value, text = renderOperation(value)) => {
    const state = outcomeState(recordOutcome(value))
    if (state === 'unconfirmed') throw new Error('[VM_UNCONFIRMED] ' + text)
    if (state === 'failed') throw new Error(text)
    return text
  }
  const toolFailure = result => toolResult({ ok: false, result }, describeFailure(result))

  /**
   * 统一的动作执行外壳：把 inventory 的异常翻成可读文本（而不是让工具直接报错），
   * 同时保证「找不到虚拟机」这类问题有明确提示。
   *
   * @param fn - 实际动作。
   * @returns 文本结果。
   */
  const guarded = async (fn) => {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof Error) throw error
      throw new Error(String(error))
    }
  }

  ctx.effect(() => ctx.tools.register(registerTool({
    name: 'vm_list',
    description: 'List VMware virtual machines on this machine with their power state, CPU/memory specification, live host-side '
      + 'resource use (CPU %, resident memory, threads), network adapters and vmx path. '
      + 'VMs are discovered from the configured search roots, so a newly created VM shows up without registration. '
      + 'Use the returned name or vmx path with vm_power, vm_snapshot and vm_config. '
      + 'Set include_guest=true only when you also need the VMware Tools state and the guest IP address: it is much slower '
      + 'because it asks each running guest. Power state and VMX details remain available independently of Tools.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        vm: {
          type: 'string',
          description: 'Only show this VM (name or vmx path). Returns the full detail view instead of the list.',
        },
        root: {
          type: 'string',
          description: 'Only show VMs whose folder is under this path. Useful when a wide search root returns too many VMs.',
        },
        include_guest: {
          type: 'boolean',
          description: 'Also query VMware Tools for the tools state and guest IP. Slow; needs running VMs with working Tools.',
        },
        include_stopped: {
          type: 'boolean',
          description: 'Include powered-off VMs. Default true; pass false to see only running, paused and suspended ones.',
        },
        show_path: {
          type: 'boolean',
          description: 'Always print the vmx path. VMs sharing a name are shown with their path regardless.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of VMs to print. Defaults to 40.',
        },
      },
    },
    execute: async (args) => guarded(async () => {
      if (typeof args.vm === 'string' && args.vm.trim().length > 0) {
        const entry = await inventory.detail(args.vm.trim(), {
          includeSnapshots: true,
          includeGuest: args.include_guest === true,
        })
        return renderDetail(entry)
      }
      const result = await inventory.list({
        includeMetrics: collectMetrics,
        includeGuest: args.include_guest === true,
        includeStopped: args.include_stopped !== false,
      })
      const root = typeof args.root === 'string' ? args.root.trim().toLowerCase() : ''
      const entries = root.length === 0
        ? result.entries
        : result.entries.filter((entry) => entry.folder.toLowerCase().startsWith(root))
      return renderList({ ...result, entries }, {
        limit: Number.isFinite(args.limit) ? Math.max(1, args.limit) : 40,
        showPaths: args.show_path === true,
      })
    }),
  })))

  ctx.effect(() => ctx.tools.register(registerTool({
    name: 'vm_power',
    description: 'Change the power state of a VMware virtual machine: start, stop, suspend, pause, unpause, reset, or report status. '
      + 'The tool checks the current state first and refuses a nonsensical transition with an explanation instead of letting vmrun fail. '
      + 'After issuing the command it waits for the state to actually change and reports the confirmed new state, because a successful '
      + 'vmrun exit only means the command was accepted — the VM can still die a second later. '
      + 'Defaults: stop/suspend/reset are soft (ask the guest to shut down), start is headless (nogui). '
      + 'Prefer gui=false: a GUI start is much slower (vmrun waits for the window), keeps a desktop session and is not needed for '
      + 'scripted work; open the VMware window separately if someone needs to watch the screen. '
      + 'When the result is unconfirmed, the command was still issued — read the state with action=status instead of resending it. '
      + 'Use wait-ready to wait for stage running, tools, guest, ip or port (TCP, default 22), or pass stage on start. '
      + 'Use guest for Tools or a reachable configured static TCP endpoint. tools strictly checks Tools. '
      + 'ipMode auto probes staticIps on the chosen port before Tools for ip/guest. Use tools or static to force a source. '
      + 'For SSH work, start without stage, then use ssh_probe on an authorized, verified target if available. '
      + 'Tools or IP wait failure does not imply power failure. Check reached and waitingFor. Never restart a shared VM to fix a readiness timeout. '
      + 'Readiness has its own timeoutMs (readyTimeoutMs after start). Power changes require permissions.power.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        vm: {
          type: 'string',
          description: 'VM name or vmx path. Names must be unique; when two VMs share a name use the path.',
        },
        action: {
          type: 'string',
          enum: ['start', 'stop', 'suspend', 'pause', 'unpause', 'reset', 'status', 'wait-ready'],
          description: 'start powers on (and resumes a suspended VM), stop powers off, suspend writes a suspend image, '
            + 'pause/unpause freezes and unfreezes without touching disk, reset restarts, status only reports.',
        },
        stage: extraProperties.stage, port: extraProperties.port, ipMode: extraProperties.ipMode, intervalMs: extraProperties.intervalMs,
        readyTimeoutMs: extraProperties.timeoutMs,
        mode: {
          type: 'string',
          enum: ['soft', 'hard'],
          description: 'How hard to stop/suspend/reset. soft asks the guest (needs VMware Tools for a clean shutdown), '
            + 'hard cuts power like pulling the plug. Defaults to soft; use hard only for a frozen guest.',
        },
        gui: {
          type: 'boolean',
          description: 'Start with the VMware window (gui) instead of headless (nogui, the default). A GUI window needs an interactive '
            + 'desktop session; under a service account it may appear on another desktop or not at all. It is also slower: vmrun may '
            + 'stay in the foreground until the window is up.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Total budget for the whole call, in milliseconds: it covers vmrun itself and the state confirmation that '
            + 'follows. Defaults to the per-action limit (30-180s; a gui start defaults to 60s). Lower it when you would rather get '
            + '"issued, not confirmed" quickly than block.',
        },
      },
      required: ['vm', 'action'],
    },
    execute: async (args, exec) => guarded(async () => {
      const action = String(args.action ?? '').toLowerCase()
      if (action === 'wait-ready') return toolResult(await operations(action, args, exec.signal, 'tool'))
      if (action !== 'status') requirePermission('power')
      if (!isPowerAction(action)) throw new Error(t('api.powerInvalidAction', { action }))
      const outcome = await inventory.power(args.vm, action, {
        mode: args.mode === 'hard' ? 'hard' : 'soft',
        gui: args.gui === true,
        timeoutMs: Number.isFinite(args.timeoutMs) ? args.timeoutMs : defaultTimeoutMs,
        signal: exec.signal,
        ready: args.stage ? { stage: args.stage, port: args.port, ipMode: args.ipMode, intervalMs: args.intervalMs, timeoutMs: args.readyTimeoutMs } : undefined,
        passwordFor: resolveVmPassword,
      })
      return toolResult(outcome, renderPowerOutcome(outcome, { describeFailure }))
    }),
  })))

  ctx.effect(() => ctx.tools.register(registerTool({
    name: 'vm_snapshot',
    description: 'Manage VMware snapshots of one virtual machine: list, create, revert or delete. '
      + 'Snapshot names must be unique within the VM. A revert discards every disk change made after that snapshot — that is the '
      + 'point of a revert, not a failure. vmrun does not store descriptions, so a description passed here is kept in the plugin '
      + 'data file and shown next to the snapshot name. Requires permissions.snapshot for create/revert/delete; listing is always allowed.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        vm: { type: 'string', description: 'VM name or vmx path.' },
        action: {
          type: 'string',
          enum: ['list', 'create', 'revert', 'delete'],
          description: 'list shows existing snapshots, create takes a new one, revert restores it, delete removes it.',
        },
        name: {
          type: 'string',
          description: 'Snapshot name. Required for create, revert and delete.',
        },
        description: {
          type: 'string',
          description: 'Optional note stored by the plugin next to the snapshot name (VMware keeps no description field).',
        },
        protect: { type: 'boolean', description: 'Before reverting, create and verify a recovery snapshot. Defaults to true. Disable only when explicitly requested.' },
        include_children: {
          type: 'boolean',
          description: 'On delete, also remove the snapshots that descend from this one. Without it VMware refuses to delete '
            + 'a snapshot that has children.',
        },
      },
      required: ['vm', 'action'],
    },
    execute: async (args, exec) => guarded(async () => {
      const action = String(args.action ?? 'list').toLowerCase()
      const vm = args.vm
      if (action === 'list') {
        const item = await inventory.resolve(vm)
        const listed = await inventory.snapshots(item.vmx)
        if (!listed.ok) return toolFailure(listed.error)
        const entry = await inventory.detail(item.vmx)
        return [entrySummary(entry), renderSnapshots(entry, listed.snapshots)].join('\n')
      }
      requirePermission('snapshot')
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      if (action === 'create') {
        const outcome = await inventory.createSnapshot(vm, name, { description: args.description, signal: exec.signal })
        if (outcome.reason === 'unconfirmed') return toolResult(outcome, t('vm.snapshotUnconfirmed'))
        if (outcome.ok !== true) return toolFailure(outcome.result)
        const item = await inventory.resolve(vm)
        const entry = await inventory.detail(item.vmx)
        return [
          t('vm.snapshotCreated', { name: entry.name, snapshot: name }),
          renderSnapshots(entry, outcome.snapshots),
        ].join('\n')
      }
      if (action === 'revert') {
        const outcome = await inventory.revertSnapshot(vm, name, { signal: exec.signal, protect: args.protect !== false })
        recordOutcome(outcome)
        if (outcome.reason === 'missing') {
          const item = await inventory.resolve(vm)
          const entry = await inventory.detail(item.vmx)
          throw new Error(t('vm.snapshotMissing', {
            name: entry.name,
            snapshot: name,
            list: outcome.available.length > 0 ? outcome.available.join(', ') : t('vm.field.none'),
          }))
        }
        const note = outcome.protection ? ' ' + t('vm.protectionSaved', { snapshot: outcome.protection }) : ''
        if (outcome.ok !== true) return toolResult(outcome, describeFailure(outcome.result) + note)
        const item = await inventory.resolve(vm)
        const entry = await inventory.detail(item.vmx)
        return t('vm.snapshotReverted', { name: entry.name, snapshot: name }) + note
      }
      if (action === 'delete') {
        const listed = await inventory.snapshots(vm)
        if (!listed.ok) return toolFailure(listed.error)
        const result = await inventory.deleteSnapshot(vm, name, {
          revision: listed.revision,
          children: args.include_children === true,
          signal: exec.signal,
        })
        if (result.ok !== true) return toolFailure(result)
        const item = await inventory.resolve(vm)
        const entry = await inventory.detail(item.vmx)
        return t('vm.snapshotDeleted', {
          name: entry.name,
          snapshot: name,
          children: args.include_children === true ? t('vm.snapshotWithChildren') : '',
        })
      }
      throw new Error(t('api.snapshotInvalidAction', { action }))
    }),
  })))

  ctx.effect(() => ctx.tools.register(registerTool({
    name: 'vm_config',
    description: 'Inspect or change virtual machine configuration, and manage the plugin inventory. '
      + 'action=show prints the VMX-derived facts (guest OS, vCPU/socket layout, memory, firmware, hardware version, NICs, disks, '
      + 'live resource use, snapshots). action=set rewrites VMX entries — vCPUs, memory, the first NIC connection type and network, '
      + 'tools.syncTime, displayName — and requires the VM to be powered off, because VMware writes the same file while it runs; '
      + 'a backup of the previous VMX is left next to it. action=networks lists host virtual networks for custom NIC mode. '
      + 'action=ssh prepares the SSH access details of a VM (alias, host, port, user, auth) for import into the dsh-ssh-vault '
      + 'plugin; it never writes into that vault itself — the user confirms the import on the settings page, because the vault is '
      + 'encrypted with ssh-vault\'s own key. '
      + 'action=register adds a vmx that lives outside the search roots; unregister drops the entry only; delete removes the VM '
      + '(trash by default, purge with files only when permissions.delete is enabled AND confirm=true). '
      + 'Host actions such as createVm, importOvf, tasks, host networking, trash, restore and audit do not require vm. Changes require confirm=true and separate scopes. '
      + 'For slow operations use background=true. An accepted task is still running. Query action=tasks with taskId from task.id. '
      + 'Only a matching task with status=succeeded confirms completion. A missing task, refusal or cancellation does not. '
      + 'Never automatically repeat a task after a timeout, lost connection or unknown result. Check the VM and destination first. '
      + 'environments lists ordered VM groups. saveEnvironment takes name and members (exact VMX paths). For edit or removeEnvironment, pass environmentId and environmentRevision from the latest list. Removing a group leaves the VMs unchanged. '
      + 'For environment actions use the reviewed subset of members in group order (reverse for stopEnvironment). They stop at the first failure or unknown outcome. '
      + 'schedules shows per-VM status and Unix times in ms. manageSchedule saves local overrides. save requires intervalMinutes, omitted keep disables pruning. remove preserves products, reset restores Loader settings. '
      + 'Use toolsHealth to check Tools and effective plugin permissions without logging in. '
      + 'listProcessesInGuest needs guest, guestMetrics needs guestExec, captureScreen needs capture. SSH login grants none of these. '
      + 'Guest actions use preconfigured credentials. Never send passwords. '
      + 'Use natBackend=vmrest with networkAdmin for NAT via an authorized local service. Check networkSettings or bridgeAdapters before Windows network changes. '
      + 'setBridgeBinding controls the VMware bridge protocol on one physical adapter. Inspect backups before migrateBackups archives missing-disk copies. '
      + 'For vmrest writes, not-sent means no request was sent. For unconfirmed, verify the network before retrying. ' + actionHelp,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'show', 'set', 'networks', 'ssh', 'register', 'unregister', 'delete', ...Object.keys(catalog)],
          description: 'list is the same output as vm_list; show details one VM; set rewrites VMX parameters; networks lists host '
            + 'virtual networks; ssh proposes the SSH fields for a dsh-ssh-vault import; register/unregister manage the plugin '
            + 'inventory; delete removes a VM.',
        },
        ...extraProperties,
        background: { type: 'boolean', description: 'Return a task receipt for creation, cloning, OVF import/export, Photon download, disk creation/maintenance, hardware upgrade, Tools installer or file/directory transfer.' },
        requestId: { type: 'string', description: 'Optional unique lowercase UUID for a task. Reuse is rejected while its record exists.' },
        vm: { type: 'string', description: 'VM name or vmx path. Required for show, set, ssh, unregister and delete.' },
        host: {
          type: 'string',
          description: 'On ssh: the address to use. Omit to ask VMware Tools for the guest IP (only possible while the VM runs).',
        },
        vmx: { type: 'string', description: 'Absolute path to a .vmx file. Required for register.' },
        name: { type: 'string', description: 'Display name recorded by the plugin. Defaults to the VMX displayName on register.' },
        display_name: { type: 'string', description: 'On set: write this value into the VMX displayName entry.' },
        cpus: {
          type: 'integer', minimum: 1, maximum: MAX_VCPUS,
          description: `On set/createVm: number of vCPUs (1-${MAX_VCPUS}). Cores per socket is clamped to fit.`,
        },
        memoryMB: {
          type: 'integer', minimum: 4, maximum: MAX_MEMORY_MB, multipleOf: 4,
          description: `On set: memory in MB (4-${MAX_MEMORY_MB}), a multiple of 4.`,
        },
        nic_mode: {
          type: 'string',
          enum: ['nat', 'bridged', 'hostonly', 'custom'],
          description: 'On set: connection type of the first NIC.',
        },
        nic_name: {
          type: 'string',
          description: 'On set: virtual network name for nic_mode=custom, e.g. VMnet2 (see action=networks).',
        },
        tools_sync_time: { type: 'boolean', description: 'On set: tools.syncTime — let VMware Tools keep guest time in sync.' },
        notes: { type: 'string', description: 'Free-form note stored by the plugin (not in the VMX).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Labels stored by the plugin.' },
        credential_ref: {
          type: 'string',
          description: 'Name of a DSH credential holding the encryption password of an encrypted VM. The plugin stores only the '
            + 'reference; vmrun receives the password on its command line only when VMware reports the VM is encrypted.',
        },
        confirm: { type: 'boolean', description: 'Required for deletion and extended changes. Confirm user intent before modifying data.' },
        purge: {
          type: 'boolean',
          description: 'On delete: also delete the VM files (vmrun deleteVM). Without it the VM folder is moved into the '
            + 'plugin trash so the deletion is reversible. Needs permissions.delete.',
        },
        keep_files: {
          type: 'boolean',
          description: 'On delete: only drop the plugin entry, leave every file on disk.',
        },
      },
      required: ['action'],
    },
    execute: async (args, exec) => guarded(async () => {
      if (catalog[args.action]) return toolResult(await operations(args.action, args, exec.signal, 'tool'))
      const action = String(args.action ?? 'list').toLowerCase()
      if (action === 'list') {
        const result = await inventory.list({ includeMetrics: collectMetrics })
        return renderList(result, { limit: 40 })
      }
      if (action === 'networks') return networks()
      if (action === 'show') {
        const entry = await inventory.detail(args.vm, { includeSnapshots: true })
        return renderDetail(entry)
      }
      if (action === 'ssh') {
        const entry = await inventory.detail(args.vm)
        let host = (typeof args.host === 'string' && args.host.trim()) || entry.staticIp || ''
        let guest = { attempted: false }
        if (host.length === 0 && entry.state === 'running') {
          const info = await inventory.guestInfo(entry.vmx)
          guest = { attempted: true, ok: info.available === true, ip: info.ip, tools: info.tools }
          if (info.available === true) host = info.ip
        }
        // 导入本身由用户在设置页确认：保险库的密文只有 ssh-vault 自己能写，
        // 模型没有那条通道，把它说清楚比让它反复尝试一个做不到的动作要好。
        const listed = await inventory.list({ includeMetrics: false })
        return renderSshPlan(buildSshPlan(entry, {
          host,
          guest,
          alias: aliasFor(entry, listed.entries),
          port: args.port,
          importAllowed: permissions.config === true && !entry.readOnly,
        }))
      }
      if (action === 'set') {
        requirePermission('config')
        const outcome = await inventory.configure(args.vm, {
          cpus: args.cpus,
          coresPerSocket: args.coresPerSocket,
          sockets: args.sockets,
          memoryMB: args.memoryMB,
          nicMode: args.nic_mode,
          nicName: args.nic_name,
          toolsSyncTime: args.tools_sync_time,
          displayName: args.display_name,
          notes: args.notes,
          tags: args.tags,
          credentialRef: args.credential_ref,
        })
        return toolResult(outcome, renderConfigOutcome(outcome))
      }
      if (action === 'register') {
        requirePermission('config')
        if (typeof args.vmx !== 'string' || args.vmx.trim().length === 0) throw new Error(t('api.vmxRequired'))
        if (!path.isAbsolute(args.vmx.trim())) throw new Error(t('api.vmxNotAbsolute', { path: args.vmx }))
        const record = await inventory.register({
          vmxPath: args.vmx,
          name: args.name,
          tags: args.tags,
          notes: args.notes,
          credentialRef: args.credential_ref,
        })
        return t('vm.registered', { name: record.name, path: record.vmx })
      }
      if (action === 'unregister') {
        requirePermission('config')
        // 名字必须在移除记录**之前**取：移除之后它可能既不在库存里也扫不到。
        const item = await inventory.resolve(args.vm)
        const entry = await inventory.detail(item.vmx).catch(() => undefined)
        const name = entry?.name ?? path.basename(item.vmx, path.extname(item.vmx))
        await inventory.unregister(item.vmx)
        return entry?.missing === true ? t('vm.unregisterMissing', { name }) : t('vm.unregistered', { name })
      }
      if (action === 'delete') {
        requirePermission('delete')
        if (args.confirm !== true) throw new Error(t('vm.deleteNeedsConfirm'))
        const mode = args.keep_files === true ? 'keep' : args.purge === true ? 'purge' : 'trash'
        const outcome = await inventory.remove(args.vm, { mode, signal: exec.signal })
        return toolResult(outcome, renderRemoveOutcome(outcome))
      }
      throw new Error(t('api.unknownAction', { action }))
    }),
  })))

  // —— 界面语言：跟随 DSH 的「设置 → 通用 → 语言」——
  //
  // 用户的显式选择由 `@deepseek-ai/dsh-client-locale` 写进 Host 设置（`locale.preference`），
  // 所以 Host 侧也能读到。settings 服务可能比本插件晚就绪，因此首次读取重试几次；
  // 之后的切换由文档更新事件驱动。
  ctx.inject(['settings'], (settingsCtx) => {
    const sync = () => {
      try {
        const preference = readLocalePreference(settingsCtx.settings)
        if (preference !== undefined) applyPreference(preference)
      } catch {
        // settings 尚未就绪：留给下一次重试或文档更新事件。
      }
    }
    settingsCtx.effect(() => {
      const off = settingsCtx.on('settings/document-updated', (namespace) => {
        if (String(namespace) !== LOCALE_SETTINGS_NAMESPACE) return
        sync()
      })
      sync()
      const timers = [250, 1000, 3000].map((delay) => {
        const timer = setTimeout(sync, delay)
        timer.unref?.()
        return timer
      })
      return () => {
        off()
        for (const timer of timers) clearTimeout(timer)
      }
    }, 'vm-control: locale preference')
  })

  // —— 设置界面的管理接口 ——
  //
  // 这条路由能开关机、改 VMX、删文件，所以必须和宿主 /api 一样过 Connection 的信任栅栏：
  // Host/Origin 校验 + 浏览器登录认证。connection 服务缺失时（非 Web 组合）退回放行，
  // 由宿主自身的鉴权层兜底。
  ctx.inject(['webServer'], (webCtx) => {
    const api = createVmApi({
      inventory,
      store,
      permissions,
      operations, config, sshTargets,
      dataDir,
      diagnostics,
      logger: diagnostics.logger,
      pluginVersion: async () => {
        try {
          return JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8')).version ?? 'unknown'
        } catch {
          return 'unknown'
        }
      },
      requestRejection: (req) => ctx.get('connection')?.requestRejection?.(req),
      passwordFor: resolveVmPassword,
    })
    webCtx.effect(() => webCtx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: api }))
  })

  // —— 对话里的 `/vm` 快捷调用 ——
  ctx.inject(['commands'], (cmdCtx) => {
    /** 当前 `/vm` 的注销句柄。 */
    let disposeCommand

    /**
     * 命令定义做成工厂函数：`description` 与 `input.hint` 是注册时捕获的静态字符串，
     * 语言切换时要换一份定义才能让 `/` 菜单跟着变。
     */
    const definition = () => ({
      name: 'vm',
      description: t('cmd.description'),
      input: { hint: t('cmd.hint') },
      handler: async (invocation) => {
        const raw = String(invocation.rawInput ?? '').trim()
        let parsed
        try { parsed = parseCommand(raw) } catch (error) { return { kind: 'error', text: error.message } }
        return history.trace('command', parsed.action, async () => {
          const usage = t('cmd.usage')
          try {
            invocation.signal?.throwIfAborted()
            if (raw.length === 0) {
              const result = await inventory.list({ includeMetrics: collectMetrics })
              if (result.entries.length === 0) {
                return { kind: 'error', text: [t('cmd.empty'), ...(result.notes ?? []).map((note) => note.path)].join('\n') }
              }
              return { kind: 'success', text: renderList(result, { limit: 40 }) }
            }
            const { ref, action, rest } = parsed
            if (action === 'help') return { kind: 'success', text: usage + '\n' + actionHelp }
            if (action === 'networks') return { kind: 'success', text: await networks() }
            if (action === 'set') {
              requirePermission('config')
              const args = commandArgs(action, rest)
              if (args.confirm !== true) throw new Error(t('api.confirmRequired'))
              const { cpus, sockets, coresPerSocket, memoryMB, toolsSyncTime, displayName, nicMode, nicName, notes, tags } = args
              const result = await inventory.configure(ref, { cpus, sockets, coresPerSocket, memoryMB, toolsSyncTime, displayName, nicMode, nicName, notes, tags })
              return { kind: result.ok ? 'success' : 'error', text: renderConfigOutcome(result) }
            }
            if (catalog[action]) {
              const result = await operations(action, { ...commandArgs(action, rest), id: ref, vm: ref }, invocation.signal, 'command')
              const state = outcomeState(result)
              return { kind: ['failed', 'unconfirmed'].includes(state) ? 'error' : 'success', text: renderOperation(result) }
            }
            if (action === 'status' || action === 'show') {
              const entry = await inventory.detail(ref, { includeSnapshots: true })
              if (action === 'status' && entry.stateVerified === false) {
                recordOutcome({ status: 'unknown' })
                return { kind: 'error', text: t('vm.statusUnknown') }
              }
              return { kind: 'success', text: renderDetail(entry) }
            }
            if (action === 'snapshots' || action === 'snaps') {
              const item = await inventory.resolve(ref)
              const listed = await inventory.snapshots(item.vmx)
              const entry = await inventory.detail(item.vmx)
              return { kind: listed.ok ? 'success' : 'error', text: [entrySummary(entry), renderSnapshots(entry, listed.snapshots)].join('\n') }
            }
            if (action === 'snap' || action === 'snapshot') {
              requirePermission('snapshot')
              if (rest.length === 0) return { kind: 'error', text: t('api.snapshotNameRequired') }
              const outcome = await inventory.createSnapshot(ref, rest, { signal: invocation.signal })
              if (recordOutcome(outcome).reason === 'unconfirmed') return { kind: 'error', text: t('vm.snapshotUnconfirmed') }
              if (outcome.ok !== true) return { kind: 'error', text: describeFailure(outcome.result) }
              const item = await inventory.resolve(ref)
              const entry = await inventory.detail(item.vmx)
              return { kind: 'success', text: [t('vm.snapshotCreated', { name: entry.name, snapshot: rest }), renderSnapshots(entry, outcome.snapshots)].join('\n') }
            }
            if (action === 'delete' || action === 'rm') {
              // 命令是用户直接敲的，不是模型生成的；仍然要求再写一个词，避免误触。
              if (rest !== 'confirm') return { kind: 'error', text: t('vm.deleteNeedsConfirm') }
              requirePermission('delete')
              const outcome = await inventory.remove(ref, { mode: 'trash', signal: invocation.signal })
              return { kind: outcome.ok ? 'success' : 'error', text: renderRemoveOutcome(outcome) }
            }
            if (isPowerAction(action) || action === 'resume') {
              requirePermission('power')
              const normalizedAction = action === 'resume' ? 'unpause' : action
              const outcome = await inventory.power(ref, normalizedAction, { passwordFor: resolveVmPassword, signal: invocation.signal })
              return {
                kind: recordOutcome(outcome).ok ? 'success' : 'error',
                text: renderPowerOutcome(outcome, { describeFailure }),
              }
            }
            return { kind: 'error', text: t('cmd.unknownAction', { action, usage }) }
          } catch (error) {
            if (!catalog[parsed.action]) diagnostics.error('command:vm', error)
            const message = error instanceof Error ? error.message : String(error)
            return { kind: 'error', text: `${message}\n${usage}` }
          }
        })
      },
    })

    /** 注册（或按当前语言重新注册）`/vm`。 */
    const registerCommand = () => {
      disposeCommand?.()
      disposeCommand = cmdCtx.commands.register(definition())
    }
    registerCommand()

    cmdCtx.effect(() => {
      const off = onLocaleChange(() => registerCommand())
      return () => {
        off()
        disposeCommand?.()
      }
    }, 'vm-control: localized command definition')
  })

  /** 关闭时释放诊断的挂起写入（无资源需要显式回收，这里只留一个明确的生命周期点）。 */
  ctx.effect(() => () => {
    void diagnostics.status().catch(() => undefined)
  }, 'vm-control: diagnostics flush')
}

/**
 * 暴露状态词，供测试与外部扩展复用。
 * @param state - 状态名。
 * @returns 当前语言标签。
 */
export { stateLabel }
