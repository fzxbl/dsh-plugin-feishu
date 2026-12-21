import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FeishuBridge } from '../lib/bridge.js'
import { resolveConfig } from '../lib/config.js'
import { normalizeEvent } from '../lib/inbound.js'
import { withGroupHistory } from '../lib/group-history.js'
import { ReplyCard } from '../lib/reply-card.js'

const log = { debug() {}, info() {}, warn() {}, error() {} }
const ts = 1700000000456
function incoming(chatType = 'group', mentioned = true) {
  return normalizeEvent({
    message: {
      message_id: 'om_question', chat_id: 'oc_group', chat_type: chatType, create_time: String(ts),
      message_type: 'text', content: JSON.stringify({ text: '请总结' }),
      mentions: mentioned ? [{ id: { open_id: 'ou_self' } }] : [],
    },
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_asker' } },
  }, { botOpenId: 'ou_self', requireMentionInGroup: false })
}

function item(text, ms, type = 'user', extra = {}) {
  return {
    message_id: 'om_' + text, chat_id: 'oc_group', create_time: String(ts + ms),
    sender: { id: type + '_42', sender_type: type }, msg_type: 'text', body: { content: JSON.stringify({ text }) }, ...extra,
  }
}

function harness(config = {}) {
  const bridge = new FeishuBridge({
    log, ctx: {}, config: resolveConfig({
      appId: 'cli_test', appSecret: 'test', statePath: join(tmpdir(), 'test-history.json'),
      resolveSenderName: false, ...config,
    }, {}),
  })
  const calls = []
  const prompts = []
  bridge.api.token = async () => 'dummy'
  bridge.api.fetch = async (url, init) => {
    calls.push({ url: new URL(url), body: init.body && JSON.parse(init.body) })
    if (init.method === 'GET') return Response.json({ code: 0, data: { items: [item('先前', -5)] } })
    return Response.json({ code: 0, data: { message_id: 'om_result', card_id: 'card_1' } })
  }
  bridge.agents.resolve = async () => ({ session: { id: 'session' }, followup: msg => prompts.push(msg.content[0].text) })
  bridge.reactions.settle = async () => {}
  return { bridge, calls, prompts }
}

function step(bridge, step, text, reason = 'stop', kind = 'committed') {
  const frame = data => bridge.onFrame('key', { attemptId: 'att-' + step, ...data })
  frame({ type: 'start', step, turn: 1 })
  frame({ type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '思考内容' } })
  frame({ type: 'chunk', chunk: { type: 'text-delta', index: 1, text } })
  frame({ type: 'chunk', chunk: { type: 'finish', reason: { type: reason } } })
  frame({ type: 'end', outcome: { kind } })
}

test('history pages backward, filters by trigger and speaker, and orders useful text oldest first', async () => {
  const card = { body: { elements: [
    { element_id: 'progress', tag: 'markdown', content: '不要收录' },
    { element_id: 'content', tag: 'markdown', content: '机器人回答' },
  ] } }
  const pages = [
    { items: [
      item('之后', 1), item('同毫秒稍后', 0), item('question', 0), item('同毫秒稍早', 0), item('已撤回', -1, 'user', { deleted: true }),
      item('机器人', -2, 'app', { msg_type: 'interactive', body: { content: JSON.stringify(card) } }),
      item('其他群', -3, 'user', { chat_id: 'oc_other' }), item('同毫秒稍早', -4),
    ], has_more: true, page_token: 'next' },
    { items: [item('更早', -5), item('最早', -6), item('不应出现', -7)] },
  ]
  for (const includeBotMessages of [true, false]) {
    const api = { listMessages: async (chat, time, count, token) => pages[token ? 1 : 0] }
    const text = await withGroupHistory(api, { groupHistoryCount: 3, includeBotMessages }, incoming(), '请总结', log)
    const rows = JSON.parse(text.split('\n')[1])
    assert.deepEqual(rows.map(r => r.text), includeBotMessages ? ['更早', '机器人回答', '同毫秒稍早'] : ['最早', '更早', '同毫秒稍早'])
    assert.equal(rows[1].sender, includeBotMessages ? 'bot' : 'user')
    assert.ok(text.endsWith('[当前提问]\n请总结'))
  }
})

test('no history for private, non-mention or disabled, and permission denial preserves original prompt', async () => {
  let requested = 0
  const api = { listMessages: async () => { requested++; throw Object.assign(new Error('denied'), { code: 99991672 }) } }
  for (const [message, groupHistoryCount] of [[incoming('p2p'), 3], [incoming('group', false), 3], [incoming(), 0]]) {
    assert.equal(await withGroupHistory(api, { groupHistoryCount }, message, '原文', log), '原文')
  }
  assert.equal(requested, 0)
  assert.equal(await withGroupHistory(api, { groupHistoryCount: 3 }, incoming(), '原文', log), '原文')
  assert.equal(requested, 1)
})

