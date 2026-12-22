import test from 'node:test'
import assert from 'node:assert/strict'
import settings from '../lib/manager-settings.json' with { type: 'json' }
import { Config } from '../lib/schema.js'

// 这一组用例守的是「插件页有没有配置表单」：DSH 只为 volatile 字段生成表单，
// 少标一个字段，用户在界面上就少一个可填项（甚至整个表单都不出现）。
test('每个配置字段都标了 volatile，插件页才会渲染表单', () => {
  const dict = Config.dict || {}
  const keys = Object.keys(dict)
  assert.ok(keys.length >= 10, '配置字段数量异常：' + keys.length)
  for (const key of keys) {
    assert.equal(dict[key].meta?.volatile, true, key + ' 缺少 volatile，插件页里不会出现')
  }
})

test('appSecret 标了 secret 角色，保存后不会被读回', () => {
  assert.equal(Config.dict.appSecret.meta?.role, 'secret')
})

test('schema 里的默认值与运行期默认值一致', () => {
  const dict = Config.dict
  assert.equal(dict.streamIntervalMs.meta?.default, 700)
  assert.equal(dict.maxReplyChars.meta?.default, 8000)
  assert.equal(dict.requireMentionInGroup.meta?.default, true)
  assert.equal(dict.allowGroupHistoryTool.meta?.default, false)
  assert.equal(dict.domain.meta?.default, 'https://open.feishu.cn')
  // 留空 = 跟随 dsh 默认权限，不能把所有人默认放开沙箱
  assert.equal(dict.permissionPreset.meta?.default, '')
  assert.deepEqual(dict.allowedOpenIds.meta?.default, [])
  // 新增字段的默认值必须与 resolveConfig 一致，否则「插件页显示的值」和「实际生效的值」会打架
  assert.equal(dict.resolveSenderName.meta?.default, true)
  assert.equal(dict.askTimeoutMs.meta?.default, 600000)
  assert.equal(dict.approvalCode.meta?.default, '')
  assert.equal(dict.approvalWidgetId.meta?.default, '')
})

test('store 默认 file，非法值被拒；postgresUrl 默认空', () => {
  assert.equal(Config.dict.store.meta?.default, 'file')
  assert.equal(Config.dict.postgresUrl.meta?.default, '')
  assert.equal(Config({ store: 'postgres' }).store.get(), 'postgres')
  assert.throws(() => Config({ store: 'redis' }))
})

test('groupSessionScope 是 chat/user 联合，默认 chat，volatile', () => {
  const field = Config.dict.groupSessionScope
  assert.equal(field.meta?.volatile, true)
  assert.equal(field.meta?.default, 'chat')
})

test('separateThreadSessions 默认 true，显式 false 可合并话题', () => {
  const field = Config.dict.separateThreadSessions
  assert.equal(field.meta?.volatile, true)
  assert.equal(field.meta?.default, true)
  assert.equal(Config({ separateThreadSessions: false }).separateThreadSessions.get(), false)
})

test('cardNs / callbackListen 默认空且标了 volatile', () => {
  const dict = Config.dict
  for (const key of ['cardNs', 'callbackListen']) {
    assert.ok(dict[key], key + ' 不在 schema 里')
    assert.equal(dict[key].meta?.default, '')
    assert.equal(dict[key].meta?.volatile, true)
  }
})

test('控制面字段与插件配置类型和范围一致，联动字段在同一组', () => {
  const seen = new Set()
  for (const { fields } of settings) {
    for (const field of fields) {
      const schema = Config.dict[field.key]
      assert.ok(schema && field.help && field.label, field.key)
      assert.ok(!seen.has(field.key), field.key)
      seen.add(field.key)
      if (field.kind === 'switch') assert.equal(schema.type, 'boolean')
      if (field.kind === 'integer') {
        assert.equal(schema.type, 'number')
        assert.equal(field.min, schema.meta.min)
        assert.equal(field.max, schema.meta.max)
      }
      if (field.kind === 'select') {
        for (const { value } of field.options) assert.equal(schema(value).get(), value)
      }
      if (field.orEnabled) assert.ok(fields.some(f => f.key === field.orEnabled && f.kind === 'switch'))
      if (field.requiresPositive) {
        assert.ok(fields.some(f => f.key === field.requiresPositive && f.kind === 'integer'))
      }
    }
  }
})
