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

function fakeBridge(agent, scope = 'user', key = KEY, entries = new Map()) {
  const bridge = Object.create(FeishuBridge.prototype)
  bridge.store = {
    sets: [],
    get: (k) => entries.get(k),
    async set(k, value) { this.sets.push([k, value]) },
  }
  bridge.pendingOwners = new Map()
  bridge.turns = new Map()
  bridge.expectTurn = new Map()
  bridge.initiators = new Map()
  bridge.config = { groupSessionScope: scope }
  bridge.agents = { live: new Map([[key, { agent, sessionId: 's1' }]]) }
  return bridge
}

function turnOf(userId, chatType, key = KEY, threadId = '') {
  return {
    key,
    chatId: KEY,
    chatType,
    openId: 'ou_' + userId,
    userId,
    unionId: 'on_' + userId,
    senderName: 'name-' + userId,
    threadId,
  }
}

function start(bridge, turn) {
  bridge.turns.set(turn.key, turn)
  bridge.pinInitiator(turn.key, turn)
  bridge.expectTurn.set(turn.key, { turns: new Set(), wildcard: true })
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
    speakerUserId: 'u_a',
    speakerOpenId: 'ou_u_a',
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

const OWNER_A = { userId: 'u_a', openId: 'ou_u_a', unionId: 'on_u_a', name: '张三' }

test('入口绑定来自原消息，不随群内插话更新', () => {
  const agent = {}
  const bridge = fakeBridge(agent)
  bridge.config.appId = 'cli_a'
  start(bridge, { ...turnOf('u_a', 'group'), messageId: 'om_a', tenantKey: 'ta', senderTenantKey: 'ts' })
  bridge.turns.set(KEY, { ...turnOf('u_b', 'group'), messageId: 'om_b', tenantKey: 'tb' })
  const route = bridge.identityOf(agent)
  assert.equal(route.appId, 'cli_a')
  assert.equal(route.messageId, 'om_a')
  assert.equal(route.tenantKey, 'ta')
  assert.equal(route.senderTenantKey, 'ts')
})

test('identityOf：共享群会话返回会话主人，与本轮发送人无关', () => {
  const agent = {}
  const bridge = fakeBridge(agent, 'chat', KEY, new Map([[KEY, { sessionId: 's1', cwd: '', owner: OWNER_A }]]))
  start(bridge, turnOf('u_b', 'group'))
  assert.deepEqual(bridge.identityOf(agent), {
    userId: 'u_a',
    openId: 'ou_u_a',
    unionId: 'on_u_a',
    senderName: '张三',
    chatId: KEY,
    chatType: 'group',
    sessionId: 's1',
    speakerUserId: 'u_b',
    speakerOpenId: 'ou_u_b',
  })
})

test('shared group session exposes the current speaker separately from the owner', () => {
  const agent = {}
  const bridge = fakeBridge(agent, 'chat', KEY, new Map([[KEY, { sessionId: 's1', cwd: '', owner: OWNER_A }]]))
  start(bridge, turnOf('u_b', 'group'))
  const identity = bridge.identityOf(agent)
  // 会话主人字段保持一期语义（MCP _meta），发言人另列
  assert.equal(identity.userId, 'u_a')
  assert.equal(identity.openId, 'ou_u_a')
  assert.equal(identity.speakerUserId, 'u_b')
  assert.equal(identity.speakerOpenId, 'ou_u_b')
  // 首帧定型后仍是同一发言人
  bridge.trace = () => {}
  bridge.cardFor = () => undefined
  bridge.scheduleWatches = new Map()
  bridge.cards = new Map()
  bridge.onFrame(KEY, { type: 'start', turn: 1, step: 0, attemptId: 'a1' })
  assert.equal(bridge.identityOf(agent).speakerOpenId, 'ou_u_b')
  // 唤醒轮（子agent 回传）没有发言人：不冒用上一轮发起人，也不冒用会话主人
  bridge.armTurn(KEY, 2)
  bridge.onFrame(KEY, { type: 'start', turn: 2, step: 0, attemptId: 'a2' })
  const wake = bridge.identityOf(agent)
  assert.equal(wake.userId, 'u_a')
  assert.equal(wake.speakerUserId, '')
  assert.equal(wake.speakerOpenId, '')
})

test('identityOf：主群与话题合并后仍固定使用会话主人', () => {
  const mergedKey = 'chat:v2:oc_g'
  const agent = {}
  const bridge = fakeBridge(agent, 'chat', mergedKey, new Map([[mergedKey, { sessionId: 's1', cwd: '', owner: OWNER_A }]]))
  start(bridge, turnOf('u_b', 'group', mergedKey, 't1'))
  const identity = bridge.identityOf(agent)
  assert.equal(identity.userId, 'u_a')
  assert.equal(identity.openId, 'ou_u_a')
  assert.equal(identity.chatId, 'oc_g')
  assert.equal(identity.sessionId, 's1')
})

test('identityOf：共享群会话条目无主人 -> 空身份', () => {
  const empty = { userId: '', openId: '', unionId: '', name: '' }
  for (const entries of [new Map([[KEY, { sessionId: 's1', cwd: '', owner: empty }]]), new Map()]) {
    const agent = {}
    const bridge = fakeBridge(agent, 'chat', KEY, entries)
    start(bridge, turnOf('u_b', 'group'))
    const identity = bridge.identityOf(agent)
    assert.equal(identity.userId, '')
    assert.equal(identity.openId, '')
    assert.equal(identity.chatId, KEY)
  }
})

test('identityOf：映射行被淘汰后，活会话仍按记住的主人', () => {
  const agent = {}
  const bridge = fakeBridge(agent, 'chat', KEY, new Map())
  bridge.agents.ownerOf = (key) => (key === KEY ? OWNER_A : undefined)
  start(bridge, turnOf('u_b', 'group'))
  assert.equal(bridge.identityOf(agent).userId, 'u_a')
  assert.equal(bridge.identityOf(agent).senderName, '张三')
})

test('identityOf：主人只有 open_id', () => {
  const agent = {}
  const owner = { userId: '', openId: 'ou_x', unionId: '', name: '' }
  const bridge = fakeBridge(agent, 'chat', KEY, new Map([[KEY, { sessionId: 's1', cwd: '', owner }]]))
  start(bridge, turnOf('u_b', 'group'))
  const identity = bridge.identityOf(agent)
  assert.equal(identity.userId, '')
  assert.equal(identity.openId, 'ou_x')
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

test('identityOf: a turn without chat_type is reported as group, never p2p', () => {
  const agent = {}
  const bridge = fakeBridge(agent, 'user')
  start(bridge, turnOf('u_a', ''))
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

function resettable(bridge) {
  bridge.questions = { cancel() {} }
  bridge.cards = new Map()
  bridge.liveCards = new Set()
  bridge.settleReactions = () => {}
  bridge.agents.destroy = async () => {}
  return bridge
}

test('newSession 后下一次新建会话的主人是执行者', async () => {
  const bridge = resettable(fakeBridge({}, 'chat'))
  bridge.resolveSenderName = async (openId) => (openId === 'ou_b' ? '李四' : '')
  await bridge.newSession(KEY, { senderUserId: 'u_b', senderOpenId: 'ou_b', senderUnionId: 'on_b' })
  assert.deepEqual(bridge.pendingOwners.get(KEY), { userId: 'u_b', openId: 'ou_b', unionId: 'on_b', name: '李四' })
})

test('setWorkdir 保留主人', async () => {
  const bridge = fakeBridge({}, 'chat', KEY, new Map([[KEY, { sessionId: 's1', cwd: '/a', owner: OWNER_A }]]))
  await bridge.setWorkdir(KEY, '/b')
  assert.equal(bridge.store.sets.length, 1)
  assert.equal(bridge.store.sets[0][1].cwd, '/b')
  assert.deepEqual(bridge.store.sets[0][1].owner, OWNER_A)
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

function eventBridge(scope, separateThreadSessions = true) {
  const bridge = Object.create(FeishuBridge.prototype)
  const keys = []
  const warns = []
  bridge.config = { groupSessionScope: scope, separateThreadSessions, requireMentionInGroup: false }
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

test('onEvent：chat 且合并话题时，所有主群与话题消息共用一个新版键', () => {
  const bridge = eventBridge('chat', false)
  bridge.onEvent(groupEvent('ou_a'))
  bridge.onEvent(groupEvent('ou_b', { thread_id: 't1' }))
  bridge.onEvent(groupEvent('ou_a', { thread_id: 't2' }))
  assert.deepEqual(bridge.keys, ['chat:v2:oc_g', 'chat:v2:oc_g', 'chat:v2:oc_g'])
})

test('onEvent：user 且合并话题时，每个人在主群与话题复用自己的新版键', () => {
  const bridge = eventBridge('user', false)
  bridge.onEvent(groupEvent('ou_a'))
  bridge.onEvent(groupEvent('ou_a', { thread_id: 't1' }))
  bridge.onEvent(groupEvent('ou_b', { thread_id: 't1' }))
  assert.deepEqual(bridge.keys, ['chat:v2:oc_g:u:ou_a', 'chat:v2:oc_g:u:ou_a', 'chat:v2:oc_g:u:ou_b'])
})

test('onEvent：scope=user 且群消息没有发送人 open_id -> 丢弃并记 warn，不回落共享键', () => {
  for (const separateThreadSessions of [true, false]) {
    const bridge = eventBridge('user', separateThreadSessions)
    bridge.onEvent(groupEvent(''))
    assert.deepEqual(bridge.keys, [])
    assert.equal(bridge.warns.length, 1)
  }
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

function processable(bridge, resolved) {
  bridge.api = { chatName: async () => '' }
  bridge.isAllowed = () => true
  bridge.questions = { cancel() {}, pendingFor: () => false }
  bridge.resolveSenderName = async (openId) => 'name-' + openId
  bridge.withQuotedMessage = async (message) => message.text
  bridge.ctx = { get: () => undefined }
  bridge.trace = () => {}
  bridge.armTurn = () => {}
  bridge.cardFor = () => undefined
  bridge.expectReaction = () => {}
  bridge.log = { debug() {}, info() {}, warn() {}, error() {} }
  bridge.agents.resolve = async (key, owner) => {
    resolved.push([key, owner])
    return { session: { id: 's1' }, followup() {} }
  }
  return bridge
}

function groupMessage(userId) {
  return {
    chatId: KEY, chatType: 'group', messageId: 'om_' + userId, threadId: '', text: 'hello',
    senderOpenId: 'ou_' + userId, senderUserId: userId, senderUnionId: 'on_' + userId,
  }
}

test('process：无待定主人时把发送人作为主人传给 resolve', async () => {
  const resolved = []
  const bridge = processable(fakeBridge({}, 'chat'), resolved)
  await bridge.process(groupMessage('u_c'), KEY)
  assert.deepEqual(resolved, [[KEY, { userId: 'u_c', openId: 'ou_u_c', unionId: 'on_u_c', name: 'name-ou_u_c' }]])
})

test('process：有待定主人时优先用它，用后清掉', async () => {
  const resolved = []
  const bridge = processable(fakeBridge({}, 'chat'), resolved)
  const pending = { userId: 'u_b', openId: 'ou_b', unionId: 'on_b', name: '李四' }
  bridge.pendingOwners.set(KEY, pending)
  await bridge.process(groupMessage('u_c'), KEY)
  assert.deepEqual(resolved, [[KEY, pending]])
  assert.equal(bridge.pendingOwners.has(KEY), false)
})

test('姓名查询缺少应用权限时提示正确权限，缓存期间不重复告警', async () => {
  const warnings = []
  const bridge = Object.assign(Object.create(FeishuBridge.prototype), {
    config: { resolveSenderName: true },
    names: new Map(),
    api: { async userName() { throw Object.assign(new Error('Access denied'), { code: 99991672 }) } },
    log: { warn: (...args) => warnings.push(args) },
  })
  assert.equal(await bridge.resolveSenderName('ou_test'), '')
  assert.equal(await bridge.resolveSenderName('ou_test'), '')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0][0], /contact:contact\.base:readonly/)
  assert.deepEqual(warnings[0][1], { code: 99991672 })
})