for (const groupReplyMode of ['quote', 'thread']) {
  test(groupReplyMode + ' uses the original question and sends only the committed answer at idle', async () => {
    const { bridge, calls, prompts } = harness({ groupReplyMode, groupHistoryCount: 5, showReasoning: true, replyBodyMode: 'live' })
    await bridge.process(incoming(), 'key')
    assert.equal(calls.length, 1)
    const url = calls[0].url
    assert.equal(url.pathname, '/open-apis/im/v1/messages')
    assert.equal(url.searchParams.get('end_time'), '1700000001')
    assert.equal(url.searchParams.get('container_id'), 'oc_group')
    assert.equal(url.searchParams.get('sort_type'), 'ByCreateTimeDesc')
    assert.match(prompts[0], /先前/)
    assert.ok(prompts[0].endsWith('请总结'))
    step(bridge, 0, '中间旁白', 'tool-calls')
    bridge.cards.get('key').trackToolCall({ name: 'bash', callId: 'test' })
    step(bridge, 1, '废稿', 'stop', 'abandoned')
    step(bridge, 2, '最终答案')
    await setImmediate()
    assert.equal(calls.length, 1)
    bridge.onIdle('key')
    await setImmediate()
    assert.equal(calls.length, 2)
    const { body, url: target } = calls[1]
    assert.equal(target.pathname, '/open-apis/im/v1/messages/om_question/reply')
    assert.equal(body.reply_in_thread, groupReplyMode === 'thread')
    const elements = JSON.parse(body.content).body.elements
    assert.deepEqual(elements.map(e => e.content), groupReplyMode === 'thread' ? ['最终答案'] : ['<at id=ou_asker></at>', '最终答案'])
    assert.doesNotMatch(body.content, /思考内容|废稿|旁白|bash|执行过程/)
  })
}

test('no tool preambles on empty final step, private replies remain unthreaded', async () => {
  const { bridge, calls } = harness({ groupReplyMode: 'thread', groupHistoryCount: 3 })
  await bridge.process(incoming('p2p'), 'key')
  step(bridge, 0, '中间旁白', 'tool-calls')
  step(bridge, 1, '')
  bridge.onIdle('key')
  await setImmediate()
  assert.equal(calls.length, 0)
  await bridge.process(incoming('p2p'), 'key')
  step(bridge, 0, '单聊')
  bridge.onIdle('key')
  await setImmediate()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.receive_id, 'oc_group')
  assert.doesNotMatch(calls[0].body.content, /<at /)
})

test('streaming mode uses CardKit, retains the mention on updates, and uses message reply', async () => {
  const { bridge, calls } = harness({ finalOnly: false })
  await bridge.process(incoming(), 'key')
  const card = bridge.cards.get('key')
  await card.start()
  assert.match(calls[0].body.data, /<at id=ou_asker>/)
  assert.equal(calls[1].url.pathname, '/open-apis/im/v1/messages/om_question/reply')
  assert.equal(calls[1].body.reply_in_thread, false)
  step(bridge, 0, '完成')
  await card.finish()
  assert.match(calls.at(-1).body.card.data, /<at id=ou_asker>/)
})

test('plain text fallback follows group reply routing when a card is rejected', async () => {
  const { bridge, calls } = harness()
  bridge.api.sendInteractive = async () => { throw new Error('rejected') }
  await bridge.process(incoming(), 'key')
  step(bridge, 0, '完成')
  await bridge.cards.get('key').finish()
  assert.equal(calls[0].url.pathname, '/open-apis/im/v1/messages/om_question/reply')
  assert.equal(JSON.parse(calls[0].body.content).text, '<at user_id="ou_asker"></at> 完成')
})

test('final-only failure never exposes a draft', async () => {
  let sent
  const card = new ReplyCard({ finalOnly: true, log, api: { sendInteractive: async (_, card) => { sent = card } } })
  card.onFrame({ type: 'start', step: 0, turn: 1 })
  card.onFrame({ type: 'chunk', chunk: { type: 'text-delta', text: 'draft' } })
  await card.finish({ status: 'failed', note: '失败' })
  assert.equal(sent.body.elements[0].content, '失败')
})

test('only busy agents with steering enabled and available receive a steer', async () => {
  for (const [mode, status, capable, expected] of [
    ['steer', 'running', true, 'steer'], ['steer', 'idle', true, 'queue'],
    ['steer', 'running', false, 'queue'], [undefined, 'running', true, 'queue'],
  ]) {
    const { bridge } = harness({ busyMessageMode: mode })
    const seen = []
    bridge.agents.resolve = async () => ({ status, session: { id: 'session' },
      followup: () => seen.push('queue'), steer: capable ? () => seen.push('steer') : undefined })
    await bridge.process(incoming('p2p'), 'key')
    assert.deepEqual(seen, [expected])
  }
})

test('Web proof is private, single-use and does not create a turn or answer a pending question', async () => {
  const { bridge, prompts } = harness({})
  bridge.store.personalSessions = async () => []
  const replies = []
  bridge.api.sendText = async (_chat, reply) => replies.push(reply)
  const send = type => bridge.process({ ...incoming(type), text: '/web' }, 'oc_group')
  await send('group')
  assert.doesNotMatch(replies[0], /[a-zA-Z0-9_-]{22}/)
  await send('p2p')
  const code = replies[1].split('\n')[1]
  assert.match(code, /^[\w-]{22}$/)
  assert.deepEqual(bridge.webSessions.redeem(code), { chatId: 'oc_group', openId: 'ou_asker' })
  assert.equal(bridge.webSessions.redeem(code), undefined)
  assert.equal(bridge.turns.size, 0)
  assert.equal(prompts.length, 0)
})

test('a prompt sent from Web cannot be claimed by an inbound Feishu message, question or subagent', async t => {
  const { bridge, prompts } = harness({})
  const active = Symbol.for('dsh.feishu.webTurnActive')
  globalThis[active] = id => id === 'web-1'
  t.after(() => { delete globalThis[active] })
  const agent = { session: { id: 'web-1' } }
  bridge.store.get = () => ({ sessionId: agent.session.id })
  bridge.agents.live.set('key', { agent, sessionId: 'web-1' })
  bridge.turns.set('key', { chatId: 'oc_group' })
  bridge.api.sendText = async () => {}
  await bridge.process(incoming('p2p'), 'key')
  bridge.onClaimed('key', { agent, turn: 2, message: { source: { kind: 'subagent-settled' } } })
  assert.equal(bridge.turnOf(agent), undefined)
  assert.equal(bridge.expectTurn.size, 0)
  assert.deepEqual(prompts, [])
})
