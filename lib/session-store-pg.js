import pg from 'pg'
import { chatOfSessionKey, MAX_RETIRED, normalizeOwner, readGroupHistory } from './session-store.js'

/** 每个 bot 保留的映射上限，与文件版一致。 */
const MAX_SESSIONS = 500
const CONNECT_TIMEOUT_MS = 5000
/**
 * 退役绑定行的会话键前缀：`retired|<session_id>|<原会话键>`。
 * 不加表：退役行与正常映射同表，靠前缀区分；真实会话键是 oc_… 或 chat:v2:…，不会撞上。
 * load 只读正常映射，退役行只在 findChatBySession 里被查到。
 */
const RETIRED_PREFIX = 'retired|'
const NOT_RETIRED = `left(conv_key, ${RETIRED_PREFIX.length}) <> '${RETIRED_PREFIX}'`
const IS_RETIRED = `left(conv_key, ${RETIRED_PREFIX.length}) = '${RETIRED_PREFIX}'`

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
    /** @type {Map<string, { sessionId: string, cwd: string, owner: import('./session-store.js').Owner, updatedAt: number, groupHistory?: import('./session-store.js').GroupHistoryCheckpoint }>} */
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
      await pool.query('ALTER TABLE feishu_sessions ADD COLUMN IF NOT EXISTS group_history JSONB')
      // Immutable origin index survives /new and the bounded delivery-cache eviction.
      await pool.query(`CREATE TABLE IF NOT EXISTS feishu_session_origins (
        bot_app_id TEXT NOT NULL, session_id TEXT NOT NULL, conv_key TEXT NOT NULL,
        owner_open_id TEXT NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY(bot_app_id, session_id))`)
      await pool.query(`ALTER TABLE feishu_session_origins ADD COLUMN IF NOT EXISTS owner_user_id TEXT NOT NULL DEFAULT ''`)
      await pool.query(`CREATE TABLE IF NOT EXISTS feishu_private_chats (
        bot_app_id TEXT NOT NULL, chat_id TEXT NOT NULL, open_id TEXT NOT NULL, user_id TEXT NOT NULL,
        PRIMARY KEY(bot_app_id, chat_id))`)
      await pool.query(`INSERT INTO feishu_session_origins
        (bot_app_id,session_id,conv_key,owner_open_id,created_at,owner_user_id)
        SELECT DISTINCT ON (bot_app_id,session_id) bot_app_id, session_id, CASE WHEN ${IS_RETIRED}
          THEN substr(conv_key, length('retired|' || session_id || '|') + 1) ELSE conv_key END,
          owner_open_id, updated_at, owner_user_id FROM feishu_sessions
        WHERE bot_app_id=$1 AND session_id<>'' AND (${NOT_RETIRED}
          OR starts_with(conv_key, 'retired|' || session_id || '|'))
        ORDER BY bot_app_id, session_id, updated_at DESC
        ON CONFLICT (bot_app_id,session_id) DO UPDATE SET owner_user_id=EXCLUDED.owner_user_id
        WHERE feishu_session_origins.owner_user_id='' AND EXCLUDED.owner_user_id<>''
          AND feishu_session_origins.owner_open_id=EXCLUDED.owner_open_id
          AND feishu_session_origins.conv_key=EXCLUDED.conv_key`, [this.appId])
      const { rows } = await pool.query(
        'SELECT conv_key, session_id, cwd, updated_at, group_history, ' + OWNER_COLUMNS.join(', ') + ' FROM feishu_sessions WHERE bot_app_id = $1 AND ' + NOT_RETIRED + ' ORDER BY updated_at DESC, conv_key LIMIT $2',
        [this.appId, MAX_SESSIONS],
      )
      this.sessions.clear()
      // 按旧到新插入，使 Map 顺序与文件版 prune 的稳定排序一致
      for (const row of rows.reverse()) {
        this.sessions.set(row.conv_key, {
          sessionId: row.session_id,
          groupHistory: readGroupHistory(row.group_history),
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

  observePrivateChat({ chatType, chatId, senderOpenId: openId, senderUserId: userId }) {
    if (chatType !== 'p2p' || !/^oc_[\w-]+$/.test(chatId) || !/^ou_[\w-]+$/.test(openId) || !userId) return
    return this.enqueue(async () => {
      await this.pool.query(`INSERT INTO feishu_private_chats(bot_app_id,chat_id,open_id,user_id)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [this.appId, chatId, openId, userId])
    }, '记录私聊归属失败')
  }

  // The Host supplies the SSO-verified Feishu user_id, never a login name.
  // A group owner alone cannot authorize reading the whole group's log.
  async personalSessions(userId) {
    if (typeof userId !== 'string' || !userId.trim()) return []
    await this.writing
    const { rows } = await this.pool.query(`SELECT o.session_id, p.chat_id IS NOT NULL AS private
      FROM feishu_session_origins o LEFT JOIN feishu_private_chats p ON p.bot_app_id=o.bot_app_id
        AND p.chat_id=o.conv_key AND p.user_id=o.owner_user_id AND p.open_id=o.owner_open_id
      WHERE o.bot_app_id=$1 AND o.owner_user_id=$2 AND o.owner_open_id<>''
        AND (p.chat_id IS NOT NULL OR right(o.conv_key, length(o.owner_open_id)+3)=':u:' || o.owner_open_id)
      ORDER BY o.created_at DESC LIMIT 1000`, [this.appId, userId])
    return rows.map(row => ({ sessionId: row.session_id, source: row.private ? 'private' : 'group' }))
  }

  get(key) {
    return this.sessions.get(key)
  }

  set(key, value) {
    const retired = this.retiredOf(key, String(value.sessionId || ''))
    const old = this.sessions.get(key)
    const entry = {
      sessionId: String(value.sessionId || ''),
      groupHistory: old?.sessionId === value.sessionId ? old?.groupHistory : undefined,
      cwd: String(value.cwd || ''),
      owner: normalizeOwner(value.owner),
      updatedAt: Date.now(),
    }
    this.sessions.set(key, entry)
    const evicted = this.prune()
    return this.enqueue(async () => {
      await this.pool.query(
        `WITH binding AS (INSERT INTO feishu_sessions (bot_app_id, conv_key, session_id, cwd, updated_at,
           owner_user_id, owner_open_id, owner_union_id, owner_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (bot_app_id, conv_key)
         DO UPDATE SET session_id = EXCLUDED.session_id, cwd = EXCLUDED.cwd, updated_at = EXCLUDED.updated_at,
           group_history = CASE WHEN feishu_sessions.session_id = EXCLUDED.session_id THEN feishu_sessions.group_history END,
           owner_user_id = EXCLUDED.owner_user_id, owner_open_id = EXCLUDED.owner_open_id,
           owner_union_id = EXCLUDED.owner_union_id, owner_name = EXCLUDED.owner_name
         RETURNING bot_app_id, session_id, conv_key, owner_open_id, updated_at, owner_user_id)
         INSERT INTO feishu_session_origins
           (bot_app_id,session_id,conv_key,owner_open_id,created_at,owner_user_id)
         SELECT bot_app_id, session_id, conv_key, owner_open_id, updated_at, owner_user_id FROM binding
         WHERE session_id<>'' ON CONFLICT DO NOTHING`,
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
      // 当前绑定先落库：退役行写失败只影响反查，不能连带丢掉 chat 的新绑定
      if (retired) await this.writeRetiredSafely(retired)
    }, '写入会话映射失败')
  }

  saveGroupHistory(key, sessionId, checkpoint) {
    const entry = this.sessions.get(key)
    if (!entry || entry.sessionId !== sessionId) return
    entry.groupHistory = checkpoint
    return this.enqueue(async () => {
      await this.pool.query(
        'UPDATE feishu_sessions SET group_history = $4 WHERE bot_app_id = $1 AND conv_key = $2 AND session_id = $3',
        [this.appId, key, sessionId, checkpoint],
      )
    }, '保存群历史读取位置失败')
  }

  delete(key) {
    const retired = this.retiredOf(key, '')
    if (!this.sessions.delete(key)) return Promise.resolve()
    return this.enqueue(async () => {
      await this.pool.query('DELETE FROM feishu_sessions WHERE bot_app_id = $1 AND conv_key = $2', [this.appId, key])
      if (retired) await this.writeRetiredSafely(retired)
    }, '删除会话映射失败')
  }

  /**
   * 按 dsh 会话 id 反查 chat：当前绑定优先，其次是退役绑定（chat 已换到别的会话）。
   * 先等排队的写入落库再查，刚 /new 的退役行也能查到；查库失败退回内存里的当前绑定。
   * @param {string} sessionId
   * @returns {Promise<import('./session-store.js').ChatOfSession | undefined>}
   */
  async findChatBySession(sessionId) {
    const id = String(sessionId || '')
    if (!id) return undefined
    await this.writing
    if (this.pool) {
      try {
        const { rows } = await this.pool.query(
          `SELECT conv_key FROM feishu_sessions WHERE bot_app_id = $1 AND session_id = $2
           ORDER BY (CASE WHEN ${IS_RETIRED} THEN 1 ELSE 0 END), updated_at DESC, conv_key LIMIT 1`,
          [this.appId, id],
        )
        if (rows.length === 0) return undefined
        const convKey = rows[0].conv_key
        if (!convKey.startsWith(RETIRED_PREFIX)) return chatOfSessionKey(convKey)
        return chatOfSessionKey(convKey.slice(RETIRED_PREFIX.length + id.length + 1))
      } catch (error) {
        this.log.warn('按会话反查飞书 chat 失败，退回内存映射', { sessionId: id, error: String(error) })
      }
    }
    for (const [key, value] of this.sessions) {
      if (value.sessionId === id) return chatOfSessionKey(key)
    }
    return undefined
  }

  /** 会话键要改绑（或解绑）时的旧会话；没有可退役的返回 undefined。 */
  retiredOf(key, nextSessionId) {
    const previous = this.sessions.get(key)
    if (!previous || !previous.sessionId || previous.sessionId === nextSessionId) return undefined
    return { key, sessionId: previous.sessionId }
  }

  /** 写退役行；失败只告警（当前绑定已经写过了）。 */
  async writeRetiredSafely(retired) {
    try {
      await this.writeRetired(retired)
    } catch (error) {
      this.log.warn('写入退役会话绑定失败（不影响当前绑定）', { key: retired.key, sessionId: retired.sessionId, error: String(error) })
    }
  }

  /** 写一条退役行，并把本 bot 的退役行裁到上限。 */
  async writeRetired({ key, sessionId }) {
    await this.pool.query(
      `INSERT INTO feishu_sessions (bot_app_id, conv_key, session_id, cwd, updated_at)
       VALUES ($1, $2, $3, '', $4)
       ON CONFLICT (bot_app_id, conv_key) DO UPDATE SET updated_at = EXCLUDED.updated_at`,
      [this.appId, RETIRED_PREFIX + sessionId + '|' + key, sessionId, Date.now()],
    )
    await this.pool.query(
      `DELETE FROM feishu_sessions WHERE bot_app_id = $1 AND ${IS_RETIRED} AND conv_key NOT IN (
         SELECT conv_key FROM feishu_sessions WHERE bot_app_id = $1 AND ${IS_RETIRED}
         ORDER BY updated_at DESC, conv_key LIMIT $2)`,
      [this.appId, MAX_RETIRED],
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
