import test from 'node:test'
import assert from 'node:assert/strict'
import { TURN_IDENTITY_KEY, registerTurnIdentity } from '../lib/turn-identity.js'
import { FeishuBridge } from '../lib/bridge.js'

const key = Symbol.for(TURN_IDENTITY_KEY)

test('键名与消费方约定一致', () => {
  assert.equal(TURN_IDENTITY_KEY, 'dsh.feishu.turnIdentityOf')
})

test('注册后可按 agent 查询，注销后键被删除', () => {
  const target = {}
  const agent = { id: 'a' }
  const identity = { userId: 'u' }
  const dispose = registerTurnIdentity((value) => (value === agent ? identity : undefined), target)
  assert.equal(target[key](agent), identity)
  assert.equal(target[key]({}), undefined)
  dispose()
  assert.equal(key in target, false)
})

test('后注册者不被先注销者删除', () => {
  const target = {}
  const first = registerTurnIdentity(() => undefined, target)
  registerTurnIdentity(() => 'second', target)
  first()
  assert.equal(target[key]({}), 'second')
})

test('注销时还原之前注册的值；非函数不注册', () => {
  const target = {}
  const previous = () => undefined
  target[key] = previous
  registerTurnIdentity(() => 1, target)()
  assert.equal(target[key], previous)
  const empty = {}
  registerTurnIdentity(undefined, empty)()
  assert.equal(key in empty, false)
})

const KEY = 'oc_g'

function fakeBridge(agent) {
  const bridge = Object.create(FeishuBridge.prototype)
  bridge.turns = new Map()
  bridge.expectTurn = new Map()
  bridge.initiators = new Map()
  bridge.agents = { live: new Map([[KEY, { agent, sessionId: 's1' }]]) }
  return bridge
}

function turnOf(userId, chatType) {
  return {
    key: KEY,
    chatId: KEY,
    chatType,
    openId: 'ou_' + userId,
    userId,
    unionId: 'on_' + userId,
    senderName: 'name-' + userId,
    threadId: '',
  }
}

test('identityOf：轮次进行中返回发起人，轮次结束后为 undefined', () => {
  const agent = {}
  const bridge = fakeBridge(agent)
  const a = turnOf('u_a', 'group')
  bridge.turns.set(KEY, a)
  bridge.pinInitiator(KEY, a)
  bridge.expectTurn.set(KEY, { turns: new Set(), wildcard: true })
  assert.deepEqual(bridge.identityOf(agent), {
    userId: 'u_a',
    openId: 'ou_u_a',
    unionId: 'on_u_a',
    senderName: 'name-u_a',
    chatId: KEY,
    chatType: 'group',
    sessionId: 's1',
  })
  bridge.expectTurn.delete(KEY)
  assert.equal(bridge.identityOf(agent), undefined)
  assert.equal(bridge.identityOf({}), undefined)
})

test('identityOf：群里中途插入他人消息，身份仍是发起人', () => {
  const agent = {}
  const bridge = fakeBridge(agent)
  const a = turnOf('u_a', 'group')
  bridge.turns.set(KEY, a)
  bridge.pinInitiator(KEY, a)
  bridge.expectTurn.set(KEY, { turns: new Set(), wildcard: true })
  const b = turnOf('u_b', 'group')
  bridge.turns.set(KEY, b) // process() 对每条消息都会覆盖 turns
  bridge.pinInitiator(KEY, b)
  assert.equal(bridge.identityOf(agent).userId, 'u_a')
  // 上一轮结束后的新消息成为新发起人
  bridge.expectTurn.delete(KEY)
  bridge.pinInitiator(KEY, b)
  bridge.expectTurn.set(KEY, { turns: new Set(), wildcard: true })
  assert.equal(bridge.identityOf(agent).userId, 'u_b')
})

test('identityOf：chatType 只映射为 p2p 或 group', () => {
  const agent = {}
  const bridge = fakeBridge(agent)
  bridge.expectTurn.set(KEY, { turns: new Set(), wildcard: true })
  for (const [raw, want] of [['p2p', 'p2p'], ['group', 'group'], ['topic_group', 'group'], ['', 'p2p']]) {
    bridge.initiators.clear()
    const turn = turnOf('u', raw)
    bridge.turns.set(KEY, turn)
    bridge.pinInitiator(KEY, turn)
    assert.equal(bridge.identityOf(agent).chatType, want, raw)
  }
})
