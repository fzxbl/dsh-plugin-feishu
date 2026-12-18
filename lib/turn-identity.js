/**
 * 跨插件的「当前轮飞书发送人身份」。
 *
 * 其它 dsh 插件（如 dsh-feishu-identity）读 globalThis[Symbol.for(KEY)]，
 * 以 agent 为参数调用，得到 TurnIdentity；agent 不在飞书轮次里则得到 undefined。
 * 与 feishu-agent.js 同理：各插件独立打包，只有 globalThis 能跨过去。
 */

/** 与 dsh-feishu-identity 的 TURN_IDENTITY_KEY 必须一致 */
export const TURN_IDENTITY_KEY = 'dsh.feishu.turnIdentityOf'

/**
 * @typedef {object} TurnIdentity
 * @property {string} userId 会话主人或本轮发起人（见 bridge.identityOf），供 MCP _meta 使用
 * @property {string} openId
 * @property {string} unionId
 * @property {string} senderName
 * @property {string} chatId
 * @property {'p2p' | 'group'} chatType
 * @property {string} sessionId
 * @property {string} speakerUserId 本轮发言人（开出这一轮的飞书入站消息的发送人）的 user_id；非入站轮次为空串
 * @property {string} speakerOpenId 本轮发言人的 open_id；非入站轮次为空串
 * @property {string} [appId] 本轮入口飞书应用
 * @property {string} [messageId] 本轮入站消息
 * @property {string} [tenantKey] 应用安装租户
 * @property {string} [senderTenantKey] 发言人租户
 * @property {string} [threadId] 本轮入站话题
 */

/**
 * 注册查询函数，返回注销函数。注销只在「当前值仍是自己」时删除/还原。
 *
 * @param {(agent: unknown) => TurnIdentity | undefined} lookup
 * @param {Record<symbol, unknown>} [target]
 * @returns {() => void}
 */
export function registerTurnIdentity(lookup, target = globalThis) {
  if (typeof lookup !== 'function') return () => {}
  const key = Symbol.for(TURN_IDENTITY_KEY)
  const previous = target[key]
  const provider = (agent) => lookup(agent)
  target[key] = provider
  return () => {
    if (target[key] !== provider) return
    if (previous === undefined) delete target[key]
    else target[key] = previous
  }
}
