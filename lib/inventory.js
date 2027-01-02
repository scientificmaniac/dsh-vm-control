/**
 * 虚拟机库存：把「磁盘上的 vmx 文件」「VMware 认为在运行什么」「插件记住了什么」
 * 这三份事实合成一张表。
 *
 * 三份事实的来源和可信度各不相同，因此各自的取舍在下面每处都有交代：
 *
 * - **磁盘**是权威的来源。搜索目录里的 `*.vmx` 都会被扫出来（深度有限），所以新装一台
 *   虚拟机不需要先「登记」；登记只是为了让不在搜索目录里的虚拟机也能被管到。
 * - **`vmrun list`** 只回答「谁在运行」。它把暂停中的虚拟机也算运行中，也不告诉你
 *   「挂起」（挂起是关机状态，只是带着 .vmss 镜像），于是运行态要靠 `vmrun list` +
 *   `.lck` 目录 + `.vmss` 文件三者合起来判断。
 * - **插件自己的记录**负责那些 VMware 不存的东西：备注、标签、快照说明，以及「这台是
 *   被插件暂停的」。最后一项不是冗余——没有它，「暂停」和「运行」在界面上就分不开。
 *
 * 所有动作方法都返回结构化结果，文案由 `lib/format.js` 生成：同一份数据既要给模型看，
 * 也要给设置页看，把渲染集中在一处才不会两边说法不一致。
 *
 * @module dsh-vm-control/inventory
 */

import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { readdir, stat } from 'node:fs/promises'
import { inspect, inside } from './files.js'
import { LOCAL_TRASH, moveToTrash } from './recovery.js'
import { cpuTopology, hardwareUpdates, MAX_MEMORY_MB, MAX_VCPUS } from './hardware.js'
import { integer, validateReady, waitReady } from './readiness.js'
import { recordTarget } from './history.js'
import path from 'node:path'
import { isIP } from 'node:net'
import { readVmx, writeVmx } from './vmx.js'
import { collectProcessMetrics, indexSamples } from './metrics.js'
import { vmxKey, guestProfile } from './store.js'
import { sshVmKey, sshInstance } from './ssh-target.js'
import { t } from './i18n.js'

function snapshotRevision(rows) {
  const tree = rows.map(s => [s.name, s.depth ?? 0, !!s.current])
  return createHash('sha256').update(JSON.stringify(tree)).digest('hex')
}

function verifyRevision(rows, revision) {
  if (revision !== undefined && revision !== snapshotRevision(rows)) throw new Error(t('vm.treeChanged'))
}

/** 默认扫描深度：`根/vm名/vm.vmx` 是两层，留一层余量给 `根/分类/vm名/vm.vmx`。 */
export const DEFAULT_SCAN_DEPTH = 3
/** 单次扫描的目录项上限：防止有人把搜索目录指到整个磁盘。 */
const MAX_SCAN_ENTRIES = 20000
/** 扫描结果缓存时长。 */
const SCAN_TTL_MS = 8000
/** 运行态缓存时长：比扫描短得多，因为它才是「实时」的那一半。 */
const RUNNING_TTL_MS = 1500
/** 占用采集缓存时长。 */
const METRICS_TTL_MS = 2500
/**
 * 刚写入的暂停标记在这段时间内直接信任：pause/unpause 的状态确认紧跟在命令之后，
 * 此时 Tools 的读数可能还是旧值。超过之后必须用 Tools 状态复核，外部恢复过的虚拟机
 * 才能从 paused 纠正回来。
 */
const PAUSE_TRUST_MS = 5000

/**
 * 电源动作之后，等待状态到位的最长时限。
 *
 * 这段时间只用于「确认」，不用于让 vmrun 慢慢返回：启动本身有它自己的超时。
 */
const CONFIRM_BUDGET_MS = 45000

/**
 * 状态确认的最短窗口。
 *
 * 即使 vmrun 已经把预算花光，也要给状态查询留出这么一点时间：`vmrun list` 往往就是
 * 在 vmrun 返回后的几百毫秒内才反映出新状态，一次都不查就报「未确认」是假阴性。
 */
const MIN_CONFIRM_WINDOW_MS = 5000

/** 电源动作 → 允许的起始状态。`suspended` 的虚拟机用 `start` 唤醒，这是 vmrun 的语义。 */
const POWER_GUARDS = Object.freeze({
  start: ['stopped', 'suspended'],
  stop: ['running', 'paused'],
  suspend: ['running'],
  pause: ['running'],
  unpause: ['paused', 'running'],
  reset: ['running', 'paused'],
})

/** 电源动作完成后应该看到的状态。 */
const POWER_TARGET = Object.freeze({
  start: 'running',
  stop: 'stopped',
  suspend: 'suspended',
  pause: 'paused',
  unpause: 'running',
  reset: 'running',
})

/** 与界面无关的噪声目录：扫到它们既慢又没有 vmx。 */
const SKIP_DIRS = new Set([LOCAL_TRASH, 'node_modules', '.git', '$recycle.bin', 'system volume information', 'windows', 'program files', 'program files (x86)'])

/**
 * 深度优先扫描一个目录，收集 vmx 文件。
 *
 * @param root - 起始目录。
 * @param options - 深度与上限。
 * @returns `{ vmxFiles, truncated }`。
 */
export async function scanRoot(root, { depth = DEFAULT_SCAN_DEPTH, maxEntries = MAX_SCAN_ENTRIES } = {}) {
  const found = []
  let visited = 0
  let truncated = false
  const walk = async (dir, level) => {
    if (level > depth || truncated) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      visited += 1
      if (visited > maxEntries) {
        truncated = true
        return
      }
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase()
        if (SKIP_DIRS.has(lower) || lower.endsWith('.lck')) continue
        await walk(full, level + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (!/\.vmx$/i.test(entry.name)) continue
      // VMware 自己会留下 `vmx~` 之类的备份文件；`.vmx` 严格结尾已经把它们排除。
      found.push(full)
    }
  }
  await walk(root, 0)
  return { vmxFiles: found, truncated }
}

/**
 * 判断一个路径是否存在（不抛错）。
 * @param target - 路径。
 * @returns 存在时为 true。
 */
async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/**
 * 判断一台虚拟机是否有挂起镜像。
 *
 * 这里**不能**只找 `<name>.vmss`：VMware 实际写的是 `<name>-<hash>.vmss`
 * （例如 `CentOS 7-b846c30e.vmss`），哈希由 VMware 自己生成、不写在 vmx 里，因此
 * 只能按目录扫。早期实现只看 `<name>.vmss`，结果所有挂起状态都被显示成「已停止」，
 * 连带让「已挂起」这个状态词在真实机器上从未出现过。
 *
 * 顺序上先试精确文件名（有些场合 VMware 确实这样写），再退回按前缀扫描。
 *
 * @param vmxPath - vmx 绝对路径。
 * @returns 存在挂起镜像时为 true。
 */
