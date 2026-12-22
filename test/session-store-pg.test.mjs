import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { createSessionStore, FileSessionStore } from '../lib/session-store.js'
import { PostgresSessionStore } from '../lib/session-store-pg.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }
const adminUrl = process.env.TEST_PG_URL
const pgTest = (name, fn) => test(name, { skip: adminUrl ? false : 'TEST_PG_URL not set' }, fn)

/** 随机 schema 隔离：连接串通过 options=-c search_path 指向它，结束后 DROP CASCADE。 */
async function withSchema(fn) {
  const schema = 't_' + randomBytes(6).toString('hex')
  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  await admin.query(`CREATE SCHEMA ${schema}`)
  const url = new URL(adminUrl)
  url.searchParams.set('options', `-c search_path=${schema}`)
  try {
    await fn(url.toString(), schema)
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    await admin.end()
  }
}

const make = (url, appId = 'app_a') =>
  createSessionStore({ store: 'postgres', postgresUrl: url, appId, statePath: '' }, silentLog)

pgTest('round-trips through a new instance', async () => {
  await withSchema(async (url) => {
    const first = make(url)
    await first.load()
    await first.set('oc_1', { sessionId: 'session-1', cwd: '/tmp' })
    const checkpoint = { at: 1234, id: 'om_1', ids: ['om_0', 'om_1'] }
    await first.saveGroupHistory('oc_1', 'session-1', checkpoint)
    await first.set('oc_1', { sessionId: 'session-1', cwd: '/tmp' })
    await first.close()
    const second = make(url)
    await second.load()
    const value = second.get('oc_1')
    assert.equal(value.sessionId, 'session-1')
    assert.equal(value.cwd, '/tmp')
    assert.deepEqual(value.groupHistory, checkpoint)
    assert.ok(value.updatedAt > 0)
    await second.set('oc_1', { sessionId: 'session-2' })
    await second.saveGroupHistory('oc_1', 'session-1', checkpoint)
    await second.close()
    const third = make(url)
    await third.load()
    assert.equal(third.get('oc_1').groupHistory, undefined)
    await third.close()
  })
})

pgTest('bots are isolated by app id', async () => {
  await withSchema(async (url) => {
    const a = make(url, 'app_a')
    const b = make(url, 'app_b')
    await a.load()
    await b.load()
    await a.set('oc_1', { sessionId: 'sa', cwd: '' })
    await b.set('oc_1', { sessionId: 'sb', cwd: '' })
    await a.close()
    await b.close()
    const a2 = make(url, 'app_a')
    const b2 = make(url, 'app_b')
    await a2.load()
    await b2.load()
    assert.equal(a2.get('oc_1').sessionId, 'sa')
    assert.equal(b2.get('oc_1').sessionId, 'sb')
    await a2.delete('oc_1')
    await a2.close()
    await b2.close()
    const b3 = make(url, 'app_b')
    await b3.load()
    assert.equal(b3.get('oc_1').sessionId, 'sb')
    await b3.close()
  })
})

pgTest('delete removes the row', async () => {
  await withSchema(async (url) => {
    const s = make(url)
    await s.load()
    await s.set('oc_1', { sessionId: 's1', cwd: '' })
    await s.delete('oc_1')
    assert.equal(s.get('oc_1'), undefined)
    await s.close()
    const s2 = make(url)
    await s2.load()
    assert.equal(s2.get('oc_1'), undefined)
    await s2.close()
  })
})

