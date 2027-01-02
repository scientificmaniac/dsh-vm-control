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
  "    return {\n      __test: { VmToolRow, VmCommandRow, VmControlSettings, TaskCenter, SnapshotPanel, ConfigPanel, SshImportPanel, SshPanel, SshStatus, OperationPanel, OperationResult, ScheduleStatus },\n      inject: ['slots'],")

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
    setInterval: () => 1,
    clearInterval: () => {},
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
    window,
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
  const item = hosts(app.root, 'button').find(node => node.props['data-action'] === key)
  assert.ok(item, '找不到操作入口 ' + key)
  item.props.onClick()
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
  assert.equal(button(app.root, 'Copy SSH command').props.disabled, false)

  app.update(app.h(SshImportPanel, { entry: entry('B'), knownHost: '', onClose() {} }))
  await settle()
  app.flush()
  assert.match(text(app.root), /plan unavailable for B/)
  assert.equal(hosts(app.root, 'label').some(node => text(node).startsWith('Alias')), false, '失败后不得继续展示 A 表单')
  assert.equal(buttonLabels(app.root).includes('Copy SSH command'), false, '失败后不得保留旧目标命令')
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

const sshEntry = { ...VM, sshKey: 'a'.repeat(64), sshInstance: 'b'.repeat(64), state: 'running' }
const linkedHost = { alias: 'dev', host: '192.0.2.1', port: 2200, revision: 'v1', key: sshEntry.sshKey, instance: sshEntry.sshInstance }
const ok = value => jsonResponse({ ok: true, value })

async function mountSsh({ entry = sshEntry, link = linkedHost, view, fetch, start, editor } = {}) {
  const calls = [], remembered = [], timers = createTimers()
  const details = {
    key: entry.sshKey, instance: entry.sshInstance, writable: true, terminal: true, candidates: [], link, ...view,
  }
  const app = createClient(async (url, opts) => {
    const payload = JSON.parse(opts.body)
    calls.push({ url, payload, signal: opts.signal })
    if (url.endsWith('/sshPlan')) return ok({ plan: {
      alias: 'dev', host: '192.0.2.1', username: 'guest', port: 22, description: '', shell: 'bash', tags: [],
      importAllowed: true, privateKeyPath: '/must-not-cross', password: 'must-not-cross', authType: 'password',
    } })
    assert.equal(url, 'ssh-vault/vmLinks')
    return fetch?.(payload, calls) ?? ok(details)
  }, timers)
  const overview = {
    links: link ? { [entry.sshKey]: link } : {}, refresh() {},
    remember(...args) { remembered.push(args) },
  }
  const props = { entry, overview, guard: {}, getEditor: () => editor, start }
  const update = patch => app.update(app.h(app.internals.SshPanel, { ...props, ...patch }))
  const click = label => {
    const btn = button(app.root, label)
    assert.ok(!btn.props.disabled)
    const result = btn.props.onClick()
    app.flush()
    return result
  }
  const refresh = async () => { await settle(); app.flush() }
  update()
  await refresh()
  return { app, calls, remembered, timers, update, click, refresh, overview }
}

await test('SSH：只把公开建议交给保险库表单，VM 客户端不再接触登录凭据', async () => {
  let received
  const ui = await mountSsh({ link: null, editor(props) { received = props; return null } })
  await ui.click('Create and link')
  await ui.refresh()
  assert.deepEqual(Object.keys(received.vm.seed).sort(), ['alias', 'description', 'host', 'port', 'shell', 'tags', 'username'])
  assert.equal(received.vm.key, sshEntry.sshKey)
  assert.doesNotMatch(JSON.stringify(received), /must-not-cross/)
  assert.deepEqual(ui.calls.map(c => c.payload.action ?? 'plan'), ['view', 'plan'])
  ui.app.unmount()
})

await test('SSH：缺少插件、锁定与无权限时只保留安全命令，不出现保存或密码框', async () => {
  for (const response of [jsonResponse({}, { status: 404 }), jsonResponse({}, { status: 403 }),
    jsonResponse({ ok: false, error: { code: 'locked', message: 'Vault locked' } })]) {
    const ui = await mountSsh({ link: null, fetch: () => response })
    await ui.refresh()
    assert.match(text(ui.app.root), /ssh guest@192\.0\.2\.1/)
    assert.ok(!hosts(ui.app.root, 'input').some(node => node.props.type === 'password'))
    assert.ok(!buttonLabels(ui.app.root).includes('Create and link'))
    const host = hosts(ui.app.root, 'input').find(node => node.props.value === '192.0.2.1')
    host.props.onChange({ target: { value: 'invalid host' } })
    ui.app.flush()
    assert.equal(button(ui.app.root, 'Copy SSH command').props.disabled, true)
    ui.app.unmount()
  }
})

await test('SSH：地址变化显示两个地址和指纹，拒绝后不写，确认只发送复核令牌及版本', async () => {
  const report = { state: 'changed', identity: 'verified', changed: true, oldHost: linkedHost.host, port: 2200,
    address: '192.0.2.2', source: 'tools', tools: 'running', fingerprint: 'SHA256:fixture', review: 'one-use' }
  const ui = await mountSsh({ fetch: p => p.action === 'check' ? ok(report)
    : p.action === 'update' ? ok({ link: { ...linkedHost, host: report.address } }) : undefined })
  await ui.click('Check SSH')
  await ui.refresh()
  for (const field of [report.oldHost, report.address, report.fingerprint, 'Verified']) assert.ok(text(ui.app.root).includes(field))
  assert.equal(ui.remembered[0][2].state, 'changed')
  let prompt
  ui.app.window.confirm = message => { prompt = message; return false }
  await ui.click('Confirm address update')
  assert.ok(prompt.includes(report.oldHost) && prompt.includes(report.address) && prompt.includes(report.fingerprint))
  assert.deepEqual(ui.calls.map(c => c.payload.action), ['view', 'check'])
  ui.app.window.confirm = () => true
  await ui.click('Confirm address update')
  await ui.refresh()
  assert.deepEqual(ui.calls[2].payload, { action: 'update', key: sshEntry.sshKey, instance: sshEntry.sshInstance,
    revision: 'v1', confirm: true, review: 'one-use' })
  assert.ok(!buttonLabels(ui.app.root).includes('Confirm address update'))
  ui.app.unmount()
})

await test('SSH：启动被拒绝不检查；主动启动成功才等待，取消只终止检查且忽略迟到响应', async () => {
  let allowed = false, starts = 0
  const pending = deferred()
  const ui = await mountSsh({ entry: { ...sshEntry, state: 'stopped' },
    start: async () => { starts++; return allowed }, fetch: p => p.action === 'check' ? pending.promise : undefined })
  await ui.click('Start and check SSH')
  await ui.refresh()
  assert.equal(ui.calls.length, 1)
  allowed = true
  const work = ui.click('Start and check SSH')
  await ui.refresh()
  assert.equal(ui.calls[1].payload.action, 'check')
  assert.equal(ui.calls[1].payload.wait, true)
  assert.equal(starts, 2)
  await ui.click('Cancel')
  assert.ok(ui.calls[1].signal.aborted)
  pending.resolve(ok({ state: 'ready' }))
  await work
  await ui.refresh()
  assert.match(text(ui.app.root), /cancelled/i)
  assert.equal(ui.remembered.length, 0)
  assert.equal(ui.timers.pendingCount(), 0)
  assert.equal(starts, 2)
  ui.app.unmount()
})

