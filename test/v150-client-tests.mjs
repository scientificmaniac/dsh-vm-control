/**
 * v1.5.0 客户端交互回归：只新增测试，不改源码、无第三方依赖。
 *
 * client.js 是 DSH 宿主加载的浏览器模块，内部组件没有导出。本文件在每个测试自己的
 * node:vm 沙箱里加载原始源码，仅把文件末尾的导出表在内存中扩出 __test，随后用
 * 最小 hooks 运行时真实执行这些组件。沙箱显式提供浏览器本来就有、Node vm 默认没有的
 * AbortController，并把 window/global 的 setTimeout 接到同一组可推进的假时钟。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { formCatalog } from '../lib/catalog.js'
import { changePolicy, policies, scheduleKey } from '../lib/schedule-policy.js'
import { scheduleInfo } from '../lib/schedules.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const SOURCE = await readFile(path.join(ROOT, 'client.js'), 'utf8')
const MARKER = "    return {\n      inject: ['slots'],"
assert.ok(SOURCE.includes(MARKER), 'client.js 导出标记不存在，无法注入只读测试出口')
const INSTRUMENTED = SOURCE.replace(MARKER,
  "    return {\n      __test: { SshImportPanel, OperationPanel, OperationResult, ScheduleStatus },\n      inject: ['slots'],")

const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve))
}

/** 同步、可手推的计时器；模拟浏览器 window 和 callSshVault 的全局计时入口。 */
function createTimers() {
  let now = 0
  let next = 1
  const pending = new Map()
  const api = {
    setTimeout(fn, delay = 0, ...args) {
      const id = next++
      pending.set(id, { at: now + Math.max(0, Number(delay) || 0), fn, args })
      return id
    },
    clearTimeout(id) { pending.delete(id) },
    pendingCount() { return pending.size },
    pendingDelays() { return [...pending.values()].map(row => row.at - now) },
    async advance(ms) {
      const target = now + ms
      for (;;) {
        let selected
        for (const [id, row] of pending) {
          if (row.at <= target && (!selected || row.at < selected.row.at || (row.at === selected.row.at && id < selected.id))) {
            selected = { id, row }
          }
        }
        if (!selected) break
        pending.delete(selected.id)
        now = Math.max(now, selected.row.at)
        selected.row.fn(...selected.row.args)
        await settle()
      }
      now = target
      await settle()
    },
  }
  return api
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

function jsonResponse(value, { status = 200, ok = status >= 200 && status < 300, type = 'application/json', raw } = {}) {
  return {
    status, ok,
    headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? type : null } },
    async json() { if (raw !== undefined) return raw; return value },
  }
}

function sshPlanResponse(vm) {
  return jsonResponse({ ok: true, value: { plan: {
    alias: vm.alias, host: vm.host, port: 22, username: vm.user,
    authType: 'password', privateKeyPath: '', description: `plan ${vm.alias}`,
    tags: ['qa', vm.alias], importAllowed: true, sshCommand: `ssh ${vm.user}@${vm.host}`,
  } } })
}

/**
 * 用真实 client.js 建立独立沙箱。fetch 由测试提供，调用会按真实顺序登记。
 * React 极简实现支持函数组件、父子实例、状态/引用/回调/副作用及清理。
 */
