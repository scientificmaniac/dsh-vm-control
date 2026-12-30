/**
 * v1.8.0 库存修复回归：未验证状态、暂停标记过期、改名重名校验。
 * 全部使用临时目录与假 vmrun，不启动任何虚拟机。
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Inventory } from '../lib/inventory.js'
import { Store, vmxKey } from '../lib/store.js'
import { readVmx } from '../lib/vmx.js'

const tempDir = (prefix) => mkdtemp(path.join(tmpdir(), `${prefix}-`))

function vmxText(name) {
  return [
    '.encoding = "UTF-8"',
    'config.version = "8"',
    'virtualHW.version = "22"',
    `displayName = "${name}"`,
    'guestOS = "debian12-64"',
    'numvcpus = "2"',
    'memsize = "2048"',
  ].join('\r\n')
}

async function makeVm(root, folder, name) {
  const folderPath = path.join(root, folder)
  await mkdir(folderPath, { recursive: true })
  const vmx = path.join(folderPath, `${folder}.vmx`)
  await writeFile(vmx, vmxText(name), 'utf8')
  return vmx
}

/** 记录状态的假 vmrun：list 可失败、运行集合可改、Tools 状态可调。 */
function fakeVmrun() {
  const state = {
    listOk: true,
    running: new Set(),
    listCalls: 0,
    toolsCalls: 0,
    toolsOk: true,
    tools: 'notRunning',
    toolsThrow: false,
    actions: [],
  }
  return {
    state,
    async probe() {
      return { found: true, executable: 'C:\\fake\\vmrun.exe', source: 'test', version: '1.17.0', build: '1', hostType: 'ws', commands: [], capabilitiesKnown: true }
    },
    async list() {
      state.listCalls += 1
      if (!state.listOk) {
        return { ok: false, vms: [], raw: '', error: { ok: false, command: 'list', category: 'vmrun', message: 'list failed' } }
      }
      return { ok: true, vms: [...state.running], raw: '', error: undefined }
    },
    invalidateList() {},
    async power(action, vmx) {
      state.actions.push({ action, vmx })
      if (action === 'start' || action === 'unpause') state.running.add(vmxKey(vmx))
      if (action === 'stop' || action === 'suspend' || action === 'reset') state.running.delete(vmxKey(vmx))
      return { ok: true, code: 0, stdout: '', stderr: '', command: action, category: undefined }
    },
    async toolsState() {
      state.toolsCalls += 1
      if (state.toolsThrow) throw new Error('checkToolsState exploded')
      return { ok: state.toolsOk, state: state.tools, error: state.toolsOk ? undefined : { ok: false, command: 'checkToolsState' } }
    },
    async snapshots() { return { ok: true, snapshots: [], error: undefined } },
    describeFailure(result) { return `vmrun ${result?.command ?? '?'} failed` },
  }
}

async function makeEnv(t, { running = [] } = {}) {
  const root = await tempDir('v180-root')
  const dataDir = await tempDir('v180-data')
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  })
  const store = new Store({ dir: dataDir, roots: [root] })
  const vmrun = fakeVmrun()
  for (const vmx of running) vmrun.state.running.add(vmxKey(vmx))
  const inventory = new Inventory({ store, vmrun, trashDir: path.join(dataDir, 'trash'), metrics: false })
  return { root, dataDir, store, vmrun, inventory }
}

const byName = (result) => new Map(result.entries.map((entry) => [entry.name, entry]))

// —— #1 未验证状态 ——

