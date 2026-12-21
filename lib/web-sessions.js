// The turn lock also covers a session first resumed by Web, before the
// Feishu bridge has attached its own live handle. No chat credentials here.
export const webActive = id => !!id && globalThis[Symbol.for('dsh.feishu.webTurnActive')]?.(id) === true

export function webApi(findBridge) {
  return {
    async list({ appId, userId }) {
      const bridge = findBridge(appId)
      return await bridge?.store.personalSessions?.(userId) ?? []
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
