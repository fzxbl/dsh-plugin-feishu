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
  for (const key of ['store', 'postgresUrl']) {
    assert.match(body, new RegExp('\\b' + key + ': readField\\(raw\\.' + key + '\\b'), key + ' 漏在 readAll 快照之外')
  }
  assert.ok(Object.keys(Config.dict).includes('store') && Object.keys(Config.dict).includes('postgresUrl'))
})
