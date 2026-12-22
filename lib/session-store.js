import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { chatOfKey } from './inbound.js'
import { PostgresSessionStore } from './session-store-pg.js'

const STATE_VERSION = 1
/** @typedef {{ at?: number, id?: string, ids: string[] }} GroupHistoryCheckpoint */
export function readGroupHistory(value) {
  if (!Array.isArray(value?.ids)) return undefined
  const ids = value.ids.filter(id => typeof id === 'string').slice(-256)
  return Number.isSafeInteger(value.at) && value.at > 0 && typeof value.id === 'string'
    ? { at: value.at, id: value.id, ids } : { ids }
}
/** 会话映射上限：超出按最后更新时间淘汰最旧的，防止文件无限膨胀。 */
const MAX_SESSIONS = 500
/** 退役绑定上限：chat 换了会话（/new）后旧会话仍要能反查到 chat，同样按时间淘汰最旧的。 */
export const MAX_RETIRED = 500

/**
 * 会话主人：让这个会话被建出来的人（共享群里 MCP 身份取它）。
 * @typedef {{ userId: string, openId: string, unionId: string, name: string }} Owner
 */

/**
 * 把任意输入规整成 Owner：非字符串字段一律为空串，旧条目没有主人时得到全空主人。
 * @param {unknown} value
 * @returns {Owner}
 */
export function normalizeOwner(value) {
  const source = value && typeof value === 'object' ? value : {}
  const text = (field) => (typeof source[field] === 'string' ? source[field] : '')
  return { userId: text('userId'), openId: text('openId'), unionId: text('unionId'), name: text('name') }
}

/**
 * 反查结果：会话键与从键还原出的 chat。
 * @typedef {{ key: string, chatId: string, chatType: string }} ChatOfSession
 */

/**
 * 会话键 -> 反查结果（chatType 只在键里带群聊结构时能确定，否则为空串）。
 * @param {string} key
 * @returns {ChatOfSession}
 */
export function chatOfSessionKey(key) {
  const chat = chatOfKey(key)
  return { key, chatId: chat.chatId, chatType: chat.chatType }
}

/**
 * 飞书会话（chat / thread）到 dsh 会话的映射，落盘为单个 JSON 文件。
 *
 * 为什么不用数据库：映射极小（几百条）、读取在启动时一次完成，
 * 原子写（临时文件 + rename）就足够，且不引入任何外部依赖。
 */
export class FileSessionStore {
  constructor(statePath, log) {
    this.path = statePath
    this.log = log
    /** @type {Map<string, { sessionId: string, cwd: string, owner: Owner, updatedAt: number, groupHistory?: GroupHistoryCheckpoint }>} */
    this.sessions = new Map()
    /**
     * 退役绑定：chat 不再指向、但定时任务还可能投递过来的旧会话 -> 当初的会话键。
     * 只用于反查（findChatBySession），不参与入站路由，因此不会改变 chat 的当前绑定。
     * @type {Map<string, { key: string, at: number }>}
     */
    this.retired = new Map()
    this.writing = Promise.resolve()
  }

  /** 读取映射。文件不存在按空处理；损坏则告警后按空启动，绝不阻断启动。 */
  async load() {
    let raw
    try {
      raw = await readFile(this.path, 'utf8')
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        this.log.warn('读取会话映射失败，按空映射启动', { path: this.path, error: String(error) })
      }
      return
    }

