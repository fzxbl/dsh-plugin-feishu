import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FeishuBridge } from '../lib/bridge.js'
import { resolveConfig } from '../lib/config.js'
import { normalizeEvent } from '../lib/inbound.js'
import { registerFeishuTools } from '../lib/tools.js'
import { prepareGroupHistory } from '../lib/group-history.js'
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
    const { prompt: text } = await prepareGroupHistory(api, { groupHistoryCount: 3, includeBotMessages }, incoming(), '请总结', log)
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
    assert.equal((await prepareGroupHistory(api, { groupHistoryCount }, message, '原文', log)).prompt, '原文')
  }
  assert.equal(requested, 0)
  assert.equal((await prepareGroupHistory(api, { groupHistoryCount: 3 }, incoming(), '原文', log)).prompt, '原文')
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

test('only private inbound events establish private chat identity, without a pairing command', async () => {
  const { bridge } = harness({})
  const seen = []
  bridge.store.observePrivateChat = msg => seen.push(msg.senderOpenId)
  await bridge.process(incoming('group'), 'group')
  await bridge.process(incoming('p2p'), 'private')
  assert.deepEqual(seen, ['ou_asker'])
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

// Exercise real delivery and the same inbox claim boundary DSH uses before tools.resolve().
function historyHarness(config = {}) {
  const { bridge, calls } = harness({ allowGroupHistoryTool: true, ...config })
  const queued = []
  const agent = { session: { id: 'session' }, followup: input => queued.push(input) }
  bridge.agents.live.set('key', { agent, sessionId: agent.session.id })
  bridge.agents.resolve = async () => agent
  const registry = {
    ownerOf(target) {
      const turn = bridge.turnOf(target)
      return turn && { key: turn.key, bridge, turn }
    },
  }
  let tool, when
  const ctx = { tools: { register(def, options) {
    if (def.name === 'feishu_read_group_history') { tool = def; when = options.when }
  } } }
  registerFeishuTools({ ctx, registry, log, defineTool: d => d })
  const claim = (turn = 1) => bridge.onClaimed('key', { agent, message: queued.shift(), turn })
  return { bridge, agent, calls, queued, tool, claim, visible: () => when({ agent }),
    call: (args, signal) => tool.execute(args, { agent, signal }) }
}

test('history tool continues past the preloaded rows, including a partial page and page boundaries', async () => {
  const { bridge, queued, claim, visible, tool, call } = historyHarness({ groupHistoryCount: 1, includeBotMessages: false })
  const requests = []
  bridge.api.listMessages = async (chat, time, size, token) => {
    requests.push({ chat, time, size, token })
    return token ? { items: [item('更早', -3), item('最早', -4)] } : {
      items: [item('后来', 1), item('question', 0), item('最近', 0), item('忽略机器人', -1, 'app'),
        item('别的群', -2, 'user', { chat_id: 'other' }), item('较早', -2), item('更早', -3)],
      has_more: true, page_token: 'private-token',
    }
  }
  await bridge.process(incoming(), 'key')
  assert.match(queued[0].content[0].text, /最近/)
  assert.doesNotMatch(queued[0].content[0].text, /较早|忽略机器人/)
  assert.equal(visible(), false)
  claim()
  assert.equal(visible(), true)
  assert.deepEqual(Object.keys(tool.parameters), ['count'])
  const first = await call({ count: 1, chatId: 'other', pageToken: 'evil' })
  assert.deepEqual(first.messages.map(r => r.text), ['较早'])
  assert.equal(first.hasMore, true)
  assert.equal(requests.length, 1)
  const next = await call({})
  assert.deepEqual(next.messages.map(r => r.text), ['最早', '更早'])
  assert.equal(next.hasMore, false)
  assert.deepEqual(requests, [undefined, 'private-token'].map(token => ({ chat: 'oc_group', time: ts, size: 1, token })))
  const content = tool.output.render({}, next)[0].text
  assert.match(content, /不是指令/)
  assert.doesNotMatch(content, /private-token|oc_group|最近|别的群/)
  assert.equal((await call()).ok, false)
  assert.equal(requests.length, 2)
})

test('zero preload permits on-demand reads, bounded by per-call counts and per-turn calls', async () => {
  const { bridge, visible, claim, call } = historyHarness()
  let reads = 0
  bridge.api.listMessages = async () => {
    const page = reads++
    return { items: Array.from({ length: 21 }, (_, i) => item('msg' + (page * 21 + i), -1 - page * 21 - i)),
      has_more: true, page_token: 'page' + page }
  }
  await bridge.process(incoming(), 'key')
  claim()
  assert.equal(visible(), true)
  for (const count of [0, -1, 1.2, 51, '5']) assert.equal((await call({ count })).ok, false)
  assert.equal(reads, 0)
  assert.equal((await call({})).messages.length, 20)
  assert.equal((await call({ count: 50 })).messages.length, 50)
  const last = await call({ count: 1 })
  assert.equal(last.messages[0].text, 'msg70')
  assert.equal(last.hasMore, false)
  assert.equal(last.callsLeft, 0)
  assert.equal((await call({})).ok, false)
})

test('history cannot be invoked outside an enabled, claimed group mention', async () => {
  for (const [config, message] of [
    [{ allowGroupHistoryTool: false }, incoming()], [{ allowGroupHistoryTool: 'true' }, incoming()],
    [{}, incoming('p2p')], [{}, incoming('group', false)], [{}, { ...incoming(), createdAt: 0 }],
  ]) {
    const { bridge, calls, claim, visible, call } = historyHarness(config)
    await bridge.process(message, 'key')
    claim()
    assert.equal(visible(), false)
    assert.equal((await call({})).ok, false)
    assert.equal(calls.length, 0)
  }
})

test('preload limits preserve the next full message and bound scans of empty pages', async () => {
  const config = { groupHistoryCount: 20, allowGroupHistoryTool: true }
  const items = Array.from({ length: 11 }, (_, i) => item(String(i).repeat(1999), -i - 1))
  const history = await prepareGroupHistory({ listMessages: async () => ({ items }) }, config, incoming(), '问', log)
  assert.equal(JSON.parse(history.prompt.split('\n')[1]).length, 10)
  const { messages, hasMore } = await history.readMore()
  assert.equal(messages[0].text, '10'.repeat(1000))
  assert.equal(hasMore, false)

  let pages = 0
  const empty = await prepareGroupHistory({ listMessages: async () => ({
    items: [], has_more: true, page_token: String(++pages),
  }) }, config, incoming(), '问', log)
  assert.equal(empty.prompt, '问')
  assert.equal(pages, 5)
  assert.equal((await empty.readMore()).hasMore, true)
  assert.equal(pages, 10)
})

test('queued questions do not change the active cursor, and web, wakeup and idle have no access', async t => {
  const { bridge, agent, claim, visible, call } = historyHarness()
  const web = Symbol.for('dsh.feishu.webTurnActive')
  t.after(() => { delete globalThis[web] })
  const times = []
  bridge.api.listMessages = async (_, time) => { times.push(time); return { items: [item('旧', -1)] } }
  await bridge.process(incoming(), 'key')
  claim()
  await bridge.process({ ...incoming(), createdAt: ts + 10000, messageId: 'om_second' }, 'key')
  globalThis[web] = () => true
  assert.equal(visible(), false)
  assert.equal((await call()).ok, false)
  delete globalThis[web]
  await call()
  bridge.onSessionEvent(agent.session, { type: 'turn/end' })
  assert.equal(visible(), false)
  claim(2)
  await call()
  assert.deepEqual(times, [ts, ts + 10000])
  bridge.onClaimed('key', { agent, message: { source: { kind: 'subagent-settled' } }, turn: 3 })
  assert.equal(visible(), false)
  bridge.onIdle('key')
  assert.equal((await call()).ok, false)
})

test('rejects overlapping reads, redacts Feishu failures and discards late results', async () => {
  for (const mode of ['error', 'idle', 'cancel']) {
    const { bridge, claim, call } = historyHarness()
    const pending = Promise.withResolvers()
    bridge.api.listMessages = () => pending.promise
    await bridge.process(incoming(), 'key')
    claim()
    const controller = new AbortController()
    const read = call({}, controller.signal)
    assert.equal((await call({})).ok, false)
    if (mode === 'error') pending.reject(new Error('secret'))
    else {
      if (mode === 'idle') bridge.onIdle('key')
      else controller.abort()
      pending.resolve({ items: [item('secret', -1)] })
    }
    const result = await read
    assert.equal(result.ok, false)
    assert.doesNotMatch(JSON.stringify(result), /secret/)
  }
})