pgTest('keeps at most 500 per bot', async () => {
  await withSchema(async (url, schema) => {
    const s = make(url)
    await s.load()
    for (let i = 0; i < 501; i++) await s.set(`k_${i}`, { sessionId: `s${i}`, cwd: '' })
    assert.equal(s.get('k_0'), undefined)
    assert.ok(s.get('k_500'))
    await s.close()
    const admin = new pg.Client({ connectionString: adminUrl })
    await admin.connect()
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n, bool_or(conv_key = 'k_0') AS has0 FROM ${schema}.feishu_sessions WHERE bot_app_id = 'app_a'`,
    )
    await admin.end()
    assert.equal(rows[0].n, 500)
    assert.equal(rows[0].has0, false)
  })
})

test('load rejects when PG is unreachable', async () => {
  const s = new PostgresSessionStore({ postgresUrl: 'postgres://x:y@127.0.0.1:1/db', appId: 'a' }, silentLog)
  await assert.rejects(s.load())
})

test('factory picks file store by default', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-factory-'))
  const store = createSessionStore({ store: 'file', statePath: join(dir, 's.json') }, silentLog)
  assert.ok(store instanceof FileSessionStore)
  assert.equal(await store.close(), undefined)
  assert.throws(
    () => createSessionStore({ store: 'postgres', postgresUrl: '', statePath: '' }, silentLog),
    /postgresUrl is required when store=postgres/,
  )
})

const OWNER_A = { userId: 'u_a', openId: 'ou_a', unionId: 'on_a', name: '张三' }

pgTest('owner round-trips through a new instance', async () => {
  await withSchema(async (url) => {
    const first = make(url)
    await first.load()
    await first.set('oc_1', { sessionId: 's1', cwd: '/tmp', owner: OWNER_A })
    await first.close()
    const second = make(url)
    await second.load()
    assert.deepEqual(second.get('oc_1').owner, OWNER_A)
    await second.close()
  })
})

pgTest('legacy table without owner columns is migrated on load', async () => {
  await withSchema(async (url, schema) => {
    const admin = new pg.Client({ connectionString: adminUrl })
    await admin.connect()
    await admin.query(`CREATE TABLE ${schema}.feishu_sessions (
      bot_app_id TEXT NOT NULL, conv_key TEXT NOT NULL, session_id TEXT NOT NULL,
      cwd TEXT NOT NULL DEFAULT '', updated_at BIGINT NOT NULL, PRIMARY KEY (bot_app_id, conv_key))`)
    await admin.query(`INSERT INTO ${schema}.feishu_sessions VALUES ('app_a', 'oc_old', 's-old', '', 1)`)
    await admin.end()
    const store = make(url)
    await store.load()
    assert.equal(store.get('oc_old').sessionId, 's-old')
    assert.deepEqual(store.get('oc_old').owner, { userId: '', openId: '', unionId: '', name: '' })
    await store.close()
  })
})

pgTest('findChatBySession returns the chat for a stored session', async () => {
  await withSchema(async (url) => {
    const first = make(url)
    await first.load()
    await first.set('oc_1:t_1', { sessionId: 's1', cwd: '' })
    await first.set('oc_2', { sessionId: 's2', cwd: '' })
    assert.deepEqual(await first.findChatBySession('s1'), { key: 'oc_1:t_1', chatId: 'oc_1', chatType: 'group' })
    await first.close()
    const second = make(url)
    await second.load()
    assert.deepEqual(await second.findChatBySession('s2'), { key: 'oc_2', chatId: 'oc_2', chatType: '' })
    assert.equal(await second.findChatBySession('nope'), undefined)
    assert.equal(await make(url, 'app_b').findChatBySession('s1'), undefined, 'not loaded: no pool, no rows')
    await second.close()
  })
})

pgTest('findChatBySession still finds a session after its chat moved on', async () => {
  await withSchema(async (url, schema) => {
    const s = make(url)
    await s.load()
    await s.set('oc_1', { sessionId: 's1', cwd: '' })
    // /new：映射先删再写新会话
    await s.delete('oc_1')
    await s.set('oc_1', { sessionId: 's2', cwd: '' })
    await s.set('chat:v2:oc_9:u:ou_x', { sessionId: 's9', cwd: '' })
    await s.set('chat:v2:oc_9:u:ou_x', { sessionId: 's10', cwd: '' })
    await s.close()
    const again = make(url)
    await again.load()
    assert.equal(again.get('oc_1').sessionId, 's2')
    // 退役记录不进映射：重启后 chat 仍只绑定新会话
    assert.deepEqual([...again.sessions.keys()].sort(), ['chat:v2:oc_9:u:ou_x', 'oc_1'])
    assert.deepEqual(await again.findChatBySession('s1'), { key: 'oc_1', chatId: 'oc_1', chatType: '' })
    assert.deepEqual(await again.findChatBySession('s2'), { key: 'oc_1', chatId: 'oc_1', chatType: '' })
    assert.deepEqual(await again.findChatBySession('s9'), { key: 'chat:v2:oc_9:u:ou_x', chatId: 'oc_9', chatType: 'group' })
    await again.close()
    // 退役绑定和当前绑定共用一张表，网页历史的长期索引独立保存
    const admin = new pg.Client({ connectionString: adminUrl })
    await admin.connect()
    const { rows } = await admin.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1`, [schema])
    await admin.end()
    assert.deepEqual(rows.map((r) => r.table_name).sort(), ['feishu_private_chats', 'feishu_session_origins', 'feishu_sessions'])
  })
})