await test('SSH：只读可查看诊断，禁用终端和身份过期时不会显示对应入口', async () => {
  const ui = await mountSsh({ view: { writable: false, terminal: false }, fetch: p => p.action === 'check'
    ? ok({ state: 'mismatch', changed: true, known: [{ type: 'ssh-ed25519', fingerprint: 'known-key' }],
      scanned: [{ type: 'ssh-ed25519', fingerprint: 'different-key' }] }) : undefined })
  await ui.click('Check SSH')
  await ui.refresh()
  assert.match(text(ui.app.root), /known-key.*different-key/)
  assert.deepEqual(buttonLabels(ui.app.root), ['Reload', 'Check SSH', 'Wait and check SSH'])
  ui.app.unmount()
  const stale = await mountSsh({ link: { ...linkedHost, stale: true } })
  assert.deepEqual(buttonLabels(stale.app.root), ['Reload', 'Change link', 'Unlink'])
  stale.app.unmount()
})

await test('SSH：关联、取消关联与连接都需要确认，选择时不传用户名或主机地址', async () => {
  const ui = await mountSsh({ view: { candidates: [{ alias: 'work', host: '192.0.*.*', port: 22, target: 'v2' }] },
    fetch: p => p.action === 'link' ? ok({ link: { alias: 'work' } }) : undefined })
  await ui.click('Change link')
  hosts(ui.app.root, 'select')[0].props.onChange({ target: { value: 'v2' } })
  ui.app.flush()
  ui.app.window.confirm = () => false
  for (const label of ['Link host', 'Unlink', 'Connect SSH']) await ui.click(label)
  assert.equal(ui.calls.length, 1)
  ui.app.window.confirm = () => true
  await ui.click('Link host')
  assert.deepEqual(ui.calls[1].payload, { action: 'link', target: 'v2', revision: 'v1', key: sshEntry.sshKey,
    instance: sshEntry.sshInstance, confirm: true })
  ui.app.unmount()
})

