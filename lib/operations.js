import { randomUUID } from 'node:crypto'
import { isIPv4, isIP } from 'node:net'
import { mkdir, realpath, copyFile, constants, rm, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { catalog, parameters } from './catalog.js'
import { t } from './i18n.js'
import { backupVmx, inside, inspect, requireNewDirectory } from './files.js'
import { listTrash, restoreTrash, backupInfo, reviewBackups } from './recovery.js'
import { integer, portNumber } from './readiness.js'
import { storageInfo } from './storage.js'
import { cloneVm, maintainDisk, openEditor, platformTools } from './maintenance.js'
import { MAX_TIMEOUT_MS } from './vmrun.js'
import { recordOutcome } from './history.js'
import { taskCenter } from './tasks.js'
import { environments, isEnvironmentTask, manageEnvironment, planEnvironment, runEnvironment } from './environments.js'
import { guestBinding, toolsHealth } from './guest-access.js'
import { transferDirectory } from './guest-transfer.js'
import { guestMetrics } from './guest-metrics.js'
import { vmLogs } from './vm-logs.js'
import { provision } from './provision.js'
import { changeDisk } from './disks.js'
import { manageSchedule, scheduleInfo, scheduledFile } from './schedules.js'
import { networkAdmin } from './vmrest.js'
import { windowsNetwork } from './windows-network.js'

function checked(vmrun, result, sensitive = false) {
  if (result.ok) return result
  const error = result.error ?? result
  if (error.aborted || error.timedOut || error.category === 'timeout') return {
    ok: false, reason: 'unconfirmed', aborted: !!error.aborted, timedOut: !error.aborted,
  }
  if (sensitive) throw new Error('vmrun ' + error.command + ' failed (' + (error.category ?? error.code) + ')')
  throw new Error(vmrun.describeFailure(error))
}

async function forwarding(inventory, action, args, signal) {
  const { network, hostPort, guestIp, guestPort } = args
  if (!/^vmnet\d{1,3}$/i.test(network)) throw new Error('Expected VMnet number')
  if (action === 'portforwards') return { network, ...checked(inventory.vmrun, await inventory.portForwardings(network, { signal })) }
  portNumber(hostPort)
  if (action === 'setPortForwarding') {
    if (!isIPv4(guestIp) || /[\r\n]/.test(args.description ?? '')) throw new Error('Invalid guestIp or description')
    portNumber(guestPort)
  }
  const result = checked(inventory.vmrun, await inventory.vmrun[action](network, { ...args, signal }))
  return result.ok ? { ok: true, action, ...args } : result
}

async function exchangePath(root, file, type) {
  if (!root || !path.isAbsolute(root)) throw new Error('Configure exchangeRoot first')
  if (!path.isAbsolute(file) || !inside(root, file) || (process.platform === 'win32' && file.slice(2).includes(':'))) throw new Error('Path outside exchangeRoot')
  const stat = await inspect(file)
  if (type === 'new' ? stat : type === 'dir' ? !stat?.isDirectory() : !stat?.isFile()) throw new Error('Expected ' + type + ' path inside exchangeRoot')
  if (!inside(await realpath(root), await realpath(type === 'new' ? path.dirname(file) : file))) throw new Error('Linked path outside exchangeRoot')
  return file
}

function absoluteGuest(text) {
  if (!text || !/^(?:\/|[a-z]:[\\/])/i.test(text) || /[\r\n]/.test(text)) throw new Error('Absolute guest path required')
  return text
}

async function guestLogin(record, credentials) {
  if (!record?.username || !record.credentialRef || !credentials) throw new Error('Configure guestCredentials[VMX] with username and credentialRef')
  let password
  try { password = (await credentials.resolve(record.credentialRef))?.value } catch { /* never forward credential provider errors */ }
  if (typeof password !== 'string' || !password) throw new Error('Guest credential unavailable')
  return { username: record.username, password }
}

async function requireTools(vmrun, vmx, signal) {
  const state = await vmrun.toolsState(vmx, { signal })
  if (state.error?.category === 'tools-outdated') throw new Error(t('err.catToolsOutdated'))
  if (state.ok && /^running$/i.test(state.state.trim())) return
  if (state.ok && /^installed$/i.test(state.state.trim())) {
    const result = await vmrun.guestIp(vmx, { signal })
    if (result.error?.category === 'tools-outdated') throw new Error(t('err.catToolsOutdated'))
    if (result.ok && isIP(result.ip)) return
  }
  throw new Error('VMware Tools must be running')
}

async function runtimeOperation(inventory, item, spec, args, opts, config, credentials) {
  const { vmrun } = inventory
  const { key, command, group, scope } = spec
  const { vmx } = item
  const auth = group === 'guest' || args.kind === 'guestEnv'
  const needsTools = auth || scope === 'shares' || key === 'captureScreen'
  const running = await vmrun.list({ refresh: true, signal: opts.signal })
  if (!running.ok || item.record?.pausedAt || !running.vms.some(file => path.resolve(file) === path.resolve(vmx)
    || process.platform === 'win32' && file.toLowerCase() === vmx.toLowerCase())) throw new Error('VM must be running')
  if (needsTools) await requireTools(vmrun, vmx, opts.signal)
  const binding = guestBinding(config, item)
  if (auth || (['captureScreen', 'connectNamedDevice', 'disconnectNamedDevice'].includes(key) && binding)) opts.guest = await guestLogin(binding, credentials)
  if (args.guestPath !== undefined) absoluteGuest(args.guestPath)
  if (args.name && /[\r\n]/.test(args.name)) throw new Error('Invalid name')
  let tail = []
  let output
  let tempDir
  switch (key) {
    case 'uploadDirectory':
    case 'downloadDirectory': {
      const upload = key === 'uploadDirectory'
      const entry = await inventory.detail(vmx)
      await exchangePath(config.exchangeRoot, args.hostPath, upload ? 'dir' : 'new')
      return transferDirectory(vmrun, entry, args, opts, upload, config.exchangeRoot)
    }
    case 'guestMetrics': return guestMetrics(vmrun, await inventory.detail(vmx), opts)
    case 'runProgramInGuest': tail = [absoluteGuest(args.program), ...(args.argv ?? [])]; break
    case 'runScriptInGuest': tail = [absoluteGuest(args.interpreter), args.script]; break
    case 'fileExistsInGuest':
    case 'directoryExistsInGuest':
    case 'listDirectoryInGuest':
    case 'createDirectoryInGuest':
    case 'deleteDirectoryInGuest':
    case 'deleteFileInGuest': tail = [args.guestPath]; break
    case 'listProcessesInGuest':
    case 'CreateTempfileInGuest':
    case 'installTools': break
    case 'renameFileInGuest': tail = [args.guestPath, absoluteGuest(args.newPath)]; break
    case 'killProcessInGuest': tail = [String(integer(args.pid, 1, 4294967295, 'pid'))]; break
    case 'typeKeystrokesInGuest': tail = [args.keys]; break
    case 'CopyFileFromHostToGuest':
      tail = [await exchangePath(config.exchangeRoot, args.hostPath, 'file'), args.guestPath]
      break
    case 'CopyFileFromGuestToHost':
      output = await exchangePath(config.exchangeRoot, args.hostPath, 'new')
      tempDir = await mkdtemp(path.join(path.dirname(output), '.vm-download-'))
      tail = [args.guestPath, path.join(tempDir, 'payload')]
      break
    case 'connectNamedDevice':
    case 'disconnectNamedDevice': tail = [args.device]; break
    case 'captureScreen': {
      const dir = path.join(inventory.store.dir, 'screenshots')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      output = path.join(dir, randomUUID() + '.png')
      tail = [output]
      break
    }
    case 'addSharedFolder':
    case 'setSharedFolderState':
      tail = [args.name, await exchangePath(config.exchangeRoot, args.hostPath, 'dir')]
      if (key === 'setSharedFolderState') tail.push(args.access)
      break
    case 'removeSharedFolder': tail = [args.name]; break
    case 'enableSharedFolders':
    case 'disableSharedFolders': if (args.runtime) tail = ['runtime']; break
    case 'readVariable':
      return checked(vmrun, await vmrun.readVariable(vmx, args.name, { ...opts, kind: args.kind }), true)
    case 'writeVariable': tail = [args.kind, args.name, args.value]; break
    default: throw new Error('Unsupported operation')
  }
  try {
    opts.signal?.throwIfAborted()
    opts.progress?.(key === 'installTools' ? 'install' : 'transfer')
    const result = checked(vmrun, await vmrun.run([command, vmx, ...tail], opts), true)
    if (!result.ok) return result
    if (output) opts.progress?.('verify')
    if (tempDir) await copyFile(tail[1], output, constants.COPYFILE_EXCL)
    if (output && !(await inspect(output))?.isFile()) return { ok: false, reason: 'unconfirmed' }
    inventory.invalidate()
    return { ok: true, action: key, file: output, output: result.stdout?.trim().slice(0, 65536),
      status: key === 'installTools' ? 'installer-requested' : undefined }
  } finally {
    if (tempDir) {
      await rm(tail[1], { force: true }).catch(() => {})
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

export function createOperations({ inventory, permissions, config = {}, credentials, passwordFor, onPower }) {
  const { vmrun } = inventory
  async function dispatch(action, body, signal, channel) {
    const spec = catalog[action]
    if (!spec) throw new Error('Invalid operation')
    if (spec.scope && (permissions?.[spec.scope] !== true || inventory.readOnly)) throw new Error(t('vm.permissionDenied', { scope: spec.scope }))
    if (spec.confirm && body.confirm !== true) throw new Error(t('api.confirmRequired'))
    const args = parameters(spec, body)
    if (body.background === true && !spec.background) throw new Error(t('task.unsupported'))
    if (action === 'tasks') {
      const center = taskCenter(inventory)
      const limit = channel === 'settings' ? undefined : 20
      if (args.retry === true) {
        if (!args.taskId) throw new Error('Invalid or missing argument: taskId')
        // 重试只重写该任务的本地记录文件，不重新执行底层操作；
        // 返回重试结果与最新任务列表，界面可立即更新未保存标记与提示。
        const retried = await center.retryPersist(args.taskId)
        return { ...await center.list({ limit }), retried }
      }
      return center.list({ taskId: args.taskId, limit })
    }
    if (!spec.background) return execute(spec, body, args, { signal })
    const options = { background: body.background === true, requestId: body.requestId, signal }
    if (isEnvironmentTask(action)) {
      signal?.throwIfAborted()
      const group = await planEnvironment(inventory, action, args)
      return taskCenter(inventory).run({ channel, action, ...group }, async opts => {
        const result = await runEnvironment(inventory, action, group, args, opts, { passwordFor, onPower })
        return { ...result, members: group.members.map(member => member.status === 'pending' ? { ...member, status: 'skipped' } : member) }
      }, options)
    }

    // Resolve policy and bind the exact VMX before acknowledging a request.
    // Operation-specific state, destination and lock checks still run inside
    // the original implementation immediately before the side effect.
    signal?.throwIfAborted()
    if (['uploadDirectory', 'downloadDirectory'].includes(action) && permissions?.guestExec !== true) {
      throw new Error(t('vm.permissionDenied', { scope: 'guestExec' }))
    }
    const meta = { channel, action }
    if (spec.group !== 'host') {
      const item = await inventory.resolve(body.id ?? body.vm)
      inventory.assertWritable(item.vmx)
      meta.vmx = item.vmx
    }
    if (args.destination) {
      if (!path.isAbsolute(args.destination) || /[\r\n]/.test(args.destination) || args.destination.length > 4096) throw new Error('Expected an absolute destination')
      meta.destination = path.resolve(args.destination)
    }
    if (['createVm', 'importOvf', 'clone'].includes(action)) {
      if (/[\\/:*?"<>|\x00-\x1f]/.test(args.name) || args.name.length > 100) throw new Error('Invalid VM name')
      meta.targetVmx = path.join(meta.destination, args.name + '.vmx')
      inventory.assertWritable(meta.targetVmx)
    }
    if (action === 'downloadPhotonVM' && inventory.allowed) throw new Error('Photon download requires unrestricted VM inventory')
    const timeoutMs = integer(args.timeoutMs ?? MAX_TIMEOUT_MS, 1, MAX_TIMEOUT_MS, 'timeoutMs')
    return taskCenter(inventory).run(meta, opts => execute(spec, { id: meta.vmx }, args, { ...opts, timeoutMs }), options)
  }

  async function execute(spec, body, args, options) {
    const { key: action } = spec
    const { signal } = options
    if (action === 'wait-ready') return inventory.waitReady(body.id ?? body.vm, { ...args, signal })
    signal?.throwIfAborted()
    if (action === 'audit') return { events: await inventory.history?.audit(inventory) ?? [] }
    if (action === 'environments') return { environments: await environments(inventory) }
    if (action === 'saveEnvironment' || action === 'removeEnvironment') return manageEnvironment(inventory, action, args, signal)
    if (action === 'trash') return { items: await listTrash(inventory) }
    if (action === 'restore') return restoreTrash(inventory, args)
    if (action === 'networkEditor') return openEditor((await platformTools(vmrun, config)).networkEditor)
    if (spec.scope === 'networkConfig') return windowsNetwork(inventory, action, args, signal)
    if (args.natBackend === 'vmrest' || spec.scope === 'networkAdmin') {
      if (permissions?.networkAdmin !== true || inventory.readOnly) throw new Error(t('vm.permissionDenied', { scope: 'networkAdmin' }))
      return networkAdmin(action, args, config.vmrest, credentials?.(), signal)
    }
    if (spec.command && vmrun.supports && !await vmrun.supports(spec.command)) throw new Error('vmrun unavailable: ' + spec.command)
    if (['createVm', 'importOvf', 'exportOvf'].includes(action)) {
      const tools = await platformTools(vmrun, config)
      if (action !== 'exportOvf') return provision(inventory, action, args, options, tools)
      const item = await inventory.resolve(body.id ?? body.vm)
      inventory.assertWritable(item.vmx)
      return inventory.exclusive(item.vmx, () => provision(inventory, action, args, options, tools, item))
    }
    if (action === 'downloadPhotonVM') {
      const { destination } = args
      await requireNewDirectory(destination, inventory)
      options.progress('download')
      const result = checked(vmrun, await vmrun.run([action, destination], options))
      inventory.invalidate()
      if (!result.ok) return { ...result, destination }
      return { ok: result.ok, reason: result.reason, destination, output: result.stdout?.trim() }
    }
    if (spec.group === 'host') return forwarding(inventory, action, args, signal)
    const item = await inventory.resolve(body.id ?? body.vm)
    const { vmx } = item
    if (spec.scope) inventory.assertWritable(vmx)
    if (action === 'vmLogs') return vmLogs(inventory, item, args.logFile, signal)
    if (action === 'toolsHealth') {
      const readOnly = !inventory.writable(vmx)
      const scopes = ['guest', 'guestExec', 'capture']
      return {
        ...await toolsHealth(inventory, item, config, signal),
        readOnly,
        permissions: Object.fromEntries(scopes.map(scope => [scope, !readOnly && permissions?.[scope] === true])),
      }
    }
    if (action === 'storage') return storageInfo(await inventory.detail(vmx), signal)
    if (action === 'history') return await inventory.history?.trend(vmx) ?? { samples: [] }
    if (action === 'schedules') return scheduleInfo(inventory, vmx, config, permissions)
    if (action === 'manageSchedule') return manageSchedule(inventory, vmx, config, permissions, args, signal)
    if (action === 'inspectBackups') return reviewBackups(inventory, vmx, { signal })
    if (action === 'migrateBackups') {
      return inventory.exclusive(vmx, async () => {
        await inventory.requireStopped(vmx, signal)
        return reviewBackups(inventory, vmx, { apply: true, signal })
      })
    }
    if (action === 'backup') return { ...await backupInfo(vmx, false, await scheduledFile(inventory, vmx, args.backupId)), backupId: args.backupId }
    if (action === 'shares') return { shares: (await inventory.detail(vmx)).sharedFolders }
    if (['hardware', 'adapter', 'controller', 'media'].includes(action)) {
      const result = await inventory.configure(vmx, args)
      return { ok: result.ok, reason: result.reason, changed: result.changed, backupPath: result.backupPath }
    }
    const opts = { ...options, timeoutMs: options.timeoutMs ?? integer(args.timeoutMs ?? 90000, 1, MAX_TIMEOUT_MS, 'timeoutMs') }
    if (['clone', 'upgradevm', 'restoreBackup', 'diskMaintenance', 'createDisk', 'deleteDisk'].includes(action)) {
      return inventory.exclusive(vmx, async () => {
        await inventory.requireStopped(vmx, signal)
        if (action === 'createDisk' || action === 'deleteDisk') {
          const executable = action === 'createDisk' && (await platformTools(vmrun, config)).diskMaintenance
          return changeDisk(inventory, vmx, action, args, opts, executable)
        }
        if (action === 'clone') return cloneVm(inventory, item, args, opts)
        if (action === 'diskMaintenance') return maintainDisk(inventory, item, args, opts, (await platformTools(vmrun, config)).diskMaintenance)
        if (action === 'restoreBackup') {
          const info = await backupInfo(vmx, true, await scheduledFile(inventory, vmx, args.backupId))
          inventory.invalidate()
          return info
        }
        const backupPath = await backupVmx(vmx)
        opts.progress('upgrade')
        const result = checked(vmrun, await vmrun.run(['upgradevm', vmx], opts))
        inventory.invalidate()
        return result.ok ? { ok: true, backupPath } : { ...result, backupPath }
      })
    }
    const runtime = () => runtimeOperation(inventory, item, spec, args, opts, config, credentials?.())
    return spec.background ? inventory.exclusive(vmx, runtime) : runtime()
  }
  return async (action, body, signal, channel = 'api') => recordOutcome(await dispatch(action, body, signal, channel))
}
