import pg from 'pg'
import { normalizeOwner } from './session-store.js'

/** 每个 bot 保留的映射上限，与文件版一致。 */
const MAX_SESSIONS = 500
const CONNECT_TIMEOUT_MS = 5000

const DDL = `CREATE TABLE IF NOT EXISTS feishu_sessions (
  bot_app_id TEXT NOT NULL,
  conv_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  cwd TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (bot_app_id, conv_key)
)`

/** 主人列（后加的列，旧表启动时逐列补齐）。 */
const OWNER_COLUMNS = ['owner_user_id', 'owner_open_id', 'owner_union_id', 'owner_name']
const MIGRATIONS = OWNER_COLUMNS.map(
  (column) => `ALTER TABLE feishu_sessions ADD COLUMN IF NOT EXISTS ${column} TEXT NOT NULL DEFAULT ''`,
)

/**
 * PostgreSQL 版会话映射（Pod 无状态时使用）。接口与 FileSessionStore 一致：
 * get 同步读内存；set/delete 串行写库，失败只告警不抛；load 失败必须抛，
 * 否则空映射启动会给每个群新开会话并覆盖旧映射。按 bot_app_id 隔离多个机器人。
 */
export class PostgresSessionStore {
  constructor({ postgresUrl, appId }, log) {
    this.url = postgresUrl
    this.appId = String(appId || '')
    this.log = log
    /** @type {Map<string, { sessionId: string, cwd: string, owner: import('./session-store.js').Owner, updatedAt: number }>} */
    this.sessions = new Map()
    this.writing = Promise.resolve()
    this.pool = null
  }

  async load() {
    const pool = new pg.Pool({
      connectionString: this.url,
      max: 2,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    })
    pool.on('error', (error) => this.log.warn('PG 连接池异常', { error: String(error) }))
    try {
      await pool.query(DDL)
      for (const migration of MIGRATIONS) await pool.query(migration)
      const { rows } = await pool.query(
        'SELECT conv_key, session_id, cwd, updated_at, ' + OWNER_COLUMNS.join(', ') + ' FROM feishu_sessions WHERE bot_app_id = $1 ORDER BY updated_at DESC, conv_key LIMIT $2',
        [this.appId, MAX_SESSIONS],
      )
      this.sessions.clear()
      // 按旧到新插入，使 Map 顺序与文件版 prune 的稳定排序一致
      for (const row of rows.reverse()) {
        this.sessions.set(row.conv_key, {
          sessionId: row.session_id,
          cwd: row.cwd,
          owner: normalizeOwner({
            userId: row.owner_user_id,
            openId: row.owner_open_id,
            unionId: row.owner_union_id,
            name: row.owner_name,
          }),
          updatedAt: Number(row.updated_at) || 0,
        })
      }
    } catch (error) {
      await pool.end().catch(() => {})
      throw error
    }
    this.pool = pool
    this.log.debug('已载入会话映射(PG)', { total: this.sessions.size })
  }

  get(key) {
    return this.sessions.get(key)
  }

  set(key, value) {
    const entry = {
      sessionId: String(value.sessionId || ''),
      cwd: String(value.cwd || ''),
      owner: normalizeOwner(value.owner),
      updatedAt: Date.now(),
    }
    this.sessions.set(key, entry)
    const evicted = this.prune()
    return this.enqueue(async () => {
      await this.pool.query(
        `INSERT INTO feishu_sessions (bot_app_id, conv_key, session_id, cwd, updated_at,
           owner_user_id, owner_open_id, owner_union_id, owner_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (bot_app_id, conv_key)
         DO UPDATE SET session_id = EXCLUDED.session_id, cwd = EXCLUDED.cwd, updated_at = EXCLUDED.updated_at,
           owner_user_id = EXCLUDED.owner_user_id, owner_open_id = EXCLUDED.owner_open_id,
           owner_union_id = EXCLUDED.owner_union_id, owner_name = EXCLUDED.owner_name`,
        [
          this.appId, key, entry.sessionId, entry.cwd, entry.updatedAt,
          entry.owner.userId, entry.owner.openId, entry.owner.unionId, entry.owner.name,
        ],
      )
      // 与内存淘汰同一批 key，保证两边一致
      if (evicted.length > 0) {
        await this.pool.query(
          'DELETE FROM feishu_sessions WHERE bot_app_id = $1 AND conv_key = ANY($2::text[])',
          [this.appId, evicted],
        )
      }
    }, '写入会话映射失败')
  }

  delete(key) {
    if (!this.sessions.delete(key)) return Promise.resolve()
    return this.enqueue(
      () => this.pool.query('DELETE FROM feishu_sessions WHERE bot_app_id = $1 AND conv_key = $2', [this.appId, key]),
      '删除会话映射失败',
    )
  }

  async close() {
    await this.writing
    const pool = this.pool
    this.pool = null
    if (pool) await pool.end()
  }

  enqueue(task, message) {
    this.writing = this.writing.then(task).catch((error) => {
      this.log.warn(message, { error: String(error) })
    })
    return this.writing
  }

  /** 与文件版相同：超限时按 updatedAt 淘汰最旧；返回被淘汰的 key。 */
  prune() {
    if (this.sessions.size <= MAX_SESSIONS) return []
    const ordered = Array.from(this.sessions.entries()).sort((l, r) => l[1].updatedAt - r[1].updatedAt)
    const overflow = ordered.slice(0, this.sessions.size - MAX_SESSIONS).map((e) => e[0])
    for (const key of overflow) this.sessions.delete(key)
    return overflow
  }
}