function createClient(fetchImpl, timers) {
  let factory
  const window = {
    __ModuleLoader__: { load(descriptor) { factory = descriptor.factory } },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    confirm: () => true,
  }
  const sandbox = {
    window,
    document: { documentElement: { lang: 'en-US' }, visibilityState: 'visible' },
    fetch: fetchImpl,
    AbortController,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    console,
  }
  createContext(sandbox)
  runInContext(INSTRUMENTED, sandbox, { filename: 'client.js' })
  assert.equal(typeof factory, 'function')

  let current = null
  let dirty = false
  let effects = []
  let root = null
  let rootElement = null

  const depsChanged = (before, after) => !before || !after
    || before.length !== after.length || after.some((value, index) => !Object.is(value, before[index]))
  const slot = (kind, create) => {
    assert.ok(current, 'hook 只能在组件渲染中调用')
    const index = current.index++
    const found = current.hooks[index]
    if (!found) {
      const created = { kind, ...create() }
      current.hooks[index] = created
      return created
    }
    assert.equal(found.kind, kind, `hook 顺序改变：${found.kind} → ${kind}`)
    return found
  }
  const React = {
    createElement(type, props, ...children) {
      const next = { ...(props ?? {}) }
      if (children.length === 1) next.children = children[0]
      else if (children.length > 1) next.children = children
      return { type, props: next }
    },
    createContext(value) { return { value } },
    useContext() { return undefined },
    useRef(initial) { return slot('ref', () => ({ current: initial })) },
    useState(initial) {
      const hook = slot('state', () => ({ value: typeof initial === 'function' ? initial() : initial }))
      if (!hook.setter) {
        hook.setter = update => {
          const value = typeof update === 'function' ? update(hook.value) : update
          if (!Object.is(value, hook.value)) {
            hook.value = value
            dirty = true
          }
        }
      }
      return [hook.value, hook.setter]
    },
    useCallback(fn, deps) {
      const hook = slot('callback', () => ({ fn, deps }))
      if (depsChanged(hook.deps, deps)) {
        hook.fn = fn
        hook.deps = deps
      }
      return hook.fn
    },
    useEffect(fn, deps) {
      const hook = slot('effect', () => ({ deps: undefined, cleanup: null }))
      if (depsChanged(hook.deps, deps)) {
        hook.deps = deps ? deps.slice() : undefined
        effects.push({ hook, fn })
      }
    },
  }

  const rawChildren = value => value === null || value === undefined || typeof value === 'boolean'
    ? [] : Array.isArray(value) ? value.flatMap(rawChildren) : [value]

  function dispose(node) {
    if (!node) return
    if (node.kind === 'instance') {
      for (const hook of node.instance.hooks) {
        if (hook.kind !== 'effect' || typeof hook.cleanup !== 'function') continue
        const cleanup = hook.cleanup
        hook.cleanup = null
        cleanup()
      }
      dispose(node.instance.rendered)
    } else if (node.kind === 'host') {
      for (const child of node.children) dispose(child)
    }
  }

  function render(raw, old) {
    if (raw === null || raw === undefined || typeof raw === 'boolean') return null
    if (typeof raw === 'string' || typeof raw === 'number') return { kind: 'text', value: String(raw) }
    assert.equal(typeof raw, 'object', '无法渲染的节点')
    if (typeof raw.type === 'function') {
      let instance = old?.kind === 'instance' && old.type === raw.type ? old.instance : null
      if (!instance) {
        dispose(old)
        instance = { hooks: [], index: 0, props: raw.props, rendered: null }
      }
      instance.index = 0
      instance.props = raw.props
      const previous = current
      current = instance
      let returned
      try { returned = raw.type(raw.props) } finally { current = previous }
      instance.rendered = render(returned, instance.rendered)
      return { kind: 'instance', type: raw.type, props: raw.props, instance, rendered: instance.rendered }
    }
    assert.equal(typeof raw.type, 'string', '未知组件类型')
    const children = rawChildren(raw.props.children)
    const before = old?.kind === 'host' && old.type === raw.type ? old.children : []
    if (old && old.kind === 'host' && old.type !== raw.type) dispose(old)
    const rendered = children.map((child, index) => render(child, before[index]))
    for (let index = rendered.length; index < before.length; index += 1) dispose(before[index])
    return { kind: 'host', type: raw.type, props: raw.props, children: rendered }
  }

  function flush() {
    let passes = 0
    while (dirty || effects.length > 0) {
      assert.ok((passes += 1) <= 40, '组件渲染/副作用没有收敛')
      dirty = false
      const previous = current
      root = render(rootElement, root)
      current = previous
      const queued = effects
      effects = []
      for (const { hook, fn } of queued) {
        if (typeof hook.cleanup === 'function') {
          const cleanup = hook.cleanup
          hook.cleanup = null
          cleanup()
        }
        const cleanup = fn()
        hook.cleanup = typeof cleanup === 'function' ? cleanup : null
      }
    }
    return root
  }

  const client = factory(name => {
    assert.equal(name, 'react')
    return React
  })
  const internals = client.__test
  assert.ok(internals && internals.SshImportPanel && internals.OperationPanel
    && internals.OperationResult && internals.ScheduleStatus)

  return {
    h: React.createElement,
    internals,
    get root() { return root },
    mount(element) { rootElement = element; dirty = true; flush() },
    update(element) { rootElement = element; dirty = true; flush() },
    flush,
    unmount() { dispose(root); root = null; rootElement = null; dirty = false; effects = [] },
  }
}