await test('SSH：主机状态只在同一关联、运行中且检查未过期时显示已核验', async () => {
  const app = createClient(() => { throw Error('must not fetch') }, createTimers())
  const key = sshEntry.sshKey
  const draw = (vm, row) => {
    app.update(app.h(app.internals.SshStatus, { vm, overview: {
      tools: { [key]: 'running' }, links: { [key]: linkedHost },
      checks: { [key]: { state: 'ready', revision: 'v1', at: Date.now(), ...row } },
    } }))
    return text(app.root)
  }
  assert.match(draw(sshEntry), /SSH dev.*Verified.*Tools Running/)
  assert.match(draw(sshEntry, { at: Date.now() - 61000 }), /Unchecked/)
  assert.match(draw(sshEntry, { revision: 'replaced' }), /Unchecked/)
  assert.match(draw({ ...sshEntry, state: 'stopped' }), /Not ready/)
  assert.doesNotMatch(draw({ ...sshEntry, sshInstance: 'replaced' }), /Verified/)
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

await test('系统图标覆盖 VMX 标识、Arm 前缀、旧版别名和其他系统，图案仅使用内联 SVG', async () => {
  const cases = {
    windows: ['windows11-64', 'ARM-Windows11-64'], winClassic: ['winXPPro-64', 'whistler', 'nt4', 'winVista', 'windows7-64'],
    winModern: ['windows8', 'windows9-64', 'arm-windows10-64'],
    server: ['longhorn', 'winNetStandard', 'windows9srv-64', 'windows2019srvNext-64', 'windows2022srvNext-64'],
    ubuntu: ['ubuntu', ' ARM-ubuntu-64 '], debian: ['debian13-64'], kali: ['kali-64'], mint: ['linuxMint-64'],
    centos: ['centos7-64'], rocky: ['arm-rockyLinux-64'], alma: ['almaLinux-64'], redhat: ['redhat', 'rhel10-64'],
    fedora: ['arm-fedora-64'], oracle: ['oraclelinux10-64'], amazon: ['amazonlinux3-64'],
    opensuse: ['opensuse-64'], suse: ['suse', 'sles16-64'], photon: ['arm-vmware-photon-64'],
    flatcar: ['flatcar-64'], coreos: ['coreos-64'], arch: ['archlinux-64'], alpine: ['alpine-64'],
    kylin: ['kylinlinux-64'], asianux: ['asianux8-64'], miracle: ['miraclelinux-64'], pardus: ['pardus-64'],
    prolinux: ['prolinux-64'], fusionos: ['fusionos-64'], mandriva: ['mandrake', 'mandriva-64'],
    turbo: ['turbolinux'], novell: ['nld9', 'netware6', 'oes'], java: ['sjds'],
    linux: ['genericLinux', 'other24xlinux', 'other6xlinux-64', 'arm-other7xlinux-64'],
    macos: ['darwin25-64'], freebsd: ['arm-freeBSD15-64'], bsd: ['openbsd', 'netbsd'], solaris: ['solaris11-64'],
    esxi: ['vmkernel', 'arm-vmkernel9'], crx: ['CRXPod1-64', 'arm-CRXSys2-64'], hyperv: ['winHyperV'],
    dos: ['dos'], os2: ['os2experimental'], ecs: ['eComStation2'], sco: ['openserver6'], unixware: ['unixware7'],
    other: ['other', 'arm-other-64', 'vmware-encrypted', 'unknown-64', ''],
  }
  const samples = Object.entries(cases).flatMap(([icon, keys]) => keys.map(guestOS => ({ icon, guestOS })))
  samples.push(
    { icon: 'other', guestOS: 'other', guestFamily: 'bsd' },
    { icon: 'other', guestOS: 'vmware-encrypted', guestDistro: 'Fedora' },
    { icon: 'linux', guestFamily: 'linux' },
    { icon: 'windows', guestOS: 'windows11-64', guestDistro: 'Ubuntu' },
    { icon: 'debian', guestOS: 'debian13-64', guestDistro: 'Linux' },
    { icon: 'mint', guestOS: 'ubuntu-64', guestDistro: 'Linux Mint' },
    { icon: 'kali', guestOS: 'debian13-64', guestDistro: 'Kali GNU/Linux' },
  )
  const vms = samples.map(({ icon, ...vm }, i) => ({
    id: 'os-' + i, name: 'Windows 11 clone ' + i, vmx: '/test/' + i + '.vmx', tags: [], state: 'stopped', ...vm,
  }))
  const app = createClient(async url => {
    assert.equal(url, 'vm-control/list')
    return jsonResponse({ ok: true, value: { vms, vmrun: { found: true } } })
  }, createTimers())
  app.mount(app.h(app.internals.VmControlSettings))
  await settle()
  app.flush()
  const logos = () => hosts(app.root, 'span').filter(node => node.props.className === 'vm-logo')
  const icons = logos()
  assert.deepEqual(icons.map(n => n.props['data-os']), samples.map(v => v.icon))
  assert.equal(hosts(app.root, 'img').length + hosts(app.root, 'image').length, 0)
  for (const [i, logo] of icons.entries()) {
    assert.ok(logo.props['aria-label'])
    const [svg] = hosts(logo, 'svg')
    assert.equal(svg.props.viewBox, samples[i].icon === 'other' ? '0 0 24 24' : '0 0 32 32')
    assert.ok(svg.children.length > 0)
  }
  assert.ok(icons.some(n => n.props.title === 'Windows 10 · windows9-64'))
  assert.ok(icons.some(n => n.props.title === 'Windows Server 2025 · windows2022srvNext-64'))
  assert.match(icons.at(-1).props.title, /VMware Tools.*Kali Linux.*debian13-64/)
  const search = hosts(app.root, 'input').find(node => node.props.type === 'search')
  search.props.onChange({ target: { value: 'Kali Linux' } })
  app.flush()
  assert.deepEqual(logos().map(n => n.props['data-os']), ['kali', 'kali'])
  button(app.root, 'Filters').props.onClick()
  app.flush()
  const select = hosts(app.root, 'select').find(n => n.props['aria-label'] === 'All systems')
  assert.ok(hosts(select, 'option').some(n => text(n) === 'Kali Linux · debian13-64'))
  select.props.onChange({ target: { value: 'Kali Linux · debian13-64' } })
  app.flush()
  assert.equal(logos().length, 1)
  app.unmount()
})

await test('紧凑列表只显示当前电源动作，设置、筛选和多选按需展开，链接指向本项目', async () => {
  const requests = []
  const vms = ['running', 'paused', 'suspended', 'stopped', 'missing', 'running'].map((state, i) => ({
    id: 'vm-' + i, name: 'VM ' + i, vmx: '/vms/' + i + '.vmx', state, tags: ['test'],
    missing: state === 'missing', readOnly: i === 5, guestOS: 'ubuntu-64', cpus: 2, memoryMB: 4096,
  }))
  const app = createClient(async (url, init) => {
    requests.push([url, JSON.parse(init.body)])
    return jsonResponse({ ok: true, value: url === 'vm-control/list' ? {
      vms, vmrun: { found: true }, permissions: { power: true, config: true, snapshot: true, delete: false },
    } : {} })
  }, createTimers())
  app.mount(app.h(app.internals.VmControlSettings))
  await settle()
  app.flush()
  const byLabel = label => {
    const node = hosts(app.root, 'button').find(n => n.props['aria-label'] === label)
    assert.ok(node, '找不到按钮 ' + label)
    return node
  }
  const click = label => { byLabel(label).props.onClick(); app.flush() }
  const inputs = type => hosts(app.root, 'input').filter(n => n.props.type === type)
  const primary = () => hosts(app.root, 'button').filter(n => n.props.className === 'vm-btn vm-power')
  assert.deepEqual(primary().map(text), ['Stop', 'Resume', 'Resume', 'Start'])
  assert.equal(hosts(app.root, 'select').length, 0)
  assert.equal(inputs('checkbox').length, 0)
  assert.doesNotMatch(text(app.root), /Search roots|\/vms\/0\.vmx/)
  assert.equal(requests.length, 1)
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'))
  const links = hosts(app.root, 'a')
  assert.deepEqual(links.map(text), ['GitHub', 'npm'])
  assert.deepEqual(links.map(a => a.props.href), [pkg.homepage.split('#')[0], 'https://www.npmjs.com/package/' + pkg.name])
  assert.ok(links.every(a => a.props.target === '_blank' && a.props.rel.includes('noopener')))
  click('Management settings')
  assert.match(text(app.root), /Search roots/)
  await settle()
  app.flush()
  assert.equal(primary().length, 0)
  assert.equal(requests.length, 1, '未打开日志页时不应读取日志')
  click('Back to VM list')
  click('Filters')
  assert.equal(hosts(app.root, 'select').length, 4)
  click('Filters')
  click('Select')
  assert.equal(primary().length, 0)
  assert.equal(inputs('checkbox').length, 7)
  assert.equal(inputs('checkbox').filter(n => n.props.disabled).length, 2)
  click('Done')
  hosts(app.root, 'button').find(n => n.props.className === 'vm-name vm-grow').props.onClick()
  app.flush()
  assert.match(text(app.root), /\/vms\/0\.vmx/)
  click('VM 0 · More actions')
  assert.equal(button(app.root, 'Delete').props.disabled, true)
  for (const label of ['Stop VM 0', 'Resume VM 1', 'Resume VM 2', 'Start VM 3']) {
    click(label)
    await settle()
    app.flush()
  }
  assert.deepEqual(requests.filter(([url]) => url === 'vm-control/power').map(([, body]) => body), [
    { id: 'vm-0', action: 'stop', mode: 'soft' },
    { id: 'vm-1', action: 'unpause' },
    { id: 'vm-2', action: 'start' },
    { id: 'vm-3', action: 'start' },
  ])
  app.unmount()
})

await test('配置面板：只提交改动项，标签空格差异不提交，保存后使用宿主消息', async () => {
  const timers = createTimers()
  const calls = []
  const app = createClient(async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    if (url === 'vm-control/saveConfig') {
      return jsonResponse({ ok: true, value: { ok: true, message: 'Changed notes on Alpha' } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }, timers)
  const { ConfigPanel } = app.internals
  const entry = {
    id: 'vm-a', name: 'Alpha', state: 'stopped', cpus: 8, memoryMB: 8192,
    nics: [{ index: 0, connectionType: 'nat', networkName: '' }],
    toolsSyncTime: false, notes: '', tags: ['prod', 'web'], credentialRef: '',
  }
  const messages = []
  app.mount(app.h(ConfigPanel, { entry, readOnly: false, onChanged: m => messages.push(m), onClose() {} }))
  app.flush()
  const save = () => button(app.root, 'Save changes')
  assert.equal(save().props.disabled, true, '未改动时不能保存')
  setControl(app, 'Tags (comma separated)', 'prod,  web')
  assert.equal(save().props.disabled, true, '只改逗号后的空格不算改动')
  setControl(app, 'Note', 'demo note')
  assert.equal(save().props.disabled, false)
  await hosts(app.root, 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  app.flush()
  assert.deepEqual(calls, [{ url: 'vm-control/saveConfig', body: { id: 'vm-a', notes: 'demo note' } }])
  assert.deepEqual(messages, ['Changed notes on Alpha'], '保存后应显示宿主返回的变更说明')
  app.unmount()
})

await test('配置面板：滑块与数字框联动，按官方规格 32 vCPU / 128 GB 校验', async () => {
  const timers = createTimers()
  const calls = []
  const app = createClient(async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    if (url === 'vm-control/saveConfig') return jsonResponse({ ok: true, value: { ok: true, message: 'saved' } })
    throw new Error(`unexpected fetch ${url}`)
  }, timers)
  const { ConfigPanel } = app.internals
  const entry = {
    id: 'vm-a', name: 'Alpha', state: 'stopped', cpus: 8, memoryMB: 8192,
    nics: [{ index: 0, connectionType: 'nat', networkName: '' }],
    toolsSyncTime: false, notes: '', tags: [], credentialRef: '',
  }
  app.mount(app.h(ConfigPanel, { entry, readOnly: false, onChanged() {}, onClose() {} }))
  app.flush()
  const ranges = () => hosts(app.root, 'input').filter(n => n.props.type === 'range')
  const number = label => hosts(app.root, 'input').find(n => n.props.type === 'number' && n.props['aria-label'] === label)
  const save = () => button(app.root, 'Save changes')
  assert.equal(ranges().length, 2)
  assert.deepEqual(hosts(app.root, 'input').filter(n => n.props.type === 'number').map(n => n.props.value), ['8', '8192'])
  assert.equal(ranges()[0].props['aria-valuetext'], '8 vCPU')
  ranges()[0].props.onChange({ target: { value: '9' } })
  app.flush()
  assert.equal(number('vCPUs').props.value, '9')
  assert.equal(ranges()[0].props['aria-valuetext'], '9 vCPU')
  number('vCPUs').props.onChange({ target: { value: '33' } })
  app.flush()
  assert.match(text(app.root), /Enter an integer from 1 to 32\./)
  assert.equal(save().props.disabled, true, '超过官方 32 vCPU 上限时不能保存')
  number('vCPUs').props.onChange({ target: { value: '32' } })
  app.flush()
  assert.equal(save().props.disabled, false)
  ranges()[0].props.onChange({ target: { value: '1' } })
  app.flush()
  number('Memory (MB)').props.onChange({ target: { value: '131076' } })
  app.flush()
  assert.match(text(app.root), /Enter a multiple of 4 from 4 to 131072 MB\./)
  assert.equal(save().props.disabled, true)
  number('Memory (MB)').props.onChange({ target: { value: '131072' } })
  app.flush()
  assert.equal(save().props.disabled, false)
  assert.equal(ranges()[1].props['aria-valuetext'], '131072 MB')
  button(app.root, '8G').props.onClick()
  app.flush()
  assert.equal(number('Memory (MB)').props.value, '8192')
  await hosts(app.root, 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  app.flush()
  // 内存回到初始值 8192 后不算改动，只提交 cpus。
  assert.deepEqual(calls, [{ url: 'vm-control/saveConfig', body: { id: 'vm-a', cpus: 1 } }])
  app.unmount()
})

await test('Tools 过旧与等待超时分开显示，诊断列出独立的插件权限', async () => {
  for (const [action, value] of [
    ['toolsHealth', { health: 'outdated', permissions: { guest: true, guestExec: false, capture: false } }],
    ['wait-ready', { ok: false, stage: 'tools', reason: 'tools-outdated', waitingFor: 'tools', elapsedMs: 17 }],
  ]) {
    const app = mountPanel(async url => {
      assert.equal(url, 'vm-control/' + action)
      return jsonResponse({ ok: true, value })
    }, createTimers())
    chooseAction(app, action)
    await hosts(app.root, 'form')[0].props.onSubmit({ preventDefault() {} })
    await settle()
    app.flush()
    const output = text(app.root)
    assert.match(output, /VMware Tools is too old/)
    assert.doesNotMatch(output, /Timed out/)
    if (action === 'toolsHealth') assert.match(output, /guest = true.*guestExec = false.*capture = false/)
    else assert.match(output, /SSH/)
    app.unmount()
  }
})

await test('操作目录：先选任务再显示字段，隐藏与当前选项无关的字段', async () => {
  const timers = createTimers()
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    if (url === 'vm-control/wait-ready') return jsonResponse({ ok: true, value: { ok: true, stage: 'ip', elapsedMs: 5 } })
    throw new Error(`unexpected fetch ${url}`)
  }
  const app = mountPanel(fetch, timers)
  const selects = () => hosts(app.root, 'select')
  const numbers = () => hosts(app.root, 'input').filter(n => n.props.type === 'number')
  assert.equal(selects().length, 0, '未选任务时不应渲染任何参数字段')
  assert.equal(numbers().length, 0)
  assert.match(text(app.root), /Manage & restore/)
  chooseAction(app, 'wait-ready')
  assert.equal(selects().length, 1, '等待就绪只显示阶段选择')
  assert.equal(selects()[0].props.value, 'ip')
  assert.deepEqual(numbers().map(n => n.props.value), ['', '2500'], '默认隐藏端口，仅保留超时与轮询')
  selects()[0].props.onChange({ target: { value: 'port' } })
  app.flush()
  assert.deepEqual(numbers().map(n => n.props.value), ['22', '', '2500'], '选端口阶段才显示端口字段')
  selects()[0].props.onChange({ target: { value: 'running' } })
  app.flush()
  assert.deepEqual(numbers().map(n => n.props.value), ['', '2500'], '只看运行状态时隐藏端口字段')
  await hosts(app.root, 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  app.flush()
  assert.deepEqual(calls, [{ url: 'vm-control/wait-ready', body: { id: 'vm-a', confirm: false, stage: 'running', intervalMs: 2500 } }])
  hosts(app.root, 'button').find(n => n.props['aria-label'] === 'Back to actions').props.onClick()
  app.flush()
  chooseAction(app, 'manageSchedule')
  assert.equal(selects().length, 2, '管理定时任务只显示任务类型与操作')
  assert.equal(numbers().length, 0, '未选保存时不显示间隔和保留份数')
  setControl(app, choose(MANAGE, 'scheduleKind').label, 'backup')
  setControl(app, choose(MANAGE, 'scheduleAction').label, 'save')
  assert.equal(selects().length, 3, '保存时才显示错过策略')
  assert.equal(numbers().length, 2, '保存时才显示间隔与保留份数')
  setControl(app, choose(MANAGE, 'scheduleAction').label, 'pause')
  assert.equal(selects().length, 2)
  assert.equal(numbers().length, 0)
  assert.equal(calls.length, 1, '只浏览表单不应发出写请求')
  app.unmount()
})

await test('电源单机和批量报告区分已执行、结果未知和已确认，预检可取消', async () => {
  const vms = ['executed', 'unknown', 'confirmed'].map(id => ({
    id, name: id, vmx: '/vms/' + id + '.vmx', state: 'stopped', tags: [], guestOS: 'ubuntu-64', cpus: 2, memoryMB: 4096,
  }))
  const requests = [], dialogs = []
  const app = createClient(async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push([url, body])
    const value = url === 'vm-control/list'
      ? { vms, vmrun: { found: true }, permissions: { power: true } }
      : url === 'vm-control/preflight'
        ? { task: 'start', status: 'low', memory: { freeBytes: 1, requiredBytes: 4096, status: 'low' }, disks: [] }
        : { status: body.id, ok: body.id === 'confirmed', message: body.id + ' notice' }
    return jsonResponse({ ok: true, value })
  }, createTimers())
  app.mount(app.h(app.internals.VmControlSettings))
  await settle()
  app.flush()
  const click = async node => { await node.props.onClick(); await settle(); app.flush() }
  const notices = () => hosts(app.root, 'div').filter(n => n.props.role === 'status' && text(n).includes('notice'))
  await click(hosts(app.root, 'button').find(n => n.props['aria-label'] === 'Start executed'))
  assert.match(notices()[0].props.style.color, /business-primary/)
  await click(button(app.root, 'Select'))
  hosts(app.root, 'input').find(n => n.props.type === 'checkbox').props.onChange({ target: { checked: true } })
  app.flush()
  app.window.confirm = prompt => { dialogs.push(prompt); return dialogs.length > 1 }
  await click(button(app.root, 'Start'))
  assert.equal(requests.at(-1)[0], 'vm-control/preflight')
  assert.match(dialogs[0], /Available resources below estimate/)
  await click(button(app.root, 'Start'))
  const report = notices().filter(n => text(n).includes(' · '))
  assert.equal(report.length, 3)
  assert.match(report[0].props.style.color, /business-primary/)
  assert.match(report[1].props.style.color, /warn-primary/)
  assert.match(report[2].props.style.color, /success-primary/)
  assert.deepEqual(requests.filter(([k]) => k === 'vm-control/power').map(([, args]) => args.id), ['executed', 'executed', 'unknown', 'confirmed'])
  app.unmount()
})

await test('快照树可展开收起，显示删除影响且回滚默认保护', async () => {
  const calls = []
  const snapshots = ['root', 'child', 'grandchild', 'sibling'].map((name, i) => ({ name, depth: [0, 1, 2, 0][i] }))
  const app = createClient(async (url, init) => {
    calls.push([url, JSON.parse(init.body)])
    return jsonResponse({ ok: true, value: { snapshots, revision: 'v1' } })
  }, createTimers())
  app.mount(app.h(app.internals.SnapshotPanel, { entry: VM, onChanged() {}, onClose() {} }))
  await settle()
  app.flush()
  const click = label => { button(app.root, label).props.onClick(); app.flush() }
  const collapse = () => hosts(app.root, 'button').find(n => n.props['aria-expanded'] !== undefined)
  assert.equal(hosts(app.root, 'ul').length, 3)
  collapse().props.onClick()
  app.flush()
  assert.doesNotMatch(text(app.root), /grandchild/)
  collapse().props.onClick()
  app.flush()
  click('Delete')
  assert.match(text(app.root), /Keep 2 descendants/)
  hosts(app.root, 'input').find(n => n.props.type === 'checkbox').props.onChange({ target: { checked: true } })
  app.flush()
  assert.match(text(app.root), /Delete 3 snapshots/)
  assert.equal(calls.length, 1)
  click('Confirm')
  await settle()
  app.flush()
  assert.deepEqual(calls[1], ['vm-control/snapshotDelete', { id: VM.id, name: 'root', confirm: true, children: true, revision: 'v1' }])
  click('Revert')
  assert.equal(hosts(app.root, 'input').find(n => n.props.type === 'checkbox').props.checked, true)
  click('Confirm')
  await settle()
  app.flush()
  assert.deepEqual(calls[3], ['vm-control/snapshotRevert', { id: VM.id, name: 'root', confirm: true, protect: true, revision: 'v1' }])
  app.unmount()
})

await test('任务中心按真实阶段、结果和 VM 筛选，刷新成功后同步库存，离开时停止轮询', async () => {
  const timers = createTimers()
  const calls = [], loads = []
  const now = Date.now()
  const task = { channel: 'settings', phase: 'clone', action: 'clone', vmx: '/source/test.vmx', status: 'running',
    id: 'job1', startedAt: now - 2000, updatedAt: now, percent: 61, targetVmx: '/demo/Copy.vmx' }
  const rows = [task, { ...task, id: 'job2', status: 'unknown', reason: 'interrupted', targetVmx: '/demo/Interrupted.vmx' },
    { ...task, id: 'job3', status: 'failed', reason: 'destination', targetVmx: '/demo/Failed.vmx', finishedAt: now }]
  const app = createClient(async (url, opts) => {
    calls.push([url, JSON.parse(opts.body)])
    return jsonResponse({ ok: true, value: { tasks: structuredClone(rows) } })
  }, timers)
  app.mount(app.h(app.internals.TaskCenter, {
    state: { vms: [], actions: overview }, load: options => loads.push(options), focusId: 'job1',
  }))
  await settle()
  app.flush()
  assert.equal(hosts(app.root, 'article').length, 3)
  assert.equal(hosts(app.root, 'progress')[0].props.value, 61)
  assert.match(text(app.root), /Cloning VM.*61%/)
  assert.match(text(app.root), /\/demo\/Copy.vmx/)
  assert.match(text(app.root), /will not retry automatically/)
  assert.deepEqual(timers.pendingDelays(), [1200])
  const filter = status => {
    hosts(app.root, 'button').find(n => n.props['data-task-filter'] === status).props.onClick()
    app.flush()
  }
  filter('unknown')
  assert.equal(hosts(app.root, 'article').length, 1)
  assert.match(text(app.root), /Interrupted/)
  assert.equal(hosts(app.root, 'progress').length, 0)
  filter('')
  hosts(app.root, 'input')[0].props.onChange({ target: { value: 'job3' } })
  app.flush()
  assert.equal(hosts(app.root, 'article').length, 1)
  assert.match(text(app.root), /Check the destination/)
  Object.assign(task, { status: 'succeeded', percent: 100, finishedAt: Date.now(), result: { registered: true } })
  await timers.advance(1200)
  app.flush()
  assert.equal(loads.length, 1)
  assert.equal(loads[0].refresh, true)
  assert.deepEqual(timers.pendingDelays(), [7000])
  assert.deepEqual(calls, [['vm-control/tasks', {}], ['vm-control/tasks', {}]])
  app.unmount()
  assert.equal(timers.pendingCount(), 0)
})

await test('任务提交保留预检与确认，回执丢失不自动重试，收到回执直接定位任务', async () => {
  for (const lost of [true, false]) {
    const timers = createTimers()
    const calls = [], opened = []
    const spec = overview.find(item => item.key === 'clone')
    const app = createClient(async (url, options) => {
      calls.push([url, JSON.parse(options.body)])
      if (url === 'vm-control/preflight') return jsonResponse({ ok: true, value: { memory: {}, disks: [] } })
      if (lost) throw new Error('disconnected')
      return jsonResponse({ ok: true, value: { accepted: true, task: { id: 'task-copy' } } })
    }, timers)
    app.mount(app.h(app.internals.OperationPanel, {
      vm: { id: 'source', state: 'stopped', name: 'Source', vmx: '/source/test.vmx' },
      state: { permissions: { clone: true }, actions: [spec], vmrun: { found: true } },
      initialAction: 'clone', onTasks: id => opened.push(id), load: async () => {},
    }))
    for (const [key, value] of [['name', 'New copy'], ['destination', '/copy']]) {
      setControl(app, spec.inputs.find(item => item.key === key).label, value)
    }
    const submit = async () => {
      await hosts(app.root, 'form')[0].props.onSubmit({ preventDefault() {} })
      app.flush()
    }
    app.window.confirm = () => false
    await submit()
    assert.equal(calls.length, 1)
    app.window.confirm = text => text.includes('task center')
    await submit()
    assert.deepEqual(calls.map(([url]) => url), ['vm-control/preflight', 'vm-control/preflight', 'vm-control/clone'])
    assert.equal(calls.at(-1)[1].confirm, true)
    assert.equal(calls.at(-1)[1].background, true)
    if (lost) {
      assert.match(text(app.root), /No submission receipt/)
      assert.equal(button(app.root, 'Run in background').props.disabled, true)
      await submit()
      assert.equal(calls.length, 3)
      button(app.root, 'Task center').props.onClick()
      assert.equal(opened.length, 1)
    } else assert.deepEqual(opened, ['task-copy'])
    app.unmount()
  }
})

await test('环境多选只处理可见且可写的成员，启动按顺序，软关机逆序，切换环境清空选择', async () => {
  const vms = ['web', 'database', 'external', 'readonly', 'missing'].map((name, i) => ({
    name, id: 'm' + i, vmx: '/vms/' + name + '.vmx', tags: [], guestOS: 'ubuntu-64', state: 'stopped',
    readOnly: i === 3, missing: i === 4,
  }))
  const calls = []
  let latest
  const app = createClient(async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push([url, body])
    if (url.endsWith('Environment')) {
      const start = url.endsWith('/startEnvironment')
      for (const file of body.members) vms.find(vm => vm.vmx === file).state = start ? 'running' : 'stopped'
      latest = { id: 'job-' + calls.length, channel: 'settings', status: 'succeeded', phase: 'members',
        startedAt: Date.now(), updatedAt: Date.now(), finishedAt: Date.now(), environmentName: 'Lab',
        action: start ? 'startEnvironment' : 'stopEnvironment', members: body.members.map(vmx => ({ vmx, status: 'succeeded' })) }
      return jsonResponse({ ok: true, value: { accepted: true, task: latest } })
    }
    if (url.endsWith('/tasks')) return jsonResponse({ ok: true, value: { tasks: [latest] } })
    const value = url.endsWith('/list') ? { vms, vmrun: { found: true }, permissions: { config: true, power: true },
      environments: [{ id: 'group-a', name: 'Lab', revision: 'v1', members: [1, 3, 4, 0].map(i => vms[i].vmx) }] }
      : { ok: true, message: 'done' }
    return jsonResponse({ ok: true, value })
  }, createTimers())
  app.mount(app.h(app.internals.VmControlSettings))
  await settle()
  app.flush()
  const group = value => {
    hosts(app.root, 'select').find(n => n.props['aria-label'] === 'Switch environment').props.onChange({ target: { value } })
    app.flush()
  }
  const click = async name => {
    const entry = hosts(app.root, 'button').find(n => n.props['aria-label'] === name) ?? button(app.root, name)
    await entry.props.onClick()
    await settle()
    app.flush()
  }
  const toggle = async () => click('Select')
  group('group-a')
  assert.doesNotMatch(text(app.root), /external/)
  await toggle()
  assert.equal(hosts(app.root, 'input').filter(n => n.props.type === 'checkbox' && n.props.disabled).length, 2)
  await click('Start')
  assert.deepEqual(calls.find(([a]) => a.endsWith('/preflight'))[1].ids, ['m1', 'm0'])
  await settle()
  app.flush()
  assert.deepEqual(hosts(app.root, 'li').map(li => li.props['data-member-state']), ['succeeded', 'succeeded'])
  assert.match(text(app.root), /Lab.*database.*web/)
  await click('Back to VM list')
  const selectAll = () => {
    hosts(app.root, 'input').find(n => n.props.type === 'checkbox').props.onChange({ target: { checked: true } })
    app.flush()
  }
  selectAll()
  await click('Stop')
  await click('Back to VM list')
  const batches = () => calls.filter(([a]) => a.endsWith('Environment'))
  assert.deepEqual(batches().map(([url, { members }]) => [url, members]), [
    ['vm-control/startEnvironment', [vms[1].vmx, vms[0].vmx]],
    ['vm-control/stopEnvironment', [vms[0].vmx, vms[1].vmx]],
  ])
  assert.ok(batches().every(([, b]) => b.confirm && b.background && b.environmentId === 'group-a' && b.environmentRevision === 'v1'))
  hosts(app.root, 'input').find(n => n.props.type === 'search').props.onChange({ target: { value: 'database' } })
  app.flush()
  selectAll()
  await click('Start')
  assert.deepEqual(batches()[2][1].members, [vms[1].vmx])
  assert.ok(!calls.some(([a]) => a.endsWith('/power')))
  await click('Back to VM list')
  group('ungrouped')
  assert.equal(hosts(app.root, 'input').filter(n => n.props.type === 'checkbox').length, 0)
  assert.match(text(app.root), /external/)
  assert.doesNotMatch(text(app.root), /database/)
  app.unmount()
})

await test('从多选保存环境后立即应用回执，迟到的旧列表不覆盖成员', async () => {
  const vms = ['server', 'desktop'].map((name, i) => ({
    id: 'id' + i, vmx: '/lab/' + name + '.vmx', name, tags: [], guestOS: 'ubuntu-64', state: 'stopped',
  }))
  const pending = deferred()
  const list = { vms, environments: [], vmrun: { found: true }, permissions: { config: true } }
  let loads = 0
  const saved = []
  const app = createClient(async (url, init) => {
    if (url.endsWith('/list')) return ++loads === 1 ? jsonResponse({ ok: true, value: list }) : pending.promise
    assert.equal(url, 'vm-control/saveEnvironment')
    const body = JSON.parse(init.body)
    saved.push(body)
    return jsonResponse({ ok: true, value: { environment: { ...body, id: 'lab', revision: 'v2' } } })
  }, createTimers())
  app.mount(app.h(app.internals.VmControlSettings))
  await settle()
  app.flush()
  const click = name => { button(app.root, name).props.onClick(); app.flush() }
  const refresh = hosts(app.root, 'button').find(n => n.props['aria-label'] === 'Refresh').props.onClick()
  click('Select')
  hosts(app.root, 'input').find(n => n.props.type === 'checkbox').props.onChange({ target: { checked: true } })
  app.flush()
  click('Save as environment')
  setControl(app, 'Environment name', 'Lab')
  hosts(app.root, 'button').find(n => n.props['aria-label'] === 'Move desktop up').props.onClick()
  app.flush()
  hosts(app.root, 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  app.flush()
  assert.deepEqual(saved, [{ name: 'Lab', confirm: true, members: [vms[1].vmx, vms[0].vmx] }])
  pending.resolve(jsonResponse({ ok: true, value: list }))
  await refresh
  app.flush()
  assert.equal(hosts(app.root, 'select')[0].props.value, 'lab')
  assert.deepEqual(hosts(app.root, 'div').filter(n => n.props['data-vm']).map(n => n.props['data-vm']), ['id1', 'id0'])
  assert.doesNotMatch(text(app.root), /environment changed/)
  app.unmount()
})

await test('v1.8.0：未验证状态保留推断与原因，不提供确定的电源操作，也不放行受电源约束的修改', async () => {
  const timers = createTimers()
  const vms = [
    { id: 'vm-u', name: 'Unknown', vmx: '/vms/unknown.vmx', tags: [], state: 'unknown', observed: 'running',
      stateVerified: false, stateError: { message: 'vmrun list timed out' }, guestOS: 'ubuntu-64', cpus: 2, memoryMB: 4096 },
    { id: 'vm-r', name: 'Running', vmx: '/vms/running.vmx', tags: [], state: 'running', observed: 'running',
      stateVerified: true, guestOS: 'ubuntu-64', cpus: 2, memoryMB: 4096 },
  ]
  const requests = []
  const app = createClient(async (url, init) => {
    requests.push([url, JSON.parse(init.body)])
    if (url !== 'vm-control/list') return jsonResponse({ ok: true, value: {} })
    return jsonResponse({ ok: true, value: { vms, vmrun: { found: true }, permissions: { power: true, config: true, snapshot: true } } })
  }, timers)
  app.mount(app.h(app.internals.VmControlSettings))
  await settle()
  app.flush()
  assert.deepEqual(requests, [['vm-control/list', { refresh: false }]])
  const statuses = hosts(app.root, 'span').filter(n => n.props.className === 'vm-status vm-bar')
  assert.equal(statuses.length, 2)
  const [unknown, running] = statuses
  assert.equal(text(unknown), 'unverified · possibly running')
  assert.match(unknown.props.style.color, /warn/)
  assert.equal(unknown.props.title, 'vmrun list timed out')
  assert.equal(text(running), 'running')
  assert.doesNotMatch(running.props.style.color, /warn/)
  // state=unknown 不落入 running/paused/stopped/suspended，该行不渲染任何确定的电源按钮；已验证行仍正常提供 Stop。
  const items = hosts(app.root, 'div').filter(n => n.props['data-vm'] !== undefined)
  assert.deepEqual(items.map(n => n.props['data-vm']), ['vm-u', 'vm-r'])
  const primaryOf = item => hosts(item, 'button').filter(n => n.props.className === 'vm-btn vm-power')
  assert.equal(primaryOf(items[0]).length, 0)
  assert.deepEqual(primaryOf(items[1]).map(n => text(n).trim()), ['Stop'])
  // 打开 Unknown 的更多操作 → Details：同时保留推断状态、失败原因与验证结论。
  const menus = hosts(items[0], 'button').filter(n => (n.props['aria-label'] || '').endsWith('More actions'))
  assert.equal(menus.length, 1)
  menus[0].props.onClick()
  app.flush()
  button(app.root, 'Details').props.onClick()
  app.flush()
  const details = text(app.root)
  assert.ok(details.includes('State verification'), details.slice(0, 400))
  assert.ok(details.includes('unverified · possibly running · vmrun list timed out'), details.slice(0, 1200))
  app.unmount()
  assert.equal(timers.pendingCount(), 0)

  const unverifiedPower = 'The state is unverified; the power requirement of this action cannot be confirmed.'
  const displayOnly = async () => { throw new Error('display-only render must not fetch') }
  // 配置面板：未验证状态不能按启发式状态放行 VMX 修改（toolsSyncTime 写入配置）。
  const configApp = createClient(displayOnly, createTimers())
  configApp.mount(configApp.h(configApp.internals.ConfigPanel, {
    entry: { ...vms[0], readOnly: false, notes: '', toolsSyncTime: false, coresPerSocket: 1, nics: [] },
    readOnly: false, onChanged() {}, onClose() {}, guard: { current: null },
  }))
  let save = hosts(configApp.root, 'button').find(n => n.props.type === 'submit')
  assert.ok(save)
  assert.equal(save.props.disabled, true, '没有改动时本就不可保存')
  const sync = hosts(configApp.root, 'input').find(n => n.props.type === 'checkbox')
  assert.ok(sync)
  sync.props.onChange({ target: { type: 'checkbox', checked: true } })
  configApp.flush()
  const alerts = hosts(configApp.root, 'div').filter(n => n.props.role === 'alert').map(text)
  assert.ok(alerts.includes(unverifiedPower), alerts.join(' | '))
  save = hosts(configApp.root, 'button').find(n => n.props.type === 'submit')
  assert.equal(save.props.disabled, true, '未验证电源状态时不能保存会改写 VMX 的配置')
  configApp.unmount()

  // 操作面板：依赖电源状态的操作（关机/离线类）提示未验证并阻断提交。
  const panelApp = createClient(displayOnly, createTimers())
  const state = operationState({ power: true, config: true, snapshot: true })
  state.actions = formCatalog()
  for (const spec of state.actions) if (spec.scope) state.permissions[spec.scope] = true
  panelApp.mount(panelApp.h(panelApp.internals.OperationPanel, { state, vm: { ...vms[0] }, load: async () => {} }))
  const blockedEntry = hosts(panelApp.root, 'button').find(n => n.props['data-action'] === 'migrateBackups')
  assert.ok(blockedEntry, 'overview 应列出受关机约束的 migrateBackups')
  assert.equal(blockedEntry.props.title, unverifiedPower)
  chooseAction(panelApp, 'migrateBackups')
  const tip = hosts(panelApp.root, 'div').find(n => n.props.role === 'status' && text(n) === unverifiedPower)
  assert.ok(tip, '选择受约束的操作后应显示未验证电源提示')
  const submit = hosts(panelApp.root, 'button').find(n => n.props.type === 'submit')
  assert.ok(submit)
  assert.equal(submit.props.disabled, true, '未验证状态不能确认满足电源要求，提交必须禁用')
  panelApp.unmount()
})

await test('v1.8.0：任务终态未保存单独提示并可有界重试，重试只重写记录、不重跑操作', async () => {
  const timers = createTimers()
  const now = Date.now()
  const base = { channel: 'settings', phase: 'clone', action: 'clone', vmx: '/source/test.vmx', status: 'failed', reason: 'destination',
    startedAt: now - 2000, updatedAt: now, finishedAt: now, targetVmx: '/demo/Copy.vmx' }
  const rows = [
    { ...base, id: 'job1', persisted: false, canRetryPersist: true, persistError: 'storage' },
    { ...base, id: 'job2', targetVmx: '/demo/Done.vmx', persisted: false, canRetryPersist: true, persistError: 'storage' },
    { ...base, id: 'job3', status: 'unknown', reason: 'interrupted', targetVmx: '/demo/Interrupted.vmx', finishedAt: undefined, persisted: false, canRetryPersist: false },
  ]
  const calls = []
  const gates = []
  const app = createClient(async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push([url, body])
    if (body.retry) { const gate = deferred(); gates.push(gate); return gate.promise }
    return jsonResponse({ ok: true, value: { tasks: structuredClone(rows), unpersisted: 3, warning: true } })
  }, timers)
  app.mount(app.h(app.internals.TaskCenter, { state: { vms: [], actions: overview }, load: async () => {} }))
  await settle()
  app.flush()
  const retryButtons = () => hosts(app.root, 'button').filter(n => ['Retry save', 'Retrying save…'].includes(text(n).trim()))
  const unsaved = () => hosts(app.root, 'span').filter(n => n.props.role === 'status'
    && text(n) === 'Result not saved to disk · The task finished, but its result could not be written to disk. The operation will not run again.')
  assert.equal(unsaved().length, 3, '每个终态未保存的任务都应单独提示结果未落盘')
  assert.match(text(app.root), /Some task records could not be read or saved\. Check the data directory and free space\./)
  assert.deepEqual(retryButtons().map(n => text(n).trim()), ['Retry save', 'Retry save', 'Retry save'])
  assert.equal(retryButtons()[0].props.disabled, false)
  assert.equal(retryButtons()[1].props.disabled, false)
  assert.equal(retryButtons()[2].props.disabled, true, 'canRetryPersist=false 的未知状态记录不提供重试')
  // 第一次重试：进行中禁用按钮并忽略重复点击。
  retryButtons()[0].props.onClick({ stopPropagation() {} })
  await settle()
  app.flush()
  assert.deepEqual(calls.at(-1), ['vm-control/tasks', { taskId: 'job1', retry: true }])
  assert.deepEqual(retryButtons().map(n => text(n).trim()), ['Retrying save…', 'Retry save', 'Retry save'])
  assert.equal(retryButtons()[0].props.disabled, true)
  retryButtons()[0].props.onClick({ stopPropagation() {} })
  await settle()
  assert.equal(calls.filter(([, body]) => body.retry).length, 1, '重试进行中再次点击不会重复提交')
  const cleanJob1 = { ...base, id: 'job1' }
  gates[0].resolve(jsonResponse({ ok: true, value: { tasks: [cleanJob1, structuredClone(rows[1]), structuredClone(rows[2])], unpersisted: 2, retried: { persisted: true, task: { id: 'job1' } } } }))
  await settle()
  app.flush()
  let rendered = text(app.root)
  assert.ok(rendered.includes('The task record was saved to disk.'))
  assert.equal(unsaved().length, 2, '重试成功只清理对应任务的未保存提示')
  assert.deepEqual(retryButtons().map(n => text(n).trim()), ['Retry save', 'Retry save'])
  assert.equal(retryButtons()[0].props.disabled, false, 'job2 失败后仍可再次重试')
  assert.equal(retryButtons()[1].props.disabled, true, 'job3 的 canRetryPersist=false 仍禁用')
  // 第二次重试失败：保留未保存记录与重试入口，显示失败原因。
  retryButtons()[0].props.onClick({ stopPropagation() {} })
  await settle()
  app.flush()
  assert.deepEqual(calls.at(-1), ['vm-control/tasks', { taskId: 'job2', retry: true }])
  gates[1].resolve(jsonResponse({ ok: false, error: { code: 'internal', message: 'Storage unavailable' } }))
  await settle()
  app.flush()
  rendered = text(app.root)
  assert.ok(rendered.includes('Storage unavailable'))
  assert.equal(unsaved().length, 2)
  assert.deepEqual(retryButtons().map(n => text(n).trim()), ['Retry save', 'Retry save'])
  assert.equal(retryButtons()[0].props.disabled, false)
  assert.equal(calls.length, 3)
  assert.ok(calls.every(([url]) => url === 'vm-control/tasks'), '只访问任务记录接口，不重新提交操作')
  assert.ok(calls.slice(1).every(([, body]) => Object.keys(body).sort().join(',') === 'retry,taskId'))
  app.unmount()
  assert.equal(timers.pendingCount(), 0)
})

await test('v1.8.0：备份文件缺失时明确标记且不提供预览入口，旧无效备份仍可比较差异', async () => {
  const at = Date.UTC(2026, 0, 2, 3, 4, 5)
  const backup = scheduleJob({ items: [
    { id: 'bak-good', at, bytes: 100, missing: false, invalidated: false },
    { id: 'bak-gone', at: at + 1000, bytes: 100, missing: true, invalidated: true },
    { id: 'bak-old', at: at + 2000, bytes: 100, missing: false, invalidated: true },
  ] })
  const timers = createTimers()
  const app = createClient(async () => { throw new Error('display-only render must not fetch') }, timers)
  const chosen = []
  app.mount(app.h(app.internals.OperationResult, {
    action: 'schedules', value: schedulePayload({ backup }), choose: (key, values) => chosen.push({ key, values }),
  }))
  const rendered = text(app.root)
  assert.ok(rendered.includes('bak-gone · Backup file missing'), rendered.slice(0, 600))
  assert.ok(!rendered.includes('bak-gone · Backup file missing · Invalidated'), '缺失优先于失效，不叠加旧标记')
  assert.ok(rendered.includes('bak-old · Invalidated'))
  assert.ok(!rendered.includes('bak-old · Backup file missing'))
  const previews = hosts(app.root, 'button').filter(n => text(n).trim() === 'Compare')
  assert.equal(previews.length, 2, '缺失备份不渲染 Compare，可用与已失效的现有备份各有入口')
  for (const node of previews) node.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(chosen)), [
    { key: 'backup', values: { backupId: 'bak-good' } },
    { key: 'backup', values: { backupId: 'bak-old' } },
  ])
  app.unmount()
})

await test('工具和命令卡片跟踪回执，拒绝和取消优先于文本，查不到结果不显示完成', async () => {
  const timers = createTimers(), calls = []
  const task = { id: 'sample-task', status: 'running', startedAt: 17 }
  const receipt = JSON.stringify({ accepted: true, task })
  const app = createClient(async (url, opts) => {
    calls.push([url, JSON.parse(opts.body)])
    return jsonResponse({ ok: true, value: { tasks: [{ ...task }] } })
  }, timers)
  const node = (code, body = receipt) => app.h(app.internals.VmToolRow, { block: {
    kind: 'tool-result', call: { name: 'vm_config', argsRaw: '{"action":"clone","background":true}' },
    isError: !!code, error: { code }, content: [{ type: 'text', text: body }],
  } })
  const state = () => hosts(app.root, 'div')[0].props['data-vm-state']
  app.mount(node('AUTO_REVIEW_DENIED'))
  assert.equal(state(), 'failed')
  assert.match(text(app.root), /Approval not granted/)
  app.update(node('APPROVAL_REJECTED'))
  assert.equal(state(), 'failed')
  app.update(node('ABORTED', ''))
  assert.equal(state(), 'unknown')
  assert.match(text(app.root), /Call cancelled/)
  assert.deepEqual(calls, [])
  app.update(node())
  await settle()
  app.flush()
  assert.equal(state(), 'running')
  assert.deepEqual(calls, [['vm-control/tasks', { taskId: task.id }]])
  task.status = 'failed'
  await timers.advance(1500)
  app.flush()
  assert.equal(state(), 'failed')
  assert.equal(timers.pendingCount(), 0)
  assert.doesNotMatch(text(app.root), /"status": "running"/)
  task.status = 'succeeded'
  task.startedAt++
  const command = () => app.h(app.internals.VmCommandRow, { node: { name: 'vm', outcome: { kind: 'success', text: receipt } } })
  app.update(command())
  assert.equal(state(), 'running')
  await settle()
  app.flush()
  assert.equal(state(), 'unknown')
  assert.match(text(app.root), /Outcome unavailable/)
  app.unmount()
  task.startedAt--
  app.mount(command())
  await settle()
  app.flush()
  assert.equal(state(), 'succeeded')
  app.unmount()
  assert.equal(timers.pendingCount(), 0)
})

await test('取消请求保持运行中，末阶段进度不到 100%，收到未知终态后提示核实', async () => {
  const timers = createTimers(), calls = []
  const task = { id: 'task', channel: 'tool', phase: 'clone', action: 'clone', canCancel: true,
    startedAt: 1, updatedAt: 2, status: 'running', progress: { completed: 1, total: 1 } }
  const app = createClient(async (url, options) => {
    calls.push([url, JSON.parse(options.body)])
    if (url.endsWith('/cancelTask')) {
      task.cancelRequested = true
      return jsonResponse({ ok: true, value: { cancelRequested: true } })
    }
    return jsonResponse({ ok: true, value: { tasks: [structuredClone(task)] } })
  }, timers)
  app.mount(app.h(app.internals.TaskCenter, { state: { vms: [], actions: overview }, load() {} }))
  await settle()
  app.flush()
  assert.equal(hosts(app.root, 'progress')[0].props.value, 99)
  await button(app.root, 'Request cancellation').props.onClick()
  app.flush()
  await settle()
  app.flush()
  assert.deepEqual(calls[1], ['vm-control/cancelTask', { taskId: 'task', confirm: true }])
  assert.match(text(app.root), /Cancellation requested/)
  assert.equal(hosts(app.root, 'article')[0].props['data-state'], 'running')
  Object.assign(task, { status: 'unknown', reason: 'aborted', finishedAt: 3 })
  await timers.advance(1200)
  app.flush()
  assert.equal(hosts(app.root, 'article')[0].props['data-state'], 'unknown')
  assert.match(text(app.root), /Changes may have taken effect/)
  assert.equal(hosts(app.root, 'progress').length, 0)
  app.unmount()
  assert.equal(timers.pendingCount(), 0)
})

if (failures.length) {
  console.error(`\n${passed} passed, ${failures.length} failed: ${failures.join('; ')}`)
  process.exitCode = 1
} else {
  console.log(`\n${passed} passed, 0 failed`)
}
