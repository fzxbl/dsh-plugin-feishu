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

function fakeBridge(agent, scope = 'user', key = KEY) {
  const bridge = Object.create(FeishuBridge.prototype)
  bridge.turns = new Map()
  bridge.expectTurn = new Map()
  bridge.initiators = new Map()
  bridge.config = { groupSessionScope: scope }
  bridge.agents = { live: new Map([[key, { agent, sessionId: 's1' }]]) }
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

function start(bridge, turn) {
  bridge.turns.set(KEY, turn)
  bridge.pinInitiator(KEY, turn)
  bridge.expectTurn.set(KEY, { turns: new Set(), wildcard: true })
}

test('identityOf：轮次进行中返回发起人，轮次结束后为 undefined', () => {
  const agent = {}
  const bridge = fakeBridge(agent)
  start(bridge, turnOf('u_a', 'group'))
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

test('identityOf：轮次中途的后续消息不改发起人，上一轮结束后的新消息才换人', () => {
  const agent = {}
  const bridge = fakeBridge(agent)
  start(bridge, turnOf('u_a', 'group'))
  const b = turnOf('u_b', 'group')
  bridge.turns.set(KEY, b)
  bridge.pinInitiator(KEY, b)
  assert.equal(bridge.identityOf(agent).userId, 'u_a')
  bridge.expectTurn.delete(KEY)
  start(bridge, b)
  assert.equal(bridge.identityOf(agent).userId, 'u_b')
})

test('identityOf：共享群会话（scope=chat）返回空身份，保留 chat 信息', () => {
  const agent = {}
  const bridge = fakeBridge(agent, 'chat')
  start(bridge, turnOf('u_a', 'group'))
  assert.deepEqual(bridge.identityOf(agent), {
    userId: '',
    openId: '',
    unionId: '',
    senderName: '',
    chatId: KEY,
    chatType: 'group',
    sessionId: 's1',
  })
})

test('identityOf：p2p 在任何 scope 下都返回本人；chatType 只映射 p2p/group', () => {
  for (const scope of ['chat', 'user']) {
    const agent = {}
    const bridge = fakeBridge(agent, scope)
    start(bridge, turnOf('u_a', 'p2p'))
    const identity = bridge.identityOf(agent)
    assert.equal(identity.userId, 'u_a')
    assert.equal(identity.chatType, 'p2p')
  }
  const agent = {}
  const bridge = fakeBridge(agent, 'user')
  start(bridge, turnOf('u_a', 'topic_group'))
  assert.equal(bridge.identityOf(agent).chatType, 'group')
})

test('identityOf：轮次进行中但发起人记录缺失 -> 空身份，不退回最近发送人', () => {
  const agent = {}
  const bridge = fakeBridge(agent)
  start(bridge, turnOf('u_a', 'group'))
  bridge.initiators.delete(KEY)
  const identity = bridge.identityOf(agent)
  assert.equal(identity.userId, '')
  assert.equal(identity.openId, '')
  assert.equal(identity.chatId, KEY)
})

test('newSession 清除发起人记录', async () => {
  const bridge = fakeBridge({})
  start(bridge, turnOf('u_a', 'group'))
  bridge.questions = { cancel() {} }
  bridge.cards = new Map()
  bridge.liveCards = new Set()
  bridge.settleReactions = () => {}
  bridge.agents.destroy = async () => {}
  await bridge.newSession(KEY)
  assert.equal(bridge.initiators.has(KEY), false)
})

// ---- 会话键与 onEvent 路由 ----

function groupEvent(openId, extra) {
  return {
    schema: '2.0',
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: openId, user_id: 'u_' + openId } },
      message: {
        message_id: 'om_' + Math.random(),
        chat_id: 'oc_g',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: 'hello ' + openId + Math.random() }),
        create_time: '1700000000000',
        ...extra,
      },
    },
  }
}