function walk(node, visit) {
  if (!node) return
  if (node.kind === 'text') { visit(node); return }
  if (node.kind === 'instance') { walk(node.rendered, visit); return }
  visit(node)
  for (const child of node.children) walk(child, visit)
}

function hosts(root, type) {
  const result = []
  walk(root, node => { if (node.kind === 'host' && node.type === type) result.push(node) })
  return result
}

function text(node) {
  if (!node) return ''
  if (node.kind === 'text') return node.value
  if (node.kind === 'instance') return text(node.rendered)
  return node.children.map(text).join('')
}

function buttonLabels(root) {
  return hosts(root, 'button').map(text).filter(Boolean)
}

function button(root, label) {
  const found = hosts(root, 'button').find(node => text(node).trim() === label)
  assert.ok(found, `找不到按钮 ${JSON.stringify(label)}；现有：${JSON.stringify(buttonLabels(root))}`)
  return found
}

function control(root, label) {
  const group = hosts(root, 'label').find(node => text(node.children[0]).replace(/\s+\*$/, '').trim() === label)
  assert.ok(group, `找不到字段 ${JSON.stringify(label)}`)
  return [...hosts(group, 'input'), ...hosts(group, 'select'), ...hosts(group, 'textarea')][0]
}

const setControl = (app, label, value) => {
  control(app.root, label).props.onChange({ target: { value } })
  app.flush()
}