async function hasSuspendImage(vmxPath) {
  const parsed = path.parse(vmxPath)
  if (await exists(path.join(parsed.dir, `${parsed.name}.vmss`))) return true
  let entries
  try {
    entries = await readdir(parsed.dir)
  } catch {
    // 目录读不了：当作没有挂起镜像，让上层按「已停止」处理即可。
    return false
  }
  // 前缀必须带上 `-`：否则 `CentOS 7 最小系统.vmx` 会误命中 `CentOS 7-b846c30e.vmss`。
  const prefix = `${parsed.name}-`
  return entries.some((entry) => entry.toLowerCase().startsWith(prefix.toLowerCase()) && /\.vmss$/i.test(entry))
}

/** 虚拟机库存与生命周期操作。 */
export class Inventory {
  #store
  #vmrun
  #logger
  #scanDepth
  #trashDir
  #collectMetrics
  #scanCache = null
  #scanCacheAt = 0
  #runningCache = null
  #runningCacheAt = 0
  #metricsCache = null
  #metricsCacheAt = 0
  #mutating = new Set()

  /**
   * @param options - 依赖与配置。
   * @param options.store - 数据存储。
   * @param options.vmrun - vmrun 封装。
   * @param options.trashDir - 「移到回收站」的目标目录。
   * @param options.scanDepth - 搜索目录的扫描深度。
   * @param options.metrics - 是否允许采集宿主进程占用（关掉后列表不再问 PowerShell）。
   * @param options.logger - 可选日志接口。
   */
  constructor({ store, vmrun, trashDir, scanDepth = DEFAULT_SCAN_DEPTH, metrics = true, logger, policy = {}, history } = {}) {
    this.history = history
    const paths = list => {
      if (!Array.isArray(list) || list.some(p => typeof p !== 'string' || !path.isAbsolute(p))) throw new Error('VM policy requires absolute VMX paths')
      return new Set(list.map(p => path.resolve(p)))
    }
    this.staticIps = new Map()
    for (const [vmx, ip] of Object.entries(policy.staticIps ?? {})) {
      if (!path.isAbsolute(vmx) || typeof ip !== 'string' || !isIP(ip)) throw new Error('staticIps requires absolute VMX paths and literal IP addresses')
      this.staticIps.set(vmxKey(vmx), ip)
    }
    this.allowed = policy.allowVms === undefined ? null : paths(policy.allowVms)
    this.readOnly = policy.readOnly === true
    this.readOnlyVms = new Set([...paths(policy.readOnlyVms ?? [])].map(vmxKey))
    this.#store = store
    this.#vmrun = vmrun
    this.#trashDir = trashDir
    this.#scanDepth = Number.isFinite(scanDepth) && scanDepth >= 0 ? scanDepth : DEFAULT_SCAN_DEPTH
    this.#collectMetrics = metrics === true
    this.#logger = logger
  }