    try {
      const parsed = JSON.parse(raw)
      const entries = parsed && parsed.sessions
      if (entries && typeof entries === 'object') {
        for (const key of Object.keys(entries)) {
          const value = entries[key]
          if (!value || typeof value.sessionId !== 'string') continue
          this.sessions.set(key, {
            sessionId: value.sessionId,
            cwd: typeof value.cwd === 'string' ? value.cwd : '',
            owner: normalizeOwner(value.owner),
            groupHistory: readGroupHistory(value.groupHistory),
            updatedAt: Number(value.updatedAt) || 0,
          })
        }
      }
      const retired = parsed && parsed.retired
      if (retired && typeof retired === 'object') {
        for (const sessionId of Object.keys(retired)) {
          const value = retired[sessionId]
          if (!value || typeof value.key !== 'string') continue
          this.retired.set(sessionId, { key: value.key, at: Number(value.at) || 0 })
        }
      }
      this.log.debug('已载入会话映射', { path: this.path, total: this.sessions.size })
    } catch (error) {
      this.log.warn('会话映射文件损坏，按空映射启动', { path: this.path, error: String(error) })
      // 备份坏文件，避免下一次写入把用户还能手动抢救的内容覆盖掉
      await rename(this.path, this.path + '.corrupt-' + Date.now()).catch(() => {})
    }
  }

  /** 与 PG 版接口对齐：文件版无连接可关。 */
  async close() {}

  get(key) {
    return this.sessions.get(key)
  }

  set(key, value) {
    this.retire(key, String(value.sessionId || ''))
    const old = this.sessions.get(key)
    this.sessions.set(key, {
      sessionId: String(value.sessionId || ''),
      groupHistory: old?.sessionId === value.sessionId ? old?.groupHistory : undefined,
      cwd: String(value.cwd || ''),
      owner: normalizeOwner(value.owner),
      updatedAt: Date.now(),
    })
    this.prune()
    return this.save()
  }

  saveGroupHistory(key, sessionId, checkpoint) {
    const entry = this.sessions.get(key)
    if (!entry || entry.sessionId !== sessionId) return
    entry.groupHistory = checkpoint
    return this.save()
  }

  delete(key) {
    this.retire(key, '')
    if (!this.sessions.delete(key)) return Promise.resolve()
    return this.save()
  }

  /**
   * 按 dsh 会话 id 反查 chat：当前绑定优先，其次是退役绑定（chat 已换到别的会话）。
   * @param {string} sessionId
   * @returns {Promise<ChatOfSession | undefined>}
   */
  async findChatBySession(sessionId) {
    const id = String(sessionId || '')
    if (!id) return undefined
    let found
    for (const [key, value] of this.sessions) {
      if (value.sessionId !== id) continue
      if (!found || value.updatedAt >= found.updatedAt) found = { key, updatedAt: value.updatedAt }
    }
    if (found) return chatOfSessionKey(found.key)
    const retired = this.retired.get(id)
    return retired ? chatOfSessionKey(retired.key) : undefined
  }

  /** 会话键要改绑（或解绑）时，把旧会话记进退役表；超限按时间淘汰最旧的。 */
  retire(key, nextSessionId) {
    const previous = this.sessions.get(key)
    if (!previous || !previous.sessionId || previous.sessionId === nextSessionId) return
    this.retired.delete(previous.sessionId)
    this.retired.set(previous.sessionId, { key, at: Date.now() })
    if (this.retired.size <= MAX_RETIRED) return
    const ordered = Array.from(this.retired.entries()).sort((left, right) => left[1].at - right[1].at)
    for (const entry of ordered.slice(0, this.retired.size - MAX_RETIRED)) this.retired.delete(entry[0])
  }

  /** 串行写入：并发调用只会排队，不会出现两个写者互相覆盖。 */
  save() {
    this.writing = this.writing.then(() => this.writeNow()).catch((error) => {
      this.log.warn('写入会话映射失败', { path: this.path, error: String(error) })
    })
    return this.writing
  }

  async writeNow() {
    const sessions = {}
    for (const [key, value] of this.sessions) sessions[key] = value
    const retired = {}
    for (const [sessionId, value] of this.retired) retired[sessionId] = value
    const payload = { version: STATE_VERSION, sessions, retired }
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = this.path + '.tmp'
    await writeFile(temporary, JSON.stringify(payload, null, 2), 'utf8')
    await rename(temporary, this.path)
  }

  prune() {
    if (this.sessions.size <= MAX_SESSIONS) return
    const ordered = Array.from(this.sessions.entries())
      .sort((left, right) => left[1].updatedAt - right[1].updatedAt)
    const overflow = ordered.slice(0, this.sessions.size - MAX_SESSIONS)
    for (const entry of overflow) this.sessions.delete(entry[0])
  }
}

/** 兼容上游旧名。 */
export { FileSessionStore as SessionStore }

export function createSessionStore(config, log) {
  if (config.store === 'postgres') {
    if (!config.postgresUrl) throw new Error('postgresUrl is required when store=postgres')
    // 行按 bot_app_id 隔离：appId 为空会让多台机器人共用同一个桶
    if (!String(config.appId || '').trim()) throw new Error('appId is required when store=postgres (rows are keyed by bot_app_id)')
    return new PostgresSessionStore({ postgresUrl: config.postgresUrl, appId: config.appId }, log)
  }
  return new FileSessionStore(config.statePath, log)
}