function eventBridge(scope) {
  const bridge = Object.create(FeishuBridge.prototype)
  const keys = []
  const warns = []
  bridge.config = { groupSessionScope: scope, requireMentionInGroup: false }
  bridge.botOpenId = 'ou_bot'
  bridge.seen = new Set()
  bridge.remember = (id) => bridge.seen.add(id)
  bridge.isDuplicateContent = () => false
  bridge.reactions = { markPending: () => Promise.resolve(), settle: () => Promise.resolve() }
  bridge.queue = { run: (key) => { keys.push(key); return Promise.resolve() } }
  bridge.log = { debug() {}, info() {}, warn: (...a) => warns.push(a), error() {} }
  bridge.keys = keys
  bridge.warns = warns
  return bridge
}

test('onEvent：scope=user 时同群两个发送人进入两个不同的会话键', () => {
  const bridge = eventBridge('user')
  bridge.onEvent(groupEvent('ou_a'))
  bridge.onEvent(groupEvent('ou_b'))
  bridge.onEvent(groupEvent('ou_a', { thread_id: 't1' }))
  assert.deepEqual(bridge.keys, ['oc_g:u:ou_a', 'oc_g:u:ou_b', 'oc_g:t1:u:ou_a'])
})

test('onEvent：scope=chat 时整群共用一个键', () => {
  const bridge = eventBridge('chat')
  bridge.onEvent(groupEvent('ou_a'))
  bridge.onEvent(groupEvent('ou_b'))
  assert.deepEqual(bridge.keys, ['oc_g', 'oc_g'])
})

test('onEvent：scope=user 且群消息没有发送人 open_id -> 丢弃并记 warn，不回落共享键', () => {
  const bridge = eventBridge('user')
  bridge.onEvent(groupEvent(''))
  assert.deepEqual(bridge.keys, [])
  assert.equal(bridge.warns.length, 1)
})

test('onEvent：p2p 在 scope=user 下键不变', () => {
  const bridge = eventBridge('user')
  bridge.onEvent(groupEvent('ou_a', { chat_type: 'p2p', chat_id: 'oc_p' }))
  assert.deepEqual(bridge.keys, ['oc_p'])
})

// ---- 停止按钮：只有会话主人 ----

function stopBridge(scope) {
  const bridge = Object.create(FeishuBridge.prototype)
  const stopped = []
  const infos = []
  bridge.config = { groupSessionScope: scope }
  bridge.initiators = new Map([['oc_g:u:ou_a', { openId: 'ou_a' }]])
  bridge.turns = new Map()
  bridge.log = { debug() {}, info: (...a) => infos.push(a), warn() {}, error() {} }
  bridge.stopTurn = (key) => { stopped.push(key); return Promise.resolve() }
  bridge.stopped = stopped
  bridge.infos = infos
  return bridge
}

const click = (operator) => ({ event: { operator: { open_id: operator }, action: { value: { dshstop: 'oc_g:u:ou_a' } } } })

test('停止按钮 scope=user：主人可停', () => {
  const bridge = stopBridge('user')
  const result = bridge.onCardAction(click('ou_a'))
  assert.deepEqual(bridge.stopped, ['oc_g:u:ou_a'])
  assert.match(result.toast.content, /停止/)
})

test('停止按钮 scope=user：他人点击被忽略并记 info，不停止', () => {
  const bridge = stopBridge('user')
  const result = bridge.onCardAction(click('ou_b'))
  assert.deepEqual(bridge.stopped, [])
  assert.equal(bridge.infos.length, 1)
  assert.match(result.toast.content, /只有会话本人/)
  bridge.onCardAction(click(''))
  assert.deepEqual(bridge.stopped, [])
})

test('停止按钮 scope=user：发起人记录缺失时回落 turns 记录的 openId', () => {
  const bridge = stopBridge('user')
  bridge.initiators.clear()
  bridge.turns.set('oc_g:u:ou_a', { openId: 'ou_a' })
  bridge.onCardAction(click('ou_a'))
  bridge.onCardAction(click('ou_b'))
  assert.deepEqual(bridge.stopped, ['oc_g:u:ou_a'])
})

test('停止按钮 scope=chat：保持上游行为，任何人可停', () => {
  const bridge = stopBridge('chat')
  bridge.onCardAction(click('ou_b'))
  assert.deepEqual(bridge.stopped, ['oc_g:u:ou_a'])
})
