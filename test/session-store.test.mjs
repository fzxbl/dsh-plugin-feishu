import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore, normalizeOwner } from '../lib/session-store.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

async function makePath() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-store-'))
  return join(dir, 'nested', 'state.json')
}

test('写入后能被新实例读回', async () => {
  const path = await makePath()
  const first = new SessionStore(path, silentLog)
  await first.load()
  await first.set('oc_1', { sessionId: 'session-1', cwd: '/tmp' })
  const checkpoint = { at: 1234, id: 'om_1', ids: ['om_0', 'om_1'] }
  await first.saveGroupHistory('oc_1', 'session-1', checkpoint)

  const second = new SessionStore(path, silentLog)
  await second.load()
  const value = second.get('oc_1')
  assert.equal(value.sessionId, 'session-1')
  assert.equal(value.cwd, '/tmp')
  assert.deepEqual(value.groupHistory, checkpoint)
  await second.set('oc_1', { sessionId: 'session-2' })
  await second.saveGroupHistory('oc_1', 'session-1', checkpoint)
  assert.equal(second.get('oc_1').groupHistory, undefined)
  assert.ok(value.updatedAt > 0)

  const raw = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(raw.version, 1)
})

test('文件不存在时按空映射启动', async () => {
  const path = await makePath()
  const store = new SessionStore(path, silentLog)
  await store.load()
  assert.equal(store.get('nope'), undefined)
})

test('损坏文件被改名备份，按空映射启动', async () => {
  const path = await makePath()
  const store = new SessionStore(path, silentLog)
  await store.set('oc_1', { sessionId: 'session-1' })
  await writeFile(path, 'not-json', 'utf8')

  const broken = new SessionStore(path, silentLog)
  await broken.load()
  assert.equal(broken.get('oc_1'), undefined)

  const { readdir } = await import('node:fs/promises')
  const files = await readdir(join(path, '..'))
  assert.ok(files.some((name) => name.includes('.corrupt-')))
})

test('delete 会同步落盘', async () => {
  const path = await makePath()
  const store = new SessionStore(path, silentLog)
  await store.set('oc_1', { sessionId: 'session-1' })
  await store.delete('oc_1')

  const reloaded = new SessionStore(path, silentLog)
  await reloaded.load()
  assert.equal(reloaded.get('oc_1'), undefined)
})

test('createSessionStore：store=postgres 且 appId 为空时拒绝（否则多机器人共用一个桶）', async () => {
  const { createSessionStore } = await import('../lib/session-store.js')
  assert.throws(() => createSessionStore({ store: 'postgres', postgresUrl: 'postgres://x', appId: '' }, console), /appId/)
})

const OWNER_A = { userId: 'u_a', openId: 'ou_a', unionId: 'on_a', name: '张三' }
const NO_OWNER = { userId: '', openId: '', unionId: '', name: '' }

test('主人随条目写入并被新实例读回', async () => {
  const path = await makePath()
  const first = new SessionStore(path, silentLog)
  await first.load()
  await first.set('oc_1', { sessionId: 's1', cwd: '/tmp', owner: OWNER_A })
  const second = new SessionStore(path, silentLog)
  await second.load()
  assert.deepEqual(second.get('oc_1').owner, OWNER_A)
})

test('旧文件没有 owner 字段时读回空主人', async () => {
  const path = await makePath()
  const store = new SessionStore(path, silentLog)
  await store.load()
  await store.set('oc_0', { sessionId: 's0', cwd: '' })
  await writeFile(path, JSON.stringify({ version: 1, sessions: { oc_1: { sessionId: 's1', cwd: '', updatedAt: 1 } } }), 'utf8')
  const reloaded = new SessionStore(path, silentLog)
  await reloaded.load()
  assert.deepEqual(reloaded.get('oc_1').owner, NO_OWNER)
})

test('normalizeOwner 丢弃非字符串字段', () => {
  assert.deepEqual(normalizeOwner({ userId: 1, openId: 'ou_a' }), { userId: '', openId: 'ou_a', unionId: '', name: '' })
  assert.deepEqual(normalizeOwner(undefined), NO_OWNER)
})

test('findChatBySession：按 dsh 会话反查 chat，chat 换了会话后仍能找到旧会话', async () => {
  const path = await makePath()
  const store = new SessionStore(path, silentLog)
  await store.load()
  await store.set('oc_1', { sessionId: 's1', cwd: '' })
  await store.set('oc_2:t_1', { sessionId: 's2', cwd: '' })
  assert.deepEqual(await store.findChatBySession('s2'), { key: 'oc_2:t_1', chatId: 'oc_2', chatType: 'group' })
  assert.equal(await store.findChatBySession('nope'), undefined)
  assert.equal(await store.findChatBySession(''), undefined)

  // /new：先删再写
  await store.delete('oc_1')
  await store.set('oc_1', { sessionId: 's3', cwd: '' })
  // 恢复失败退化新建：直接覆盖
  await store.set('oc_2:t_1', { sessionId: 's4', cwd: '' })

  const again = new SessionStore(path, silentLog)
  await again.load()
  assert.equal(again.get('oc_1').sessionId, 's3')
  assert.deepEqual([...again.sessions.keys()].sort(), ['oc_1', 'oc_2:t_1'])
  assert.deepEqual(await again.findChatBySession('s1'), { key: 'oc_1', chatId: 'oc_1', chatType: '' })
  assert.deepEqual(await again.findChatBySession('s3'), { key: 'oc_1', chatId: 'oc_1', chatType: '' })
  assert.deepEqual(await again.findChatBySession('s2'), { key: 'oc_2:t_1', chatId: 'oc_2', chatType: 'group' })
})