let passed = 0
const failures = []
async function test(label, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${label}`)
  } catch (error) {
    failures.push(label)
    console.error(`FAIL ${label}\n     ${error instanceof Error ? error.stack?.split('\n').slice(0, 9).join('\n     ') : String(error)}`)
  }
}

const overview = formCatalog().filter(action => action.group === 'overview')
const SCHEDULES = overview.find(action => action.key === 'schedules')
const MANAGE = overview.find(action => action.key === 'manageSchedule')
assert.ok(SCHEDULES && MANAGE?.inputs.some(field => field.key === 'keep'))

function operationState(permissions = {}) {
  return {
    actions: overview,
    permissions: { schedule: true, retention: true, snapshot: true, ...permissions },
    vmrun: { found: true, capabilitiesKnown: false, capabilities: [] },
    platformTools: [],
  }
}

const VM = { id: 'vm-a', name: 'Alpha', readOnly: false }
const load = async () => {}

function scheduleJob(overrides = {}) {
  return {
    configured: true, overridden: false, paused: false, intervalMinutes: 60, keep: 7,
    missedPolicy: 'once', items: [], enabled: true, running: false, pending: false,
    canManage: true, canRun: true, retentionAllowed: true,
    attempts: [], cleanup: { enabled: true, pending: false, consecutiveFailures: 0 },
    ...overrides,
  }
}

function schedulePayload(job) {
  return { schedules: { snapshot: scheduleJob({ keep: undefined, ...job.snapshot }), backup: scheduleJob(job.backup) } }
}

function mountPanel(fetchImpl, timers, { permissions = {}, vm = VM } = {}) {
  const app = createClient(fetchImpl, timers)
  app.mount(app.h(app.internals.OperationPanel, { state: operationState(permissions), vm, load }))
  return app
}

function chooseAction(app, key) {
  const select = hosts(app.root, 'select').find(node => node.props['aria-label'] === 'More actions')
  assert.ok(select, '找不到更多操作下拉框')
  select.props.onChange({ target: { value: key } })
  app.flush()
}

function choose(spec, key, value) {
  const field = spec.inputs.find(input => input.key === key)
  assert.ok(field, `目录中缺少字段 ${key}`)
  return { label: field.label, value }
}

await test('SSH：A→B 切换会中止 A；A 迟到成功响应不覆盖 B 的 plan/form', async () => {
  const timers = createTimers()
  const pending = { A: deferred(), B: deferred() }
  const calls = []
  const fetch = async (url, options) => {
    const body = JSON.parse(options.body)
    calls.push({ url, body, signal: options.signal })
    if (url === 'ssh-vault/list') return jsonResponse({ ok: true, value: { version: '1.5.0', hosts: [] } })
    if (url === 'vm-control/sshPlan') return pending[body.id].promise // 故意不因 abort 拒绝，验证显式迟到保护
    throw new Error(`unexpected fetch ${url}`)
  }
  const app = createClient(fetch, timers)
  const { SshImportPanel } = app.internals
  const entry = id => ({ id, state: 'running', name: id })
  app.mount(app.h(SshImportPanel, { entry: entry('A'), knownHost: '', onClose() {} }))
  await settle()
  app.flush()
  const planCalls = () => calls.filter(call => call.url === 'vm-control/sshPlan')
  assert.equal(planCalls().length, 1)
  assert.deepEqual(planCalls()[0].body, { id: 'A', host: '' })
  assert.equal(planCalls()[0].signal.aborted, false)
  const signalA = planCalls()[0].signal

  app.update(app.h(SshImportPanel, { entry: entry('B'), knownHost: '', onClose() {} }))
  await settle()
  app.flush()
  assert.equal(signalA.aborted, true, '切换时必须执行旧 effect cleanup')
  assert.equal(hosts(app.root, 'button').some(node => text(node) === 'Import'), false, 'B 尚未返回时不能保留可导入的 A 表单')
  assert.equal(planCalls().length, 2)
  assert.equal(planCalls()[1].body.id, 'B')
  assert.equal(planCalls()[1].signal.aborted, false)

  const pendingB = planCalls()[1]
  pending.B.resolve(sshPlanResponse({ alias: 'bravo', host: '10.0.0.20', user: 'ops' }))
  await settle()
  app.flush()
  assert.equal(control(app.root, 'Alias').props.value, 'bravo')
  assert.equal(control(app.root, 'Host').props.value, '10.0.0.20')

  pending.A.resolve(sshPlanResponse({ alias: 'alpha', host: '10.0.0.10', user: 'root' }))
  await settle()
  app.flush()
  assert.equal(control(app.root, 'Alias').props.value, 'bravo', 'A 响应绝不能覆盖 B')
  assert.equal(control(app.root, 'Host').props.value, '10.0.0.20')
  assert.equal(pendingB.signal.aborted, false)
  assert.equal(timers.pendingCount(), 0, '已结算的探测超时和计划请求不应遗留计时器')
  app.unmount()
})

await test('SSH：卸载会 abort 在途计划，迟到响应不渲染，也不遗留计时器', async () => {
  const timers = createTimers()
  const pending = deferred()
  const calls = []
  const fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body), signal: options.signal })
    if (url === 'ssh-vault/list') return jsonResponse({ ok: true, value: { version: '1', hosts: [] } })
    if (url === 'vm-control/sshPlan') return pending.promise
    throw new Error(`unexpected fetch ${url}`)
  }
  const app = createClient(fetch, timers)
  app.mount(app.h(app.internals.SshImportPanel, { entry: { id: 'unmount-me', state: 'stopped' }, knownHost: '', onClose() {} }))
  await settle()
  app.flush()
  const signal = calls.find(call => call.url === 'vm-control/sshPlan').signal
  assert.equal(signal.aborted, false)
  assert.doesNotMatch(text(app.root), /Imported into the SSH vault/, '先确认尚未回填或导入计划')
  assert.equal(hosts(app.root, 'label').some(node => text(node).startsWith('Alias')), false, '在途时不应已有旧表单')
  app.unmount()
  assert.equal(signal.aborted, true)
  pending.resolve(sshPlanResponse({ alias: 'should-not-appear', host: '10.0.0.99', user: 'late' }))
  await settle()
  assert.equal(app.root, null)
  assert.equal(calls.filter(call => call.url === 'vm-control/sshPlan').length, 1)
  assert.equal(timers.pendingCount(), 0)
})

await test('SSH：切换后计划加载失败，旧 A 表单与 plan 被清空且不可导入', async () => {
  const timers = createTimers()
  const pending = { A: deferred() }
  const calls = []
  const fetch = async (url, options) => {
    const body = JSON.parse(options.body)
    calls.push({ url, body, signal: options.signal })
    if (url === 'ssh-vault/list') return jsonResponse({ ok: true, value: { version: '1', hosts: [] } })
    if (url === 'vm-control/sshPlan') {
      if (body.id === 'A') return pending.A.promise
      if (body.id === 'B') return jsonResponse({ ok: false, error: { message: 'plan unavailable for B' } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const app = createClient(fetch, timers)
  const { SshImportPanel } = app.internals
  const entry = id => ({ id, state: 'running', name: id })
  app.mount(app.h(SshImportPanel, { entry: entry('A'), knownHost: '', onClose() {} }))
  await settle()
  app.flush()
  pending.A.resolve(sshPlanResponse({ alias: 'alpha', host: '10.0.0.10', user: 'root' }))
  await settle()
  app.flush()
  assert.equal(control(app.root, 'Alias').props.value, 'alpha')
  assert.equal(button(app.root, 'Import').props.disabled, false)

  app.update(app.h(SshImportPanel, { entry: entry('B'), knownHost: '', onClose() {} }))
  await settle()
  app.flush()
  assert.match(text(app.root), /plan unavailable for B/)
  assert.equal(hosts(app.root, 'label').some(node => text(node).startsWith('Alias')), false, '失败后不得继续展示 A 表单')
  assert.equal(buttonLabels(app.root).includes('Import'), false, '失败后不得保留任何可提交的导入入口')
  assert.equal(calls.filter(call => call.url === 'ssh-vault/save').length, 0)
  assert.equal(timers.pendingCount(), 0)
  app.unmount()
})

await test('SSH：knownHost 更新丢弃旧表单与未保存编辑，只接受匹配新 planKey 的方案', async () => {
  const timers = createTimers()
  const pending = []
  const fetch = async (url, options) => {
    const body = JSON.parse(options.body)
    if (url === 'ssh-vault/list') return jsonResponse({ ok: true, value: { version: '1', hosts: [] } })
    if (url === 'vm-control/sshPlan') {
      const gate = deferred()
      pending.push({ body, signal: options.signal, gate })
      return gate.promise
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const app = createClient(fetch, timers)
  const { SshImportPanel } = app.internals
  const entry = { id: 'A', state: 'running', name: 'Alpha' }
  app.mount(app.h(SshImportPanel, { entry, knownHost: '', onClose() {} }))
  await settle()
  app.flush()
  pending[0].gate.resolve(sshPlanResponse({ alias: 'alpha', host: '10.0.0.10', user: 'root' }))
  await settle()
  app.flush()
  setControl(app, 'Alias', 'unsaved-edit')
  assert.equal(control(app.root, 'Alias').props.value, 'unsaved-edit')

  app.update(app.h(SshImportPanel, { entry, knownHost: '10.0.0.11', onClose() {} }))
  await settle()
  app.flush()
  assert.equal(pending.length, 2)
  assert.deepEqual(pending[1].body, { id: 'A', host: '10.0.0.11' })
  assert.equal(pending[0].signal.aborted, true)
  assert.equal(hosts(app.root, 'label').some(node => text(node).startsWith('Alias')), false)
  pending[1].gate.resolve(sshPlanResponse({ alias: 'alpha-ip', host: '10.0.0.11', user: 'root' }))
  await settle()
  app.flush()
  assert.equal(control(app.root, 'Alias').props.value, 'alpha-ip')
  assert.equal(control(app.root, 'Host').props.value, '10.0.0.11')
  assert.equal(timers.pendingCount(), 0)
  app.unmount()
})

await test('快照缺 snapshot 权限：状态卡不显示 Run now，保存/运行/恢复/重置被 UI 拒绝', async () => {
  const timers = createTimers()
  const calls = []
  const app = createClient(async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) })
    return jsonResponse({ ok: true, value: schedulePayload({}) })
  }, timers)
  const { ScheduleStatus, OperationPanel } = app.internals
  const choices = []
  const job = scheduleJob({ canRun: false, retentionAllowed: false, keep: undefined,
    cleanup: { enabled: false, pending: false, consecutiveFailures: 0 } })
  app.mount(app.h(ScheduleStatus, { kind: 'snapshot', job, choose: (key, values) => choices.push({ key, values }) }))
  const labels = buttonLabels(app.root)
  assert.ok(labels.includes('Pause') && labels.includes('Remove schedule'))
  assert.ok(!labels.includes('Run now'), `无 snapshot 权限的已启用任务不得出现立即运行：${JSON.stringify(labels)}`)
  assert.ok(!labels.includes('Add or edit') && !labels.includes('Reset to configuration'))
  button(app.root, 'Pause').props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(choices)),
    [{ key: 'manageSchedule', values: { scheduleKind: 'snapshot', scheduleAction: 'pause' } }])
  app.unmount()

  app.mount(app.h(OperationPanel, { state: operationState({ snapshot: false }), vm: VM, load }))
  chooseAction(app, 'manageSchedule')
  setControl(app, choose(MANAGE, 'scheduleKind').label, 'snapshot')
  const submit = () => hosts(app.root, 'button').find(node => node.props.type === 'submit')
  const form = () => hosts(app.root, 'form')[0]
  for (const action of ['save', 'run', 'reset']) {
    setControl(app, choose(MANAGE, 'scheduleAction').label, action)
    assert.equal(submit().props.disabled, true, `${action} 应被禁用`)
    assert.match(text(app.root), /permissions\.snapshot = false/, '应就地说明具体权限拒绝')
    await form().props.onSubmit({ preventDefault() {} })
    await settle()
    app.flush()
    assert.equal(calls.filter(call => call.url === 'vm-control/manageSchedule').length, 0, `${action} 被拒绝时不应发请求`)
  }
  for (const action of ['pause', 'remove']) {
    setControl(app, choose(MANAGE, 'scheduleAction').label, action)
    assert.equal(submit().props.disabled, false, `${action} 是后端明确允许的例外`)
    assert.doesNotMatch(text(app.root), /permissions\.snapshot = false/)
  }
  assert.equal(timers.pendingCount(), 0)
  app.unmount()
})

await test('调度轮询：选择 schedules 后按 7000ms 串行刷新，内容随响应更新', async () => {
  const timers = createTimers()
  const calls = []
  let release
  let jobs = schedulePayload({ snapshot: { running: true, nextRunAt: undefined, keep: undefined },
    backup: { lastSuccessAt: Date.UTC(2026, 0, 2, 3, 4, 5), nextRunAt: undefined } })
  const fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body), signal: options.signal })
    if (url === 'vm-control/schedules') {
      if (release) { const next = release; release = null; await next.promise }
      return jsonResponse({ ok: true, value: jobs })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const app = mountPanel(fetch, timers)
  chooseAction(app, 'schedules')
  assert.equal(calls.length, 0, '选择后不立即发送，首个刷新在 7 秒')
  assert.deepEqual(timers.pendingDelays(), [7000])
  await timers.advance(6999)
  assert.equal(calls.length, 0)
  await timers.advance(1)
  app.flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'vm-control/schedules')
  assert.deepEqual(calls[0].body, { id: 'vm-a' })
  let rendered = text(app.root)
  assert.match(rendered, /Alpha|Running/)
  assert.match(rendered, /Running/)
  assert.match(rendered, /Keep 7/)
  assert.deepEqual(timers.pendingDelays(), [7000])

  // 首个新刷新保持未决：推进再多时间也不得叠发第二个请求。
  jobs = schedulePayload({ snapshot: { running: false, intervalMinutes: 15, keep: 3, cleanup: {
    enabled: true, pending: true, retryAt: 123456789, consecutiveFailures: 0 } } })
  const gate = deferred()
  release = gate
  await timers.advance(7000)
  assert.equal(calls.length, 2)
  await timers.advance(20000)
  assert.equal(calls.length, 2, '必须等上一次响应落盘后才安排下一次')
  assert.equal(timers.pendingCount(), 0, '在途刷新不应提前挂上下一次计时器')
  gate.resolve()
  await settle()
  app.flush()
  rendered = text(app.root)
  assert.match(rendered, /Every 15 min · Keep 3/)
  assert.match(rendered, /Retention cleanup · Pending/)
  assert.doesNotMatch(rendered, /Running/)
  assert.deepEqual(timers.pendingDelays(), [7000], '成功后恰有一个下一次刷新')
  app.unmount()
  assert.equal(timers.pendingCount(), 0)
})

await test('调度轮询：卸载或切换 key 会 abort 在途请求并清除计时器；迟到响应不复活轮询', async () => {
  const timers = createTimers()
  const pending = []
  const calls = []
  const fetch = async (url, options) => {
    const gate = deferred()
    calls.push({ url, body: JSON.parse(options.body), signal: options.signal, gate })
    pending.push(gate)
    return gate.promise // 同样故意让传输层忽略 abort，检查 effect 的显式判断与清理
  }
  const app = mountPanel(fetch, timers)
  chooseAction(app, 'schedules')
  await timers.advance(7000)
  assert.equal(calls.length, 1)
  const firstSignal = calls[0].signal
  assert.equal(firstSignal.aborted, false)
  app.unmount()
  assert.equal(firstSignal.aborted, true, '卸载须 abort 当前请求')
  assert.equal(timers.pendingCount(), 0, '卸载须 clearTimeout')
  pending[0].resolve(jsonResponse({ ok: true, value: schedulePayload({ snapshot: { running: true, nextRunAt: undefined, keep: undefined } }) }))
  await settle()
  assert.equal(app.root, null)
  assert.equal(timers.pendingCount(), 0, '迟到响应不得在卸载后重新挂计时器')

  // 同一组件切换 vm id：旧 effect cleanup 取消旧请求，新 effect 从新的 7 秒开始。
  const app2 = mountPanel(fetch, timers)
  const pendingBefore = pending.length
  chooseAction(app2, 'schedules')
  await timers.advance(7000)
  const oldSignal = calls[pendingBefore].signal
  const vmB = { id: 'vm-b', name: 'Beta', readOnly: false }
  app2.update(app2.h(app2.internals.OperationPanel, { state: operationState(), vm: vmB, load }))
  assert.equal(oldSignal.aborted, true)
  assert.equal(timers.pendingCount(), 1, '新 VM 轮询只有新计时器')
  pending[pendingBefore].resolve(jsonResponse({ ok: true, value: schedulePayload({ snapshot: { running: true, nextRunAt: undefined, keep: undefined } }) }))
  await settle()
  app2.flush()
  assert.doesNotMatch(text(app2.root), /Running/)
  await timers.advance(7000)
  assert.deepEqual(calls.at(-1).body, { id: 'vm-b' })
  assert.equal(calls[pendingBefore + 1].signal.aborted, false)
  app2.unmount()
  assert.equal(calls[pendingBefore + 1].signal.aborted, true)
  assert.equal(timers.pendingCount(), 0)
})

await test('保留策略：无权保存间隔不清 keep；授权视图显示保留 7 份', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'dsh-v150-client-'))
  try {
    const vm = path.join(temp, 'other.vmx')
    const inventory = { trashDir: path.join(temp, 'trash'), writable: target => target === vm }
    const config = { schedules: [{ vm, kind: 'backup', intervalMinutes: 1440, keep: 7 }] }
    const noRetention = { schedule: true, retention: false }
    const withRetention = { schedule: true, retention: true }
    await changePolicy(inventory, config, noRetention, vm, {
      scheduleKind: 'backup', scheduleAction: 'save', intervalMinutes: 60, missedPolicy: 'once',
    })
    const stored = await policies(inventory, config)
    const kept = stored.local.get(scheduleKey(vm, 'backup'))
    assert.equal(kept.intervalMinutes, 60)
    assert.equal(kept.keep, 7, '无 retention 权限保存其他字段后既有 keep 必须保留')
    await assert.rejects(changePolicy(inventory, config, noRetention, vm, {
      scheduleKind: 'backup', scheduleAction: 'save', intervalMinutes: 30, keep: 2,
    }), /Requires retention permission/)
    assert.equal((await policies(inventory, config)).local.get(scheduleKey(vm, 'backup')).keep, 7)

    const invisible = await scheduleInfo(inventory, vm, config, noRetention)
    assert.equal(invisible.schedules.backup.keep, undefined)
    assert.equal(invisible.schedules.backup.intervalMinutes, 60)
    assert.equal(invisible.schedules.backup.cleanup.enabled, false)
    const authorized = await scheduleInfo(inventory, vm, config, withRetention)
    assert.equal(authorized.schedules.backup.keep, 7)
    assert.equal(authorized.schedules.backup.overridden, true)
    assert.equal(authorized.schedules.backup.enabled, true)
    assert.equal(authorized.schedules.backup.cleanup.enabled, true)

    const timers = createTimers()
    const app = createClient(async () => { throw new Error('display-only render must not fetch') }, timers)
    const chosen = []
    app.mount(app.h(app.internals.OperationResult, {
      action: 'schedules', value: authorized,
      choose: (key, values) => chosen.push({ key, values }),
    }))
    assert.match(text(app.root), /Every 60 min · Keep 7/)
    button(app.root, 'Add or edit').props.onClick()
    assert.deepEqual(JSON.parse(JSON.stringify(chosen)), [{ key: 'manageSchedule', values: {
      scheduleKind: 'backup', scheduleAction: 'save', intervalMinutes: 60, keep: 7, missedPolicy: 'once',
    } }], '授权编辑初值必须来自后端保留后的 7')
    app.unmount()
    assert.equal(timers.pendingCount(), 0)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

if (failures.length) {
  console.error(`\n${passed} passed, ${failures.length} failed: ${failures.join('; ')}`)
  process.exitCode = 1
} else {
  console.log(`\n${passed} passed, 0 failed`)
}