  visible(vmx) {
    if (!vmx) return !this.allowed
    if (path.resolve(vmx).toLowerCase().split(path.sep).includes(LOCAL_TRASH)) return false
    return (!this.allowed || this.allowed.has(path.resolve(vmx))) && !inside(this.#trashDir, vmx)
  }

  writable(vmx) {
    return !this.readOnly && this.visible(vmx) && !this.readOnlyVms.has(vmxKey(vmx))
  }

  assertWritable(vmx) {
    recordTarget(vmx)
    if (!this.writable(vmx)) throw new Error(t('vm.permissionDenied', { scope: 'readOnly/allowVms' }))
  }

  async exclusive(vmx, task) {
    const key = vmxKey(vmx)
    if (this.#mutating.has(key)) throw new Error('VM is busy')
    this.#mutating.add(key)
    try { return await task() } finally { this.#mutating.delete(key) }
  }

  // A powered-off Workstation VM can retain an entire .vmx.lck/M*.lck
  // directory. Never delete it. Require positive evidence from a fresh list.
  async verifyStopped(vmx, signal) {
    signal?.throwIfAborted()
    const running = await this.#vmrun.list({ refresh: true, signal })
    if (!running.ok || !Array.isArray(running.vms) || running.vms.some(v => vmxKey(v) === vmxKey(vmx))
      || !(await inspect(vmx))?.isFile() || await hasSuspendImage(vmx)) throw new Error('VM must be powered off and verified by vmrun')
    const files = await readdir(path.dirname(vmx))
    if (files.some(f => /\.(?:vmdk|vmem|vmss)\.lck$/i.test(f))) throw new Error('Disk or memory lock still present')
    signal?.throwIfAborted()
  }

  async requireStopped(vmx, signal) {
    this.assertWritable(vmx)
    await this.verifyStopped(vmx, signal)
  }

  waitReady(ref, options) { return waitReady(this, ref, options) }

  /** 回收站目录。 */
  get trashDir() {
    return this.#trashDir
  }

  /** vmrun 封装（设置接口用它渲染失败、读能力表）。 */
  get vmrun() {
    return this.#vmrun
  }

  /** 数据存储（设置接口改搜索目录时用）。 */
  get store() {
    return this.#store
  }

  /** 搜索目录（含是否存在的判断）。 */
  async roots() {
    const roots = await this.#store.roots()
    return Promise.all(roots.map(async (root) => ({ path: root, exists: await exists(root) })))
  }

  /**
   * 扫描全部搜索目录（带缓存）。
   * @param options - `refresh` 跳过缓存。
   * @returns `{ files, notes }`；`notes` 是「目录不存在 / 扫描被截断」这类需要告知用户的事实。
   */
  async #scan({ refresh = false } = {}) {
    const now = Date.now()
    if (refresh !== true && this.#scanCache !== null && now - this.#scanCacheAt < SCAN_TTL_MS) return this.#scanCache
    const roots = await this.roots()
    const files = []
    const notes = []
    for (const root of roots) {
      if (root.exists !== true) {
        notes.push({ kind: 'root-missing', path: root.path })
        continue
      }
      const result = await scanRoot(root.path, { depth: this.#scanDepth })
      files.push(...result.vmxFiles.filter(file => this.visible(file)))
      if (result.truncated === true) notes.push({ kind: 'scan-truncated', path: root.path, depth: this.#scanDepth })
    }
    const value = { files, notes }
    this.#scanCache = value
    this.#scanCacheAt = now
    return value
  }

  /**
   * 当前运行中的虚拟机集合（vmx 小写路径）。
   * @param options - `refresh` 跳过缓存。
   * @returns `{ ok, set, error }`。
   */
  async #running({ refresh = false } = {}) {
    const now = Date.now()
    if (refresh !== true && this.#runningCache !== null && now - this.#runningCacheAt < RUNNING_TTL_MS) return this.#runningCache
    const listed = await this.#vmrun.list({ refresh })
    const set = new Set(listed.vms.map((vmx) => vmxKey(vmx)))
    const value = { ok: listed.ok, set, paths: listed.vms.filter(vmx => this.visible(vmx)), error: listed.error }
    this.#runningCache = value
    this.#runningCacheAt = now
    return value
  }

  /**
   * 宿主进程占用（vmx 小写路径 → 样本）。
   * @param options - `enabled` 为 false 时直接返回空表。
   * @returns `{ ok, map, error }`。
   */
  async #metrics({ enabled = true, refresh = false, running } = {}) {
    if (enabled !== true || this.#collectMetrics !== true) return { ok: true, disabled: true, map: new Map() }
    const key = JSON.stringify(running.paths)
    const now = Date.now()
    if (refresh !== true && this.#metricsCache?.key === key && now - this.#metricsCacheAt < METRICS_TTL_MS) return this.#metricsCache
    const collected = await collectProcessMetrics({ runningPaths: running.paths })
    const map = indexSamples(collected.samples ?? [])
    const missing = running.paths.some(vmx => !map.has(vmxKey(vmx)))
    const error = collected.error && collected.error !== 'unmapped' ? collected.error
      : missing ? t('vm.metricsUnmapped') : undefined
    const value = { key, ok: !error, map, error }
    this.#metricsCache = value
    this.#metricsCacheAt = now
    return value
  }

  /** 让下一次读取一定重新问 VMware。 */
  invalidate() {
    this.#scanCache = null
    this.#scanCacheAt = 0
    this.#vmrun.invalidateList?.()
    this.#runningCache = null
    this.#runningCacheAt = 0
    this.#metricsCache = null
    this.#metricsCacheAt = 0
  }

  /**
   * 列出全部已知虚拟机。
   *
   * @param options - 过滤与开关。
   * @param options.refresh - 跳过缓存。
   * @param options.includeMetrics - 是否采集占用（默认 true）。
   * @param options.includeGuest - 是否向 VMware Tools 询问客户机信息（慢，默认 false）。
   * @param options.includeStopped - 是否包含已停止的虚拟机（默认 true）。
   * @returns `{ entries, roots, notes, running, metricsOk, vmrun }`。
   */
  async list({ refresh = false, includeMetrics = true, includeGuest = false, includeStopped = true } = {}) {
    const active = this.#running({ refresh })
    const [scan, registered, running, metrics, vmrun] = await Promise.all([
      this.#scan({ refresh }),
      this.#store.listVms().then(rows => rows.filter(row => this.visible(row.vmx))),
      active,
      active.then(running => this.#metrics({ enabled: includeMetrics, refresh, running })),
      this.#vmrun.probe(),
    ])

    /** 小写路径 → 记录；扫描到的与登记的合并，登记的优先（它带着备注等元数据）。 */
    const merged = new Map()
    for (const record of registered) merged.set(vmxKey(record.vmx), { vmx: record.vmx, record })
    for (const file of scan.files) {
      const key = vmxKey(file)
      if (!merged.has(key)) merged.set(key, { vmx: file, record: undefined })
    }

    const entries = []
    for (const item of merged.values()) {
      const entry = await this.#describeItem(item, { running, metrics, includeGuest })
      if (includeStopped !== true && entry.state === 'stopped') continue
      entries.push(entry)
    }
    entries.sort((a, b) => {
      // 运行中的排在前面：一张关心「现在怎么样」的列表，把已关机的混在中间没有意义。
      const rank = (entry) => (entry.state === 'running' || entry.state === 'paused' ? 0 : entry.state === 'suspended' ? 1 : 2)
      const delta = rank(a) - rank(b)
      return delta !== 0 ? delta : String(a.name).localeCompare(String(b.name))
    })

    await this.history?.sample(entries)
    return {
      entries,
      roots: scan.notes,
      notes: scan.notes,
      runningOk: running.ok,
      runningError: running.error,
      metricsOk: metrics.ok,
      metricsError: metrics.error,
      vmrun,
    }
  }

  /**
   * 把一条候选整理成视图。
   * @param item - `{ vmx, record }`。
   * @param context - 运行集合与占用。
   * @returns 视图对象。
   */
  async #describeItem(item, { running, metrics, includeGuest = false }) {
    const vmx = item.vmx
    const record = item.record
    const stateInfo = await this.#stateOf(vmx, running, record)
    const state = stateInfo.state
    const base = {
      id: vmx,
      sshKey: sshVmKey(vmx),
      sshInstance: '',
      staticIp: this.staticIps.get(vmxKey(vmx)),
      vmx,
      folder: path.dirname(vmx),
      name: record?.name ?? path.basename(vmx, path.extname(vmx)),
      readOnly: !this.writable(vmx),
      registered: record !== undefined,
      missing: state === 'missing',
      state,
      stateVerified: stateInfo.verified,
      stateSource: stateInfo.source,
      observed: stateInfo.observed,
      stateError: stateInfo.error,
      tags: record?.tags ?? [],
      notes: record?.notes ?? '',
      credentialRef: record?.credentialRef ?? '',
      pausedAt: stateInfo.pausedAt ?? (record?.pausedAt ?? ''),
      snapshotNotes: record?.snapshots ?? {},
      guestOS: '',
      guestDistro: '',
      guestFamily: 'other',
      cpus: 0,
      coresPerSocket: 1,
      sockets: 0,
      memoryMB: 0,
      firmware: 'bios',
      hwVersion: '',
      toolsSyncTime: false,
      encrypted: false,
      annotation: '',
      nics: [],
      disks: [],
      resources: undefined,
      guest: undefined,
    }
    if (state === 'missing') return base
    let file
    try {
      file = await readVmx(vmx)
    } catch (error) {
      this.#logger?.warn?.(`vm-control: cannot read ${vmx}: ${error instanceof Error ? error.message : String(error)}`)
      return { ...base, state: 'missing', missing: true, stateVerified: true, stateSource: 'filesystem', observed: 'missing', stateError: undefined }
    }
    const active = state === 'running' || state === 'paused'
    const sample = active ? metrics.map.get(vmxKey(vmx)) : undefined
    const entry = {
      ...base,
      name: record?.name && record.name.length > 0 ? record.name : file.info.displayName,
      guestOS: file.info.guestOS,
      guestDistro: file.info.guestDistro,
      sshInstance: sshInstance(file.info.uuid),
      guestFamily: file.info.guestFamily,
      cpus: file.info.cpus,
      coresPerSocket: file.info.coresPerSocket,
      sockets: file.info.sockets,
      memoryMB: file.info.memoryMB,
      firmware: file.info.firmware,
      secureBoot: file.info.secureBoot,
      vtpm: file.info.vtpm,
      hwVersion: file.info.hwVersion,
      toolsSyncTime: file.info.toolsSyncTime,
      encrypted: file.info.encrypted || file.info.guestOS === 'vmware-encrypted',
      annotation: file.info.annotation,
      nics: file.info.nics,
      disks: file.info.disks,
      sharedFolders: file.info.sharedFolders,
      metricsError: active && !sample && !metrics.disabled ? metrics.error ?? t('vm.metricsUnmapped') : undefined,
      alerts: sample ? this.history?.alerts(sample) : [],
      resources: sample === undefined
        ? undefined
        : {
            pid: sample.pid,
            source: sample.source,
            cpuPercent: sample.cpuPercent,
            cpuPercentRaw: sample.cpuPercentRaw,
            workingSetBytes: sample.workingSetBytes,
            privateBytes: sample.privateBytes,
            threads: sample.threads,
            ioReadBytesPerSecond: sample.ioReadBytesPerSecond,
            ioWriteBytesPerSecond: sample.ioWriteBytesPerSecond,
            elapsedSeconds: sample.elapsedSeconds,
          },
      snapshotCount: record === undefined ? undefined : Object.keys(record.snapshots ?? {}).length,
    }
    if (includeGuest === true && state === 'running') {
      entry.guest = await this.guestInfo(vmx, { record })
    }
    return entry
  }

  /**
   * 判断一台虚拟机的状态。
   *
   * 顺序是有意义的：先信 `vmrun list`（VMware 自己的话），再信锁目录（正在切换），
   * 最后看挂起镜像。
   *
   * @param vmxPath - vmx 路径。
   * @param running - 运行集合。
   * @param record - 插件记录（用于暂停标记）。
   * @returns `{ state, verified, source, observed, error, pausedAt }`。
   */
  async #stateOf(vmxPath, running, record, passive = false) {
    // 文件不存在是确定事实，不依赖 vmrun list 是否成功。
    if (!(await exists(vmxPath))) {
      return { state: 'missing', verified: true, source: 'filesystem', observed: 'missing', error: undefined, pausedAt: record?.pausedAt ?? '' }
    }
    const key = vmxKey(vmxPath)
    const suspended = await hasSuspendImage(vmxPath)
    if (running.ok !== true) {
      // VMware 查询失败时，旧的文件启发式只能作为推断（observed），不能对外报成确定状态。
      // 同理也不能据此清除插件的暂停标记：清错了会把暂停中的虚拟机显示成运行中。
      const heuristic = running.set.has(key) || await exists(`${vmxPath}.lck`)
      const observed = heuristic ? (record?.pausedAt ? 'paused' : 'running') : (suspended ? 'suspended' : 'stopped')
      return { state: 'unknown', verified: false, source: 'unverified', observed, error: running.error, pausedAt: record?.pausedAt ?? '' }
    }
    if (running.set.has(key)) {
      if (record?.pausedAt) {
        const stillPaused = passive || await this.#pauseStillValid(vmxPath, record.pausedAt)
        if (stillPaused) {
          return { state: 'paused', verified: true, source: 'vmrun+record', observed: 'paused', error: undefined, pausedAt: record.pausedAt }
        }
        // Tools 明确报告客户机正在运行：外部已经恢复/重启，过期的暂停标记已在上方条件清除。
        return { state: 'running', verified: true, source: 'vmrun+tools', observed: 'running', error: undefined, pausedAt: '' }
      }
      return { state: 'running', verified: true, source: 'vmrun', observed: 'running', error: undefined, pausedAt: '' }
    }
    // `vmrun list` 成功时它就是权威。残留的 `.vmx.lck` 目录**不能**当成「正在运行」：
    // VMware 崩溃或强制关机后不会清理它，按锁判断会把一堆关机的虚拟机显示成运行中
    // （真实机器上第一次跑联调就踩到了这一点）。只在列表读失败时才退回文件的启发式。
    if (!passive && record?.pausedAt) await this.#clearPaused(vmxPath, record.pausedAt)
    const state = suspended ? 'suspended' : 'stopped'
    return { state, verified: true, source: 'vmrun', observed: state, error: undefined, pausedAt: '' }
  }

  /**
   * 复核插件的暂停标记是否仍然成立。
   *
   * `vmrun list` 对暂停中的虚拟机也报运行中，单靠它分不开 paused 与 running。
   * 这里用 `checkToolsState` 作为客户机是否真的在执行的证据：刚写入的标记直接信任，
   * 之后 Tools 明确回答 running 才认定暂停已过期；Tools 未就绪 / 查询失败 / 方法缺失时
   * 保留插件记忆，宁可继续显示 paused 也不误报 running。
   * @param vmxPath - vmx 路径。
   * @param pausedAt - 记录里的暂停时间。
   * @returns 暂停标记是否仍然有效。
   */
  async #pauseStillValid(vmxPath, pausedAt) {
    const markedAt = Date.parse(pausedAt)
    if (Number.isFinite(markedAt) && Date.now() - markedAt < PAUSE_TRUST_MS) return true
    let tools
    try {
      if (typeof this.#vmrun.toolsState !== 'function') return true
      tools = await this.#vmrun.toolsState(vmxPath)
    } catch {
      return true
    }
    const guest = tools?.ok === true ? String(tools.state ?? '').trim().toLowerCase() : ''
    if (guest !== 'running') return true
    await this.#clearPaused(vmxPath, pausedAt)
    return false
  }

  /** 条件清除暂停标记：仅当 store 里仍是同一个 pausedAt 时才清，避免覆盖期间新写入的暂停。 */
  async #clearPaused(vmxPath, pausedAt) {
    try {
      const current = await this.#store.get(vmxPath)
      if (current?.pausedAt === pausedAt) await this.#store.setPaused(vmxPath, false)
    } catch (error) {
      // 清理过期标记失败不应中断列表；状态本身仍由 Tools 证据纠正，下次读取再试。
      this.#logger?.warn?.(`vm-control: cannot clear paused mark for ${vmxPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * 把用户给的引用解析成一台虚拟机。
   *
   * 接受三种写法：vmx 绝对路径、插件 id（就是 vmx 路径）、以及虚拟机名。名字冲突时
   * 不猜——把候选列出来让调用方改用路径，猜错的下场可能是关错机器。
   *
   * @param ref - 引用。
   * @throws 找不到或有歧义时抛错（消息已本地化）。
   * @returns `{ vmx, record }`。
   */
  async resolve(ref) {
    const text = typeof ref === 'string' ? ref.trim() : ''
    if (text.length === 0) throw new Error(t('api.vmRequired'))
    const known = await this.#known()
    const byPath = known.get(vmxKey(text))
    if (byPath !== undefined) { recordTarget(byPath.vmx); return byPath }
    const lower = text.toLowerCase()
    const byName = [...known.values()].filter((item) => item.name.toLowerCase() === lower
      || path.basename(item.vmx, path.extname(item.vmx)).toLowerCase() === lower)
    if (byName.length === 1) { recordTarget(byName[0].vmx); return byName[0] }
    if (byName.length > 1) {
      throw new Error(t('vm.ambiguous', { ref: text, list: byName.map((item) => item.vmx).join(' | ') }))
    }
    const names = [...known.values()].map((item) => item.name).sort()
    throw new Error(t('vm.notFound', {
      ref: text,
      hint: names.length > 0 ? t('vm.knownVms', { list: names.join(', ') }) : t('vm.knownVmsEmpty'),
    }))
  }

  /**
   * 全部已知虚拟机（登记 + 扫描），以小写路径为键。
   * @returns Map。
   */
  async #known({ names = true } = {}) {
    const [scan, registered] = await Promise.all([this.#scan(), this.#store.listVms().then(rows => rows.filter(row => this.visible(row.vmx)))])
    const map = new Map()
    for (const record of registered) {
      map.set(vmxKey(record.vmx), { vmx: record.vmx, record, name: record.name })
    }
    for (const file of scan.files) {
      const key = vmxKey(file)
      if (map.has(key)) continue
      if (!names) {
        map.set(key, { vmx: file })
        continue
      }
      // 名字必须与列表里显示的一致，否则「关掉 Kali Linux」会因为手里只有文件名而找不到。
      // vmx 读取有 mtime 缓存，这里多读一次不会变成重复 I/O。
      let name = path.basename(file, path.extname(file))
      try {
        const parsed = await readVmx(file)
        if (parsed.info.displayName.length > 0) name = parsed.info.displayName
      } catch {
        // 读不了就退回文件名：至少路径仍可用来定位。
      }
      map.set(key, { vmx: file, record: undefined, name })
    }
    return map
  }

  async observe() {
    const known = await this.#known({ names: false })
    if (!known.size) return { vms: [], partial: !!this.#scanCache?.notes.length }
    const running = await this.#running()
    const vms = []
    for (const { vmx, record } of known.values()) {
      if (!this.visible(vmx)) continue
      if (vms.length >= 512) return { vms, partial: true }
      // A pause marker may be stale. Never call Tools or clear it here.
      const info = await this.#stateOf(vmx, running, record, true)
      const file = info.state === 'missing' ? null : await readVmx(vmx).catch(() => null)
      vms.push({
        key: sshVmKey(vmx), instance: sshInstance(file?.info.uuid),
        name: record?.name || file?.info.displayName || path.basename(vmx, path.extname(vmx)),
        state: file || info.state === 'missing' ? info.state : 'unknown',
        source: file || info.state === 'missing' ? info.source : 'unverified',
      })
    }
    return { vms, partial: !running.ok || this.#scanCache?.notes.length > 0 }
  }

  // Resolve a group against one inventory snapshot without listing Tools,
  // reading every VMX for its display name or doing N full scans.
  async knownVmPaths() {
    const known = await this.#known({ names: false })
    return new Set([...known.values()].map(item => item.vmx))
  }

  // No path or name resolution from a different plugin. The caller provides
  // opaque keys and the inventory remains the authority for allowVms.
  async sshItems(keys) {
    const wanted = new Set(keys)
    const items = []
    for (const item of (await this.#known({ names: false })).values()) {
      const key = sshVmKey(item.vmx)
      if (wanted.has(key) && this.visible(item.vmx)) items.push({ ...item, key })
    }
    return items
  }

  /**
   * 读一台虚拟机的详情。
   * @param ref - 引用。
   * @param options - 是否附带快照与客户机信息。
   * @returns 视图对象（可能带 `snapshots` / `guest`）。
   */
  async detail(ref, { includeSnapshots = false, includeGuest = false } = {}) {
    const item = await this.resolve(ref)
    const running = await this.#running()
    const metrics = await this.#metrics({ running })
    const entry = await this.#describeItem(item, { running, metrics, includeGuest })
    if (includeSnapshots === true && entry.state !== 'missing') {
      const listed = await this.#vmrun.snapshots(item.vmx)
      entry.snapshots = listed.snapshots.map((snapshot) => {
        const meta = entry.snapshotNotes?.[snapshot.name]
        return {
          ...snapshot,
          note: meta?.note ?? '',
          createdAt: meta?.at ?? '',
        }
      })
      if (listed.ok !== true) entry.snapshotsError = listed.error
    }
    return entry
  }

  /**
   * 向 VMware Tools 询问客户机信息。
   *
   * VMware Tools 没装 / 没跑时这里必然失败，那是正常状态而不是错误，因此返回
   * `{ available: false, reason }` 而不是抛错。
   *
   * @param ref - 引用或 vmx 路径。
   * @param options - 记录（用于 NAT 端口映射）与是否等待。
   * @returns `{ available, tools, ip, forwards, reason }`。
   */
  async guestInfo(ref, { wait = false } = {}) {
    const { vmx } = await this.resolve(ref)
    const [tools, ip] = await Promise.all([
      this.#vmrun.toolsState(vmx),
      this.#vmrun.guestIp(vmx, { wait }),
    ])
    const available = ip.ok === true && isIP(ip.ip) !== 0
    const outdated = [tools, ip].some(result => result.error?.category === 'tools-outdated')
    return {
      available,
      tools: tools.ok === true ? tools.state : '',
      ip: available ? ip.ip : '',
      reason: available ? undefined : outdated ? 'tools-outdated' : ip.error?.category === 'tools' ? 'tools' : 'unavailable',
    }
  }

  /**
   * 取某个虚拟网络的端口映射（NAT 转发），供详情视图使用。
   * @param network - 虚拟网络名。
   * @returns `{ ok, forwards, error }`。
   */
  async portForwardings(network, options) {
    return this.#vmrun.portForwardings(network, options)
  }

  /**
   * 宿主虚拟网络列表（供「自定义网络」选择）。
   * @returns `{ ok, networks, error }`。
   */
  async hostNetworks() {
    return this.#vmrun.hostNetworks()
  }

  /**
   * 执行一次电源动作，并在结束后确认状态确实变了。
   *
   * 「确认」这一步不是为了好看：`vmrun start` 成功返回只代表命令被接受，虚拟机可能因为
   * 缺内存、快照损坏、磁盘被占用而在几秒后退出。把结果停在「已发出」等于把判断留给用户。
   *
   * @param ref - 引用。
   * @param action - `start` / `stop` / `suspend` / `pause` / `unpause` / `reset` / `status`。
   * @param options - 关机方式、GUI、超时、取消信号、口令解析。
   * @returns `{ ok, entry, action, from, to, result, reason, notes }`。
   */
  async power(ref, action, options) {
    const { vmx } = await this.resolve(ref)
    return this.exclusive(vmx, () => this.#power(vmx, action, options))
  }

  async #power(ref, action, { mode = 'soft', gui = false, timeoutMs, signal, passwordFor, ready } = {}) {
    if (ready && action === 'start') validateReady(ready)
    const item = await this.resolve(ref)
    const before = await this.detail(item.vmx)
    if (action === 'start' && ready?.ipMode === 'static' && !['running', 'tools'].includes(ready.stage) && !before.staticIp) {
      throw new Error('Configure staticIps for this VM first')
    }
    if (action === 'status') {
      return { ok: before.stateVerified, confirmed: before.stateVerified, status: before.stateVerified ? 'confirmed' : 'unknown', action, entry: before, from: before.state, to: before.state, result: undefined, reason: 'status', notes: [] }
    }
    this.assertWritable(item.vmx)
    const guards = POWER_GUARDS[action]
    if (guards === undefined) throw new Error(t('api.powerInvalidAction', { action: String(action) }))
    if (!guards.includes(before.state)) {
      return { ok: false, status: 'failed', commandOk: false, confirmed: false, action, entry: before, from: before.state, to: before.state, result: undefined, reason: 'state', notes: [] }
    }
    const notes = []
    signal?.throwIfAborted()
    let result = await this.#vmrun.power(action, item.vmx, { mode, gui, timeoutMs, signal })
    if (!result.ok && result.category === 'encrypted' && typeof passwordFor === 'function') {
      // 加密虚拟机：口令只能在被明确需要时才取，这样绝大多数调用不会在命令行上留下它。
      const password = await passwordFor(item.record)
      if (typeof password === 'string' && password.length > 0) {
        result = await this.#vmrun.power(action, item.vmx, { mode, gui, timeoutMs, signal, password })
      }
    }
    // 命令被超时终止，不等于操作没有生效。
    //
    // 这是本插件最要紧的一条判断：`vmrun start` 超时只说明「命令没在时限内返回」，而它
    // 早已把启动请求交给了 VMware 服务——虚拟机完全可能已经起来了。此时把结果判成失败，
    // 就是在谎报一次成功的启动，调用方还可能据此重试。正确做法是继续走下面的状态确认，
    // 让真实状态决定结论。取消（用户中断）同理：副作用是否落地只有状态能回答。
    const indeterminate = result.ok !== true && (result.timedOut === true || result.aborted === true)
    if (!result.ok && indeterminate !== true) {
      this.invalidate()
      return { ok: false, status: 'failed', commandOk: false, confirmed: false, action, entry: before, from: before.state, to: before.state, result, reason: 'vmrun', notes }
    }
    if (result.ok && action === 'pause') await this.#markPaused(item.vmx, before.name, true)
    if (result.ok && ['unpause', 'stop', 'suspend', 'reset'].includes(action)) {
      await this.#markPaused(item.vmx, before.name, false)
    }
    if (action === 'start' && gui === true) notes.push('start-gui')
    if (indeterminate) notes.push('vmrun-indeterminate')
    this.invalidate()
    const target = POWER_TARGET[action] ?? before.state
    // 状态确认的预算与 vmrun 本身的耗时共用一个总额，而不是各算各的。
    //
    // 早先这两段是独立计时（vmrun 最长 120 秒 + 确认最长 45 秒），一次卡住的启动因此
    // 能挂到下界之外；把它写成「总共等多久」之后，调用方只要看 timeoutMs 就能算出最坏耗时。
    // 分母已经花掉的时间从 vmrun 的实测耗时里扣，不留给它第二次机会。
    const totalBudgetMs = Number.isFinite(timeoutMs) ? timeoutMs : CONFIRM_BUDGET_MS
    const spentMs = Number.isFinite(result.durationMs) ? result.durationMs : 0
    const waitMs = Math.max(Math.min(totalBudgetMs - spentMs, CONFIRM_BUDGET_MS), MIN_CONFIRM_WINDOW_MS)
    // list cannot distinguish pause or reset from a VM that simply kept running.
    const observable = !['pause', 'unpause', 'reset'].includes(action)
    if (observable) await this.#waitForState(item.vmx, target, { timeoutMs: waitMs, signal })
    // 报告里的终态必须是报告那一刻的真实状态，所以这里显式丢掉等待期间的缓存再读一次。
    // `#waitForState` 命中目标就立即返回、缓存里是那一次 list 的结果；超时退出时缓存里
    // 则可能是最后一次轮询的旧值。两种情况下都重新问一次 VMware，才能保证 `to` 与
    // `confirmed` 说的是同一件事——否则会出现「已确认但终态是旧值」这种自相矛盾的输出。
    this.invalidate()
    const readiness = action === 'start' && ready ? await this.waitReady(item.vmx, { ...ready, signal }) : undefined
    this.invalidate()
    const after = await this.detail(item.vmx)
    const confirmed = observable && after.stateVerified && after.state === target
    const status = confirmed ? 'confirmed' : result.ok ? 'executed' : 'unknown'
    return {
      ready: readiness,
      status,
      commandOk: result.ok === true,
      confirmed,
      ok: confirmed && (!readiness || readiness.ok === true),
      action,
      entry: after,
      from: before.state,
      to: after.state,
      result,
      reason: confirmed ? 'confirmed' : 'unconfirmed',
      // 交给渲染层：命令本身没拿到干净返回，结论完全来自事后状态。
      indeterminate: indeterminate === true,
      target,
      timeoutMs: waitMs,
      notes,
    }
  }

  /**
   * 记录 / 清除暂停标记。
   *
   * 只被扫描到、没登记过的虚拟机也要能记住「它是被暂停的」——否则用一次暂停之后，
   * 界面仍然显示运行中。这里按需补一条记录，名字沿用展示名，避免之后列表里出现
   * 文件名而不是虚拟机名。
   *
   * @param vmxPath - vmx 路径。
   * @param name - 展示名。
   * @param paused - 是否暂停中。
   */
  async #markPaused(vmxPath, name, paused) {
    const record = await this.#store.get(vmxPath)
    if (record === undefined) {
      // 没有记录时直接带着 pausedAt 落盘：先 put 再 setPaused 会留下两次写盘，
      // 而中间那一刻的状态是「运行中」，后续等待会一直等不到目标状态。
      if (paused !== true) return
      await this.#store.put({ vmx: vmxPath, name, pausedAt: new Date().toISOString() })
      return
    }
    await this.#store.setPaused(vmxPath, paused)
  }

  /**
   * 轮询等待状态到位。
   * @param vmxPath - vmx 路径。
   * @param target - 目标状态。
   * @param options - 超时与轮询间隔。
   * @returns 是否在时限内看到目标状态。
   */
  async #waitForState(vmxPath, target, { timeoutMs = 45000, intervalMs = 1000, signal } = {}) {
    const deadline = Date.now() + Math.max(timeoutMs, 1000)
    while (!signal?.aborted && Date.now() < deadline) {
      this.#runningCache = null
      const running = await this.#running({ refresh: true })
      const record = await this.#store.get(vmxPath)
      const state = (await this.#stateOf(vmxPath, running, record)).state
      if (running.ok && state === target) return true
      if (target !== 'running' && state === 'missing') return false
      // 定时器**不 unref**：这里是在 await 一个结果，unref 会让「事件循环已空」的进程
      // 直接退出，留下一个永不 resolve 的 promise。等待本身有 timeoutMs 兜底。
      try { await delay(intervalMs, undefined, { signal }) }
      catch (error) { if (signal?.aborted) return false; throw error }
    }
    return false
  }

  /**
   * 列出快照。
   * @param ref - 引用。
   * @returns `{ ok, snapshots, error, entry }`。
   */
  async snapshots(ref) {
    const item = await this.resolve(ref)
    const listed = await this.#vmrun.snapshots(item.vmx)
    const record = item.record ?? (await this.#store.get(item.vmx))
    const notes = record?.snapshots ?? {}
    const snapshots = listed.snapshots.map((snapshot) => ({
      ...snapshot,
      note: notes[snapshot.name]?.note ?? '',
      createdAt: notes[snapshot.name]?.at ?? '',
    }))
    return { ok: listed.ok, snapshots, revision: snapshotRevision(snapshots), error: listed.error, vmx: item.vmx }
  }

  /**
   * 创建快照。
   * @param ref - 引用。
   * @param name - 快照名。
   * @param options - 备注与取消信号。
   * @returns `{ ok, result, snapshots }`。
   */
  async createSnapshot(ref, name, options) {
    const { vmx } = await this.resolve(ref)
    return this.exclusive(vmx, () => this.#createSnapshot(vmx, name, options))
  }

  async #createSnapshot(ref, name, { description, signal } = {}) {
    const snapshotName = String(name ?? '').trim()
    if (snapshotName.length === 0) throw new Error(t('api.snapshotNameRequired'))
    const item = await this.resolve(ref)
    this.assertWritable(item.vmx)
    signal?.throwIfAborted()
    const result = await this.#vmrun.createSnapshot(item.vmx, snapshotName, { signal })
    if (result.ok && typeof description === 'string' && description.length > 0) {
      // vmrun 不保存描述，只能记在插件自己的数据里；记录不存在时先补一条。
      const record = item.record ?? await this.#store.put({
        vmx: item.vmx,
        name: path.basename(item.vmx, path.extname(item.vmx)),
      })
      await this.#store.setSnapshotNote(record.vmx, snapshotName, description)
    } else if (result.ok && Object.hasOwn(item.record?.snapshots ?? {}, snapshotName)) {
      await this.#store.setSnapshotNote(item.vmx, snapshotName, '')
    }
    if (!result.ok) return { ok: false, result, snapshots: [] }
    const listed = await this.snapshots(item.vmx)
    if (!listed.ok || listed.snapshots.filter(s => s.name === snapshotName).length !== 1) {
      return { ok: false, reason: 'unconfirmed', result, snapshots: listed.snapshots }
    }
    return { ok: true, result, snapshots: listed.snapshots }
  }

  /**
   * 回滚到快照。
   * @param ref - 引用。
   * @param name - 快照名。
   * @returns 归一化结果。
   */
  async revertSnapshot(ref, name, options) {
    const { vmx } = await this.resolve(ref)
    return this.exclusive(vmx, () => this.#revertSnapshot(vmx, name, options))
  }

  async #revertSnapshot(ref, name, { signal, protect = true, revision } = {}) {
    const item = await this.resolve(ref)
    this.assertWritable(item.vmx)
    const existing = await this.#vmrun.snapshots(item.vmx, { tree: true, signal })
    if (!existing.ok) return { ok: false, result: existing.error, reason: 'vmrun' }
    verifyRevision(existing.snapshots, revision)
    const matches = existing.snapshots.filter(row => row.name === name)
    if (matches.length > 1) throw new Error('Snapshot missing or ambiguous')
    if (!matches.length) {
      return {
        ok: false,
        reason: 'missing',
        available: existing.snapshots.map((snapshot) => snapshot.name),
        result: undefined,
      }
    }
    let protection
    if (protect) {
      signal?.throwIfAborted()
      protection = 'DSH-before-revert-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8)
      const saved = await this.#vmrun.createSnapshot(item.vmx, protection, { signal })
      if (!saved.ok) throw new Error(t('vm.protectionFailed', { snapshot: protection }))
      const checked = await this.#vmrun.snapshots(item.vmx, { tree: true, signal })
      if (!checked.ok || [name, protection].some(n => checked.snapshots.filter(row => row.name === n).length !== 1)) {
        throw new Error(t('vm.protectionFailed', { snapshot: protection }))
      }
    }
    signal?.throwIfAborted()
    this.invalidate()
    const result = await this.#vmrun.revertSnapshot(item.vmx, name, { signal })
    this.invalidate()
    return { ok: result.ok, result, protection, reason: result.ok ? undefined : 'vmrun' }
  }

  /**
   * 删除快照。
   * @param ref - 引用。
   * @param name - 快照名。
   * @param options - 是否连同子快照。
   * @returns 归一化结果。
   */
  async deleteSnapshot(ref, name, options) {
    const { vmx } = await this.resolve(ref)
    return this.exclusive(vmx, () => this.#deleteSnapshot(vmx, name, options))
  }

  async #deleteSnapshot(ref, name, { children = false, signal, revision } = {}) {
    const item = await this.resolve(ref)
    this.assertWritable(item.vmx)
    const notes = Object.keys(item.record?.snapshots ?? {})
    const removed = new Set([name])
    if (children || revision !== undefined) {
      const tree = await this.#vmrun.snapshots(item.vmx, { tree: true, signal })
      if (!tree.ok) throw new Error('Cannot verify snapshot tree before recursive deletion')
      const rows = tree.snapshots
      verifyRevision(rows, revision)
      const roots = rows.filter(row => row.name === name)
      if (roots.length !== 1) throw new Error('Snapshot missing or ambiguous')
      const start = rows.indexOf(roots[0])
      let end = start + 1
      while (children && end < rows.length && rows[end].depth > roots[0].depth) {
        removed.add(rows[end].name)
        end++
      }
      // Notes are keyed by name. A surviving branch may use the same name.
      for (let i = 0; i < rows.length; i++) {
        if (i < start || i >= end) removed.delete(rows[i].name)
      }
    }
    signal?.throwIfAborted()
    const result = await this.#vmrun.deleteSnapshot(item.vmx, name, { children, signal })
    if (result.ok && notes.some(key => removed.has(key))) {
      await this.#store.clearSnapshotNotes(item.vmx, removed)
    }
    return result
  }

  async checkName(displayName, target) {
    const known = await this.#known()
    for (const item of known.values()) {
      if (item.name.toLowerCase() === displayName.toLowerCase() && vmxKey(item.vmx) !== vmxKey(target)) {
        throw Object.assign(new Error(t('api.nameTaken', { name: displayName, path: item.vmx })), { category: 'name' })
      }
    }
  }

  /**
   * 登记一台虚拟机。
   * @param options - vmx 路径与元数据。
   * @returns 记录。
   */
  async register({ vmxPath, name, tags, notes, credentialRef } = {}) {
    const target = path.resolve(String(vmxPath ?? '').trim())
    this.assertWritable(target)
    const info = await inspect(target).catch(() => undefined)
    if (info === undefined || !info.isFile()) throw new Error(t('api.vmxMissing', { path: target }))
    if (!/\.vmx$/i.test(target)) throw new Error(t('api.vmxNotVmx', { path: target }))
    let file
    try {
      file = await readVmx(target)
    } catch (error) {
      throw new Error(t('api.vmxMissing', { path: target }))
    }
    const displayName = typeof name === 'string' && name.trim().length > 0 ? name.trim() : file.info.displayName
    // 同名不同机：报错而不是自动改名。名字是模型与用户唯一的常用句柄，重复会让「关掉 kali」
    // 变成一次猜测。
    await this.checkName(displayName, target)
    return this.#store.put({
      vmx: target,
      name: displayName,
      tags: Array.isArray(tags) ? tags : [],
      notes: typeof notes === 'string' ? notes : '',
      credentialRef: typeof credentialRef === 'string' ? credentialRef : '',
    })
  }

  /**
   * 取消登记（不动磁盘文件）。
   * @param ref - 引用。
   * @returns `{ removed, vmx }`。
   */
  async unregister(ref) {
    const item = await this.resolve(ref)
    this.assertWritable(item.vmx)
    const removed = await this.#store.remove(item.vmx)
    this.invalidate()
    return { removed, vmx: item.vmx }
  }

  /**
   * 删除一台虚拟机。
   *
   * 三种语义彼此独立，默认必须是「可恢复」的那个：
   * - `keep`   —— 只从插件列表移除，磁盘不动；
   * - `trash`  —— 把整个虚拟机目录移到插件回收站（默认）；
   * - `purge`  —— `vmrun deleteVM`，连同磁盘文件一起删掉，不可恢复。
   *
   * 移动目录前会检查目录里是否还有别的 `.vmx`：一起带走别人的虚拟机会是灾难。
   *
   * @param ref - 引用。
   * @param options - 模式与取消信号。
   * @returns `{ ok, mode, entry, result, trashPath }`。
   */
  async remove(ref, options) {
    const { vmx } = await this.resolve(ref)
    return this.exclusive(vmx, () => this.#remove(vmx, options))
  }

  async #remove(ref, { mode = 'trash', signal } = {}) {
    const item = await this.resolve(ref)
    this.assertWritable(item.vmx)
    const entry = await this.detail(item.vmx)
    signal?.throwIfAborted()
    if (mode === 'keep') {
      const removed = await this.#store.remove(item.vmx)
      this.invalidate()
      return { ok: true, mode, entry, removed, result: undefined, trashPath: undefined }
    }
    if (mode === 'purge') {
      if (entry.state !== 'stopped' && entry.state !== 'suspended' && entry.state !== 'missing') {
        return { ok: false, mode, entry, reason: 'state', result: undefined }
      }
      if (entry.state === 'missing') {
        const removed = await this.#store.remove(item.vmx)
        this.invalidate()
        return { ok: true, mode: 'keep', entry, removed, result: undefined, trashPath: undefined }
      }
      const result = await this.#vmrun.deleteVm(item.vmx, { signal })
      if (result.ok) await this.#store.remove(item.vmx)
      this.invalidate()
      return { ok: result.ok, mode, entry, result, trashPath: undefined }
    }
    // trash：整个目录搬走。先确认目录里没有别的虚拟机。
    const folder = path.dirname(item.vmx)
    const siblings = (await readdir(folder).catch(() => [])).filter((file) => /\.vmx$/i.test(file) && file.toLowerCase() !== path.basename(item.vmx).toLowerCase())
    if (siblings.length > 0) {
      return { ok: false, mode: 'trash', entry, reason: 'shared-folder', siblings, result: undefined }
    }
    if (entry.state === 'running' || entry.state === 'paused') {
      return { ok: false, mode: 'trash', entry, reason: 'state', result: undefined }
    }
    let target
    try {
      await this.requireStopped(item.vmx, signal)
      target = await moveToTrash(this, item, entry)
    } catch (error) {
      return { ok: false, mode: 'trash', entry, reason: 'rename-failed', detail: error instanceof Error ? error.message : String(error), result: undefined }
    }
    await this.#store.remove(item.vmx)
    this.invalidate()
    return { ok: true, mode: 'trash', entry, result: undefined, trashPath: target }
  }

  /**
   * 改写一台虚拟机的硬件参数。
   *
   * 只改 VMX，不碰磁盘。关机是硬要求：VMware 在运行中也会写同一个文件。
   *
   * @param ref - 引用。
   * @param patch - 参数（cpus / memoryMB / nicMode / nicName / toolsSyncTime / displayName / notes / tags / credentialRef）。
   * @returns `{ ok, entry, changed, backupPath, warnings, reason, state }`。
   */
  async configure(ref, options) {
    const { vmx } = await this.resolve(ref)
    return this.exclusive(vmx, () => this.#configure(vmx, options))
  }

  async #configure(ref, patch = {}) {
    const item = await this.resolve(ref)
    this.assertWritable(item.vmx)
    const entry = await this.detail(item.vmx)
    const profile = patch.guestProfile === undefined ? undefined : guestProfile(patch.guestProfile)
    const updates = await hardwareUpdates(entry, patch)
    const warnings = []
    if (patch.cpus !== undefined || patch.coresPerSocket !== undefined || patch.sockets !== undefined) {
      const cpus = patch.cpus ?? (patch.sockets !== undefined && patch.coresPerSocket !== undefined
        ? patch.sockets * patch.coresPerSocket : entry.cpus)
      if (!Number.isInteger(cpus) || cpus < 1 || cpus > MAX_VCPUS) {
        return { ok: false, reason: 'cpus', entry, changed: [], warnings }
      }
      let cores = patch.coresPerSocket
      if (cores === undefined && patch.sockets === undefined) {
        cores = Math.min(Number(entry.coresPerSocket) || 1, cpus)
        while (cpus % cores !== 0) cores--
      }
      Object.assign(updates, cpuTopology(cpus, cores, patch.sockets))
    }
    if (patch.memoryMB !== undefined) {
      const memory = Number(patch.memoryMB)
      if (!Number.isInteger(memory) || memory < 4 || memory > MAX_MEMORY_MB || memory % 4 !== 0) {
        return { ok: false, reason: 'memory', entry, changed: [], warnings }
      }
      updates.memsize = String(memory)
    }
    if (patch.nicMode !== undefined) {
      const mode = String(patch.nicMode)
      if (!['nat', 'bridged', 'hostonly', 'custom'].includes(mode)) {
        return { ok: false, reason: 'nicMode', entry, changed: [], warnings }
      }
      const nic = 'ethernet' + integer(patch.nicIndex ?? 0, 0, 9, 'nicIndex')
      updates[nic + '.connectionType'] = mode
      if (mode === 'custom') {
        const network = typeof patch.nicName === 'string' ? patch.nicName.trim() : ''
        if (network.length === 0) return { ok: false, reason: 'nicName', entry, changed: [], warnings }
        updates[nic + '.networkName'] = network
        updates[nic + '.vnet'] = network
        updates[nic + '.displayName'] = network
      }
    }
    if (patch.toolsSyncTime !== undefined) {
      updates['tools.syncTime'] = patch.toolsSyncTime === true ? 'TRUE' : 'FALSE'
    }
    const nextName = typeof patch.displayName === 'string' && patch.displayName.trim().length > 0 ? patch.displayName.trim() : undefined
    if (nextName !== undefined && nextName !== entry.name) {
      // 与其他改名入口共用同一套重名校验；checkName 按大小写不敏感比较且排除自身，
      // 失败直接抛错（与 register 一致），发生在任何写文件 / 写 store 之前。
      await this.checkName(nextName, item.vmx)
    }
    if (nextName !== undefined) {
      updates.displayName = nextName
    }

    const hardwareKeys = Object.keys(updates)
    const removeDevice = patch.media === 'detach' ? patch.device : undefined
    if (hardwareKeys.length > 0 || removeDevice) {
      if (entry.state !== 'stopped') {
        return { ok: false, reason: 'power', entry, changed: [], warnings, state: entry.state }
      }
      await this.requireStopped(item.vmx)
      const written = await writeVmx(item.vmx, updates, { removeDevice })
      entry.changed = written.changed
      entry.backupPath = written.backupPath
    }

    const meta = {}
    if (patch.guestProfile !== undefined) meta.guestProfile = profile
    if (typeof patch.notes === 'string') meta.notes = patch.notes
    if (Array.isArray(patch.tags)) meta.tags = patch.tags.filter((tag) => typeof tag === 'string' && tag.length > 0)
    if (typeof patch.credentialRef === 'string') meta.credentialRef = patch.credentialRef.trim()
    if (nextName !== undefined) meta.name = nextName
    if (Object.keys(meta).length > 0) {
      const record = item.record ?? await this.#store.put({
        vmx: item.vmx,
        name: meta.name ?? entry.name,
      })
      await this.#store.patch(record.vmx, meta)
    }
    this.invalidate()
    const changed = [...(entry.changed ?? [])]
    if (Object.keys(meta).length > 0) changed.push(...Object.keys(meta))
    return {
      ok: changed.length > 0,
      reason: changed.length > 0 ? undefined : 'no-changes',
      entry: await this.detail(item.vmx),
      changed: hardwareKeys.length > 0 ? hardwareKeys : changed,
      backupPath: entry.backupPath,
      warnings,
    }
  }
}