pgTest('a failing retired-row write does not lose the live binding', async () => {
  await withSchema(async (url) => {
    const warnings = []
    const s = createSessionStore(
      { store: 'postgres', postgresUrl: url, appId: 'app_a', statePath: '' },
      { ...silentLog, warn: (message) => warnings.push(message) },
    )
    await s.load()
    await s.set('oc_1', { sessionId: 's1', cwd: '' })
    s.writeRetired = async () => {
      throw new Error('retired write failed')
    }
    const reread = async () => {
      const other = make(url)
      await other.load()
      const value = other.get('oc_1')
      await other.close()
      return value
    }
    await s.set('oc_1', { sessionId: 's2', cwd: '' })
    assert.equal((await reread()).sessionId, 's2', '改绑必须落库')
    await s.delete('oc_1')
    assert.equal(await reread(), undefined, '解绑必须落库')
    await s.close()
    assert.equal(warnings.filter((w) => w.includes('退役')).length, 2)
  })
})

pgTest('verified user_id selects only personal chats across /new and upgrade', async () => {
  await withSchema(async url => {
    const store = make(url)
    await store.load()
    const save = (key, sessionId, openId = 'ou_a', userId = 'alice') => store.set(key, { sessionId, cwd: '', owner: { openId, userId } })
    await store.observePrivateChat({ chatType: 'p2p', chatId: 'oc_p', senderOpenId: 'ou_a', senderUserId: 'alice' })
    await store.observePrivateChat({ chatType: 'group', chatId: 'oc_shared', senderOpenId: 'ou_a', senderUserId: 'alice' })
    await save('oc_p', 'old')
    await save('oc_shared', 'shared')
    await save('oc_g:omt_thread:u:ou_a', 'thread')
    await save('oc_g:u:ou_ab', 'bob', 'ou_ab', 'bob')
    await save('oc_g:u:ou_a', 'mismatch', 'ou_b')
    await store.delete('oc_p')
    await save('oc_p', 'new')
    await store.pool.query("UPDATE feishu_session_origins SET owner_user_id='' WHERE session_id='new'")
    await store.close()
    const next = make(url)
    await next.load()
    try {
      const ids = async () => (await next.personalSessions('alice')).map(r => r.sessionId).sort()
      assert.deepEqual(await ids(), ['new', 'old', 'thread'])
      await next.delete('oc_p')
      await next.pool.query("DELETE FROM feishu_sessions WHERE conv_key LIKE 'retired|%'")
      assert.deepEqual(await ids(), ['new', 'old', 'thread'])
      for (const id of ['', undefined, 'ALICE', 'ou_a', 'mallory']) assert.deepEqual(await next.personalSessions(id), [])
      assert.deepEqual(await next.personalSessions('bob'), [{sessionId:'bob',source:'group'}])
    } finally { await next.close() }
  })
})