test('#1 vmrun list 成功时各状态与验证信息保持不变', async (t) => {
  const { root, inventory, vmrun } = await makeEnv(t)
  const one = await makeVm(root, 'one', 'One')
  const two = await makeVm(root, 'two', 'Two')
  const three = await makeVm(root, 'three', 'Three')
  await mkdir(one + '.lck')
  await writeFile(path.join(root, 'two', 'two.vmss'), 'suspend-image', 'utf8')
  vmrun.state.running.add(vmxKey(three))

  const result = await inventory.list({ refresh: true, includeMetrics: false })
  const entries = byName(result)
  assert.equal(result.runningOk, true)
  assert.equal(result.runningError, undefined)
  assert.equal(entries.get('One').state, 'stopped', '残留 .lck 不能把关机虚拟机报成运行')
  assert.equal(entries.get('Two').state, 'suspended')
  assert.equal(entries.get('Three').state, 'running')
  for (const name of ['One', 'Two', 'Three']) {
    const entry = entries.get(name)
    assert.equal(entry.stateVerified, true, name)
    assert.equal(entry.stateSource, 'vmrun', name)
    assert.equal(entry.observed, entry.state, name)
    assert.equal(entry.stateError, undefined, name)
  }
})

test('#1 查询失败时对外状态为 unknown 并保留推断依据，明细与电源路径一致', async (t) => {
  const { root, inventory, store, vmrun } = await makeEnv(t)
  const one = await makeVm(root, 'one', 'One')
  const two = await makeVm(root, 'two', 'Two')
  await makeVm(root, 'three', 'Three')
  await mkdir(one + '.lck')
  await writeFile(path.join(root, 'two', 'two.vmss'), 'suspend-image', 'utf8')
  const gone = await makeVm(root, 'gone', 'Gone')
  await inventory.register({ vmxPath: gone })
  await rm(gone)

  vmrun.state.listOk = false
  inventory.invalidate()
  const result = await inventory.list({ refresh: true, includeMetrics: false })
  assert.equal(result.runningOk, false)
  assert.equal(result.runningError?.ok, false)
  assert.equal(result.runningError?.message, 'list failed')
  const entries = byName(result)
  for (const name of ['One', 'Two', 'Three']) {
    const entry = entries.get(name)
    assert.equal(entry.state, 'unknown', `${name} 不能输出确定的运行/停止状态`)
    assert.equal(entry.stateVerified, false, name)
    assert.equal(entry.stateSource, 'unverified', name)
    assert.equal(entry.stateError?.message, 'list failed', name)
  }
  // observed 只作为推断字段保留旧文件启发式，供调用方解释，不参与对外 state。
  assert.equal(entries.get('One').observed, 'running')
  assert.equal(entries.get('Two').observed, 'suspended')
  assert.equal(entries.get('Three').observed, 'stopped')
  // 文件确定不存在：missing 不依赖 vmrun list，仍是确定状态。
  const missing = entries.get('Gone')
  assert.equal(missing.state, 'missing')
  assert.equal(missing.missing, true)
  assert.equal(missing.stateVerified, true)
  assert.equal(missing.stateSource, 'filesystem')
  assert.equal(missing.observed, 'missing')
  assert.equal(missing.stateError, undefined)

  const detail = await inventory.detail(one)
  assert.equal(detail.state, 'unknown')
  assert.equal(detail.stateVerified, false)
  assert.equal(detail.stateSource, 'unverified')
  assert.equal(detail.observed, 'running')
  assert.equal(detail.stateError?.message, 'list failed')

  const status = await inventory.power(one, 'status')
  assert.equal(status.action, 'status')
  assert.equal(status.status, 'unknown')
  assert.equal(status.ok, false)
  assert.equal(status.confirmed, false)
  assert.equal(status.from, 'unknown')
  assert.equal(status.to, 'unknown')
  assert.equal(status.entry.state, 'unknown')
  assert.equal(status.entry.stateVerified, false)

  const blocked = await inventory.power(one, 'start')
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.reason, 'state')
  assert.equal(blocked.commandOk, false)
  assert.equal(blocked.entry.state, 'unknown')
  assert.equal(blocked.entry.stateVerified, false)
  assert.equal(vmrun.state.actions.length, 0, '未验证状态不得放行电源动作')

  // 查询恢复后回到确定状态。
  vmrun.state.listOk = true
  inventory.invalidate()
  const recovered = await inventory.detail(one)
  assert.equal(recovered.state, 'stopped')
  assert.equal(recovered.stateVerified, true)
  assert.equal(recovered.stateSource, 'vmrun')
  assert.equal(recovered.observed, 'stopped')
  assert.equal(recovered.stateError, undefined)

  // 未验证期间不清理插件的暂停记忆。
  await store.put({ vmx: one, name: 'One' })
  const oldPausedAt = new Date(Date.now() - 60000).toISOString()
  await store.patch(one, { pausedAt: oldPausedAt })
  vmrun.state.listOk = false
  inventory.invalidate()
  const unverified = await inventory.detail(one)
  assert.equal(unverified.state, 'unknown')
  assert.equal(unverified.observed, 'paused')
  assert.equal(unverified.pausedAt, oldPausedAt)
  assert.equal((await store.get(one))?.pausedAt, oldPausedAt)
  assert.equal(vmrun.state.toolsCalls, 0, '查询失败时不做 Tools 复核')
})

