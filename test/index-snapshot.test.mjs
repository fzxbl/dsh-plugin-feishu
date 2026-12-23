import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Config } from '../lib/schema.js'

// readAll 快照漏读字段是沉默失败（agentPreset 栽过）：新增字段必须进快照。
test('readAll 快照包含会话相关配置', () => {
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const start = source.indexOf('const readAll = ()')
  const end = source.indexOf('\n  })\n', start)
  const body = source.slice(start, end)
  // 只守本任务新增的字段：replyBodyMode / showReasoning 是上游既有的漏读，不在本任务范围
  for (const key of ['store', 'postgresUrl', 'groupSessionScope', 'separateThreadSessions']) {
    assert.match(body, new RegExp('\\b' + key + ': readField\\(raw\\.' + key + '\\b'), key + ' 漏在 readAll 快照之外')
  }
  assert.ok(Object.keys(Config.dict).includes('store') && Object.keys(Config.dict).includes('postgresUrl'))
})

import { checkStoreConfig, setFatalHandler, startInstance } from '../lib/index.js'

const quiet = () => ({ error() {}, warn() {}, info() {}, debug() {} })
function harness(store, startImpl) {
  const fatals = []
  setFatalHandler((error) => fatals.push(error))
  const statuses = new Map()
  const spec = { key: 'k1', appId: 'cli_1' }
  const instance = { start: startImpl }
  const run = () => startInstance(instance, { store, spec, label: 'bot', scoped: quiet(), statuses })
  return { fatals, statuses, run }
}

test('postgres：load 被拒 -> onFatal 被调用，状态置 error', async () => {
  const h = harness('postgres', () => Promise.reject(new Error('pg down')))
  await h.run()
  assert.equal(h.fatals.length, 1)
  assert.match(String(h.fatals[0]), /pg down/)
  assert.equal(h.statuses.get('k1').state, 'error')
})

test('file：启动失败只记日志，不触发 onFatal', async () => {
  const h = harness('file', () => Promise.reject(new Error('boom')))
  await h.run()
  assert.equal(h.fatals.length, 0)
  assert.equal(h.statuses.size, 0)
})

test('postgres：成功启动不触发 onFatal', async () => {
  const h = harness('postgres', () => Promise.resolve())
  await h.run()
  assert.equal(h.fatals.length, 0)
})

test('checkStoreConfig：postgres + 空 postgresUrl 在构造 bridge 前被拒', () => {
  assert.ok(checkStoreConfig({ store: 'postgres', postgresUrl: '' }))
  assert.ok(checkStoreConfig({ store: 'postgres', postgresUrl: '   ' }))
  assert.equal(checkStoreConfig({ store: 'postgres', postgresUrl: 'postgres://x' }), undefined)
  assert.equal(checkStoreConfig({ store: 'file', postgresUrl: '' }), undefined)
})

import { defaultFatalHandler, internals } from '../lib/index.js'

// 默认致命处理：优先 dsh 的 appExit（有序 dispose 其它插件，如会话事件 flush），缺失才直接退出
test('默认致命处理优先调用 ctx 的 appExit(1)，不直接 process.exit', () => {
  const calls = []
  const exits = []
  const original = internals.exit
  internals.exit = (code) => exits.push(code)
  try {
    defaultFatalHandler(new Error('pg down'), { get: (name) => (name === 'appExit' ? (code) => calls.push(code) : undefined) })
  } finally {
    internals.exit = original
  }
  assert.deepEqual(calls, [1])
  assert.deepEqual(exits, [])
})

test('没有 appExit 服务时回退到 process.exit(1)', () => {
  const exits = []
  const original = internals.exit
  internals.exit = (code) => exits.push(code)
  try {
    defaultFatalHandler(new Error('pg down'), { get: () => undefined })
    defaultFatalHandler(new Error('pg down'), undefined)
  } finally {
    internals.exit = original
  }
  assert.deepEqual(exits, [1, 1])
})

test('startInstance 把 ctx 交给致命处理', async () => {
  const seen = []
  setFatalHandler((error, ctx) => seen.push(ctx))
  const ctx = { get: () => undefined }
  const instance = { start: () => Promise.reject(new Error('pg down')) }
  await startInstance(instance, { store: 'postgres', spec: { key: 'k1', appId: 'cli_test0001' }, label: 'bot', scoped: quiet(), statuses: new Map(), ctx })
  assert.equal(seen[0], ctx)
})

test('readAll 快照包含 cardNs / callbackListen / conversationUrl', () => {
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const start = source.indexOf('const readAll = ()')
  const end = source.indexOf('\n  })\n', start)
  const body = source.slice(start, end)
  for (const key of ['cardNs', 'callbackListen', 'conversationUrl']) {
    assert.match(body, new RegExp('\\b' + key + ': readField\\(raw\\.' + key + '\\b'), key + ' 漏在 readAll 快照之外')
  }
})

test('index 把 callbackListen 交给回调入口管理器，并在卸载时关闭', () => {
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.match(source, /createCallbackServerManager\(/)
  assert.match(source, /callbackServers\.sync\(values\.callbackListen\)/)
  assert.match(source, /callbackServers\.close\(\)/)
})
