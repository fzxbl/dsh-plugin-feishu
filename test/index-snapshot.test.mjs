import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Config } from '../lib/schema.js'

// readAll 快照漏读字段是沉默失败（agentPreset 栽过）：新增字段必须进快照。
test('readAll 快照包含 store / postgresUrl', () => {
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const start = source.indexOf('const readAll = ()')
  const end = source.indexOf('\n  })\n', start)
  const body = source.slice(start, end)
  // 只守本任务新增的字段：replyBodyMode / showReasoning 是上游既有的漏读，不在本任务范围
  for (const key of ['store', 'postgresUrl', 'groupSessionScope']) {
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