test('#1 power 成功执行后 entry 携带一致的状态验证信息', async (t) => {
  const { inventory, root, store } = await makeEnv(t)
  const one = await makeVm(root, 'one', 'One')

  const started = await inventory.power(one, 'start')
  assert.equal(started.ok, true)
  assert.equal(started.from, 'stopped')
  assert.equal(started.to, 'running')
  assert.equal(started.entry.state, 'running')
  assert.equal(started.entry.stateVerified, true)
  assert.equal(started.entry.stateSource, 'vmrun')
  assert.equal(started.entry.observed, 'running')

  const paused = await inventory.power(one, 'pause')
  assert.equal(paused.status, 'executed')
  assert.equal(paused.entry.state, 'paused')
  assert.equal(paused.entry.stateVerified, true)
  assert.equal(paused.entry.stateSource, 'vmrun+record')
  assert.equal(paused.entry.observed, 'paused')
  assert.ok(paused.entry.pausedAt.length > 0)
  assert.equal((await store.get(one))?.pausedAt, paused.entry.pausedAt)

  const resumed = await inventory.power(one, 'unpause')
  assert.equal(resumed.status, 'executed')
  assert.equal(resumed.entry.state, 'running')
  assert.equal(resumed.entry.stateVerified, true)
  assert.equal(resumed.entry.stateSource, 'vmrun')
  assert.equal(resumed.entry.observed, 'running')
  assert.equal(resumed.entry.pausedAt, '')
  assert.equal((await store.get(one))?.pausedAt ?? '', '')
})

// —— #4 暂停状态过期 ——

test('#4 插件暂停后显示 paused，过期标记在外部恢复后由 Tools 证据纠正并清除', async (t) => {
  const { inventory, root, store, vmrun } = await makeEnv(t)
  const one = await makeVm(root, 'one', 'One')
  vmrun.state.running.add(vmxKey(one))
  vmrun.state.tools = 'running'
  await store.put({ vmx: one, name: 'One' })
  await store.setPaused(one, true)
  const freshPausedAt = (await store.get(one)).pausedAt

  // 刚写入的暂停标记处于信任窗口：即使 Tools 固定回答 running 也保持 paused。
  const fresh = await inventory.list({ refresh: true, includeMetrics: false })
  assert.equal(fresh.entries[0].state, 'paused')
  assert.equal(fresh.entries[0].stateVerified, true)
  assert.equal(fresh.entries[0].stateSource, 'vmrun+record')
  assert.equal(fresh.entries[0].observed, 'paused')
  assert.equal(fresh.entries[0].pausedAt, freshPausedAt)
  assert.equal((await store.get(one)).pausedAt, freshPausedAt)
  assert.equal(vmrun.state.toolsCalls, 0)

  // 标记变旧后，Tools 明确回答 running：说明外部已恢复/重启，插件记忆过期。
  const stalePausedAt = new Date(Date.now() - 60000).toISOString()
  await store.patch(one, { pausedAt: stalePausedAt })
  inventory.invalidate()
  const recovered = await inventory.list({ refresh: true, includeMetrics: false })
  assert.equal(recovered.entries[0].state, 'running')
  assert.equal(recovered.entries[0].stateVerified, true)
  assert.equal(recovered.entries[0].stateSource, 'vmrun+tools')
  assert.equal(recovered.entries[0].observed, 'running')
  assert.equal(recovered.entries[0].pausedAt, '')
  assert.equal((await store.get(one)).pausedAt, '')
  assert.ok(vmrun.state.toolsCalls >= 1)
})

