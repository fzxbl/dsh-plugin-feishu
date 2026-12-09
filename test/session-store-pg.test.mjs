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
    await first.close()
    const second = make(url)
    await second.load()
    const value = second.get('oc_1')
    assert.equal(value.sessionId, 'session-1')
    assert.equal(value.cwd, '/tmp')
    assert.ok(value.updatedAt > 0)
    await second.close()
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
