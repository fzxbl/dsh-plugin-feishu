import { randomBytes } from 'node:crypto'

// A private Feishu reply is proof of control of this bot's chat. Never use
// a display name, message text, owner of a shared group or a browser-supplied ID.
export class WebSessions {
  #codes = new Map()
  issue(message) {
    const { chatId, senderOpenId: openId } = message
    if (message.chatType !== 'p2p' || !/^oc_[\w-]+$/.test(chatId) || !/^ou_[\w-]+$/.test(openId)) return
    const now = Date.now()
    for (const [key, row] of this.#codes) {
      if (row.openId === openId || now >= row.expires) this.#codes.delete(key)
    }
    if (this.#codes.size >= 500) return
    const code = randomBytes(16).toString('base64url')
    this.#codes.set(code, { chatId, openId, expires: now + 300_000 })
    return code
  }

  redeem(code) {
    const row = this.#codes.get(code)
    this.#codes.delete(code)
    if (row && Date.now() < row.expires) return { openId: row.openId, chatId: row.chatId }
  }
}

// The turn lock also covers a session first resumed by Web, before the
// Feishu bridge has attached its own live handle. No chat credentials here.
export const webActive = id => !!id && globalThis[Symbol.for('dsh.feishu.webTurnActive')]?.(id) === true

export function webApi(findBridge) {
  return {
    redeem(appId, code) {
      return findBridge(appId)?.webSessions.redeem(code)
    },
    async list({ appId, openId, chatId }) {
      const bridge = findBridge(appId)
      return await bridge?.store.personalSessions?.(openId, chatId) ?? []
    },
    busy(appId, sessionId) {
      const bridge = findBridge(appId)
      if (!bridge) return true
      for (const [key, row] of bridge.store.sessions) {
        if (row.sessionId === sessionId && (bridge.queue.tails.has(key) || bridge.expectTurn.has(key))) return true
      }
      return false
    },
  }
}