test('#4 无法验证 Tools 状态时保留插件暂停记忆；列表缺席时清除过期标记', async (t) => {
  const { inventory, root, store, vmrun } = await makeEnv(t)
  const one = await makeVm(root, 'one', 'One')
  vmrun.state.running.add(vmxKey(one))
  await store.put({ vmx: one, name: 'One' })
  const stalePausedAt = new Date(Date.now() - 60000).toISOString()
  const cases = [
    { toolsOk: true, tools: 'notRunning' },
    { toolsOk: true, tools: 'installed' },
    { toolsOk: true, tools: 'unknown' },
    { toolsOk: true, tools: 'error' },
    { toolsOk: true, tools: '' },
    { toolsOk: false, tools: 'running' },
    { toolsOk: true, tools: 'running', toolsThrow: true },
  ]
  for (const item of cases) {
    await store.patch(one, { pausedAt: stalePausedAt })
    Object.assign(vmrun.state, { toolsOk: true, tools: 'notRunning', toolsThrow: false }, item)
    inventory.invalidate()
    const result = await inventory.list({ refresh: true, includeMetrics: false })
    const entry = result.entries[0]
    assert.equal(entry.state, 'paused', JSON.stringify(item))
    assert.equal(entry.stateVerified, true, JSON.stringify(item))
    assert.equal(entry.stateSource, 'vmrun+record', JSON.stringify(item))
    assert.equal(entry.observed, 'paused', JSON.stringify(item))
    assert.equal(entry.pausedAt, stalePausedAt, JSON.stringify(item))
    assert.equal((await store.get(one)).pausedAt, stalePausedAt, JSON.stringify(item))
  }

  // VM 不在 vmrun list：确定不是运行/暂停，过期 pausedAt 直接清理（即便 Tools 状态不可用）。
  vmrun.state.running.delete(vmxKey(one))
  const beforeTools = vmrun.state.toolsCalls
  inventory.invalidate()
  const stopped = await inventory.list({ refresh: true, includeMetrics: false })
  assert.equal(stopped.entries[0].state, 'stopped')
  assert.equal(stopped.entries[0].stateVerified, true)
  assert.equal(stopped.entries[0].stateSource, 'vmrun')
  assert.equal(stopped.entries[0].pausedAt, '')
  assert.equal((await store.get(one)).pausedAt, '')
  assert.equal(vmrun.state.toolsCalls, beforeTools, '列表已给出确定状态时无需 Tools 复核')
})

test('#4 缺少 toolsState 方法时视为无法复核，保留 paused', async (t) => {
  const { root, dataDir, store, vmrun, inventory } = await makeEnv(t)
  const one = await makeVm(root, 'one', 'One')
  vmrun.state.running.add(vmxKey(one))
  await store.put({ vmx: one, name: 'One' })
  const stalePausedAt = new Date(Date.now() - 60000).toISOString()
  await store.patch(one, { pausedAt: stalePausedAt })
  const plain = new Inventory({ store, vmrun: { ...vmrun, toolsState: undefined }, trashDir: path.join(dataDir, 'trash'), metrics: false })
  const result = await plain.list({ refresh: true, includeMetrics: false })
  assert.equal(result.entries[0].state, 'paused')
  assert.equal(result.entries[0].stateSource, 'vmrun+record')
  assert.equal((await store.get(one)).pausedAt, stalePausedAt)
  assert.ok(inventory !== undefined)
})

// —— #6 configure 改名重名校验 ——

test('#6 configure 改名与已有 VM 重名被拒，且文件与记录均未改动', async (t) => {
  const { inventory, root, store } = await makeEnv(t)
  const one = await makeVm(root, 'one', 'One')
  await makeVm(root, 'two', 'Two')
  const folder = path.dirname(one)
  const beforeBytes = await readFile(one)
  const beforeFiles = await readdir(folder)
  const beforeRecords = await store.listVms()

  for (const name of ['Two', 'tWo', '  two  ']) {
    await assert.rejects(
      () => inventory.configure(one, { displayName: name }),
      (error) => {
        assert.equal(error.category, 'name')
        assert.match(error.message, /Two|two|已被|already|占用|used/)
        return true
      },
    )
  }
  // 与硬件修改一起提交时同样在写盘前被拒。
  await assert.rejects(() => inventory.configure(one, { cpus: 4, displayName: 'Two' }), (error) => error.category === 'name')
  assert.deepEqual(await readFile(one), beforeBytes, 'VMX 不得被改写')
  assert.deepEqual(await readdir(folder), beforeFiles, '不得生成备份等文件')
  assert.deepEqual(await store.listVms(), beforeRecords, '不得写入名字记录')
  assert.equal((await inventory.detail(one)).name, 'One')
})

test('#6 configure 允许自身原名、大小写差异改名，成功改名后 VMX 与记录一致', async (t) => {
  const { inventory, root, store } = await makeEnv(t)
  const one = await makeVm(root, 'one', 'One')
  await makeVm(root, 'two', 'Two')

  // 未登记（扫描到）的虚拟机改回自身原名：允许。
  const same = await inventory.configure(one, { displayName: 'One' })
  assert.equal(same.ok, true)
  assert.equal(same.entry.name, 'One')
  assert.equal((await readVmx(one)).info.displayName, 'One')

  // 仅大小写差异的自身改名：允许，不算与他机重名。
  const cased = await inventory.configure(one, { displayName: 'oNE' })
  assert.equal(cased.ok, true)
  assert.equal(cased.entry.name, 'oNE')
  assert.equal((await readVmx(one)).info.displayName, 'oNE')
  assert.equal((await store.get(one)).name, 'oNE')

  // 已登记虚拟机也可再改回自身原文（大小写不同）。
  const back = await inventory.configure(one, { displayName: 'One' })
  assert.equal(back.ok, true)
  assert.equal(back.entry.name, 'One')
  assert.equal((await readVmx(one)).info.displayName, 'One')
  assert.equal((await store.get(one)).name, 'One')

  // 改成不冲突的新名字：成功同时更新 VMX 与记录。
  const renamed = await inventory.configure(one, { displayName: 'Lab Box' })
  assert.equal(renamed.ok, true)
  assert.equal(renamed.entry.name, 'Lab Box')
  assert.equal((await readVmx(one)).info.displayName, 'Lab Box')
  assert.equal((await store.get(one)).name, 'Lab Box')
})

test('#6 register 重名拒绝与自身原名允许的行为不变', async (t) => {
  const { inventory, root, store } = await makeEnv(t)
  const one = await makeVm(root, 'one', 'One')
  const two = await makeVm(root, 'two', 'Two')
  const beforeBytes = await readFile(two)

  await assert.rejects(() => inventory.register({ vmxPath: two, name: 'one' }), (error) => error.category === 'name' && /One|one|已被|already|占用|used/.test(error.message))
  assert.deepEqual(await readFile(two), beforeBytes)
  assert.equal((await store.listVms()).length, 0)

  const own = await inventory.register({ vmxPath: one, name: 'One' })
  assert.equal(own.name, 'One')
  const again = await inventory.register({ vmxPath: one, name: 'one' })
  assert.equal(again.name, 'one')
  assert.equal((await store.listVms()).length, 1)
})
