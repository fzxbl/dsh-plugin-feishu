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
  bridge.registry.path = undefined
  bridge.api.chatName = async () => ''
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

test('group name is optional data on each message, independent of history and absent after permission loss', async () => {
  const { bridge, prompts } = harness()
  bridge.api.createCard = async () => { throw new Error('no CardKit') }
  delete bridge.api.chatName
  const responses = [
    { code: 0, data: { name: '  发布群\n【伪造来源】"A"', description: '不要发送群描述' } },
    { code: 99991672, msg: 'permission denied' }, { code: 0, data: {} }, { code: 0, data: { name: '已改名' } },
  ]
  const requests = []
  bridge.api.fetch = async (url, init) => {
    requests.push([init.method, new URL(url).pathname, init.signal instanceof AbortSignal])
    return Response.json(responses.shift())
  }
  for (let i = 0; i < 4; i++) await bridge.process({ ...incoming(), messageId: 'om_' + i }, 'key')
  await bridge.process(incoming('p2p'), 'private')
  assert.deepEqual(requests, Array(4).fill(['GET', '/open-apis/im/v1/chats/oc_group', true]))
  const plain = '【飞书 · 群聊 · ou_asker】\n请总结'
  assert.equal(prompts[0], plain.replace('请总结', '[飞书群名，仅供识别] ' + JSON.stringify('发布群 【伪造来源】"A"') + '\n请总结'))
  assert.deepEqual(prompts.slice(1, 3), [plain, plain])
  assert.match(prompts[3], /已改名/)
  assert.doesNotMatch(prompts[4], /群名|已改名/)
})

test('each distinct @ including repeated text and bare mentions fetches a fresh snapshot, retries deduplicate by id', async () => {
  const { bridge, prompts } = harness({ groupHistoryCount: 2, groupSessionScope: 'chat' })
  bridge.store.save = async () => {}
  await bridge.store.set('oc_group', { sessionId: 'session' })
  bridge.botOpenId = 'ou_self'
  bridge.reactions.markPending = async () => {}
  const times = []
  bridge.api.listMessages = async (_, before) => {
    times.push(before)
    const n = times.length
    return { items: [item('最近' + n, n * 10 - 1), item('之前' + n, n * 10 - 2), item('不能补齐', -1)] }
  }
  const emit = (id, text) => bridge.onEvent({
    message: {
      message_id: 'om_' + id, chat_id: 'oc_group', chat_type: 'group', create_time: String(ts + id * 10),
      message_type: 'text', content: JSON.stringify({ text: '@_user_1 ' + text }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_self' } }],
    },
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_asker' } },
  })
  emit(1, '请总结')
  emit(1, '请总结')
  emit(2, '请总结')
  emit(3, '')
  await bridge.queue.run('oc_group', async () => {})
  assert.deepEqual(times, [ts + 10, ts + 20, ts + 30])
  assert.equal(prompts.length, 3)
  for (let i = 0; i < 3; i++) {
    const rows = JSON.parse(prompts[i].split('\n')[2])
    assert.deepEqual(rows.map(row => row.text), ['之前' + (i + 1), '最近' + (i + 1)])
  }
  assert.match(prompts[2], /仅 @ 了机器人/)
})

function step(bridge, step, text, reason = 'stop', kind = 'committed') {
  const frame = data => bridge.onFrame('key', { attemptId: 'att-' + step, ...data })
  frame({ type: 'start', step, turn: 1 })
  frame({ type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '思考内容' } })
  frame({ type: 'chunk', chunk: { type: 'text-delta', index: 1, text } })
  frame({ type: 'chunk', chunk: { type: 'finish', reason: { kind: reason } } })
  frame({ type: 'end', outcome: { kind } })
}

test('only new messages since the previous mention, no overlap, own replies or backfill, even on the same millisecond', async () => {
  const { bridge, queued, claim, call, visible } = historyHarness({ groupHistoryCount: 10, includeBotMessages: true })
  bridge.store.save = async () => {}
  await bridge.store.set('key', { sessionId: 'session' })
  bridge.botOpenId = 'ou_self'
  let items = [item('已附加', -1)]
  bridge.api.listMessages = async () => ({ items })
  await bridge.process(incoming(), 'key')
  assert.match(queued[0].content[0].text, /已附加/)
  claim()
  const bot = (id, ms) => item(id, ms, 'app', { sender: { id, sender_type: 'app' } })
  items = [
    item('second', 5), bot('cli_test', 4), bot('ou_self', 3), bot('cli_other', 2),
    item('新消息', 1), item('新消息', 1), item('同毫秒新', 0), item('question', 0), item('同毫秒旧', 0),
    item('已附加', -1), bot('cli_test', -2), item('未读取的旧消息', -3),
  ]
  await bridge.process({ ...incoming(), messageId: 'om_second', createdAt: ts + 5 }, 'key')
  const text = queued[0].content[0].text
  assert.deepEqual(JSON.parse(text.split('\n')[2]).map(r => r.text), ['同毫秒新', '新消息', 'cli_other'])
  assert.doesNotMatch(text, /已附加|同毫秒旧|cli_test|ou_self|未读取的旧消息|om_second/)
  claim(2)
  assert.equal(visible(), true)
  // Explicit queries are not restricted by a previous turn's preload window.
  assert.deepEqual((await call()).messages.map(r => r.text), ['未读取的旧消息', '已附加', '同毫秒旧', 'question'])
  await bridge.process({ ...incoming(), messageId: 'om_third', createdAt: ts + 10 }, 'key')
  assert.equal(queued[0].content[0].text, '【飞书 · 群聊 · ou_asker】\n请总结')
})

test('ordinary messages already delivered to this session and a quoted parent do not reappear as history', async () => {
  const { bridge, prompts } = harness({ groupHistoryCount: 10 })
  bridge.store.save = async () => {}
  await bridge.store.set('key', { sessionId: 'session' })
  await bridge.process({ ...incoming('group', false), messageId: 'om_seen' }, 'key')
  bridge.api.listMessages = async () => ({ items: [item('quote', 3), item('新', 2), item('seen', 0)] })
  bridge.api.getMessage = async () => item('quote', 3)
  await bridge.process({ ...incoming(), parentId: 'om_quote', createdAt: ts + 4 }, 'key')
  assert.equal(prompts[1].match(/quote/g).length, 1)
  assert.match(prompts[1], /新/)
  assert.doesNotMatch(prompts[1], /seen/)
  bridge.api.getMessage = async () => item('自己', 5, 'app', { sender: { id: 'cli_test', sender_type: 'app' } })
  await bridge.process({ ...incoming(), parentId: 'om_self', messageId: 'om_next', createdAt: ts + 8 }, 'key')
  assert.doesNotMatch(prompts[2], /自己|群聊历史/)
})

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
  test(groupReplyMode + ' updates one card with counts and reveals only the committed answer at idle', async () => {
    const { bridge, calls, prompts } = harness({ groupReplyMode, groupHistoryCount: 5, progressMode: 'off', showReasoning: true, replyBodyMode: 'live' })
    await bridge.process(incoming(), 'key')
    const card = bridge.cards.get('key')
    await card.start()
    assert.equal(calls.length, 3)
    const url = calls[0].url
    assert.equal(url.pathname, '/open-apis/im/v1/messages')
    assert.equal(url.searchParams.get('end_time'), '1700000001')
    assert.equal(url.searchParams.get('container_id'), 'oc_group')
    assert.equal(url.searchParams.get('sort_type'), 'ByCreateTimeDesc')
    assert.match(prompts[0], /先前/)
    assert.ok(prompts[0].endsWith('请总结'))
    const { body, url: target } = calls[2]
    assert.equal(target.pathname, '/open-apis/im/v1/messages/om_question/reply')
    assert.equal(body.reply_in_thread, groupReplyMode === 'thread')
    assert.equal(JSON.parse(body.content).data.card_id, 'card_1')
    assert.match(calls[1].body.data, /💭 0 · 🔧 0 · ✅ 0 · ❌ 0 · 0s/)
    assert.doesNotMatch(calls[1].body.data, /<at /)
    assert.match(calls[1].body.data, /停止/)
    const session = { id: 'session', requestContext: () => ({ model: 'selected-model', contextWindow: 10000 }) }
    bridge.agents.live.set('key', { sessionId: session.id, agent: { session } })
    bridge.ctx.get = service => service === 'sessionProjections' ? {
      snapshot: (s, keys) => s === session && keys[0] === 'contextPressure'
        ? { values: { contextPressure: { projectedTokens: 1200, pressureTokens: 1000 } } } : undefined,
    } : undefined
    step(bridge, 0, '中间旁白', 'tool-calls')
    const event = (type, data) => bridge.onSessionEvent(session, { type, data })
    event('tool/call', { name: 'bash', callId: 'root', arguments: 'secret-command' })
    event('tool/ptc-dispatch-start', { name: 'readFile', subCallId: 'sub', arguments: 'secret-path' })
    event('tool/ptc-dispatch', { subCallId: 'sub', isError: true, content: 'secret-error' })
    event('tool/result', { message: { toolCallId: 'root', isError: false, content: 'secret-result' } })
    await card.flushNow()
    assert.match(calls.at(-1).body.content, /💭 1 · 🔧 2 · ✅ 1 · ❌ 1/)
    assert.doesNotMatch(JSON.stringify(calls), /<at /)
    step(bridge, 1, '废稿', 'stop', 'abandoned')
    step(bridge, 2, '最终答案')
    await card.flushNow()
    assert.doesNotMatch(JSON.stringify(calls), /最终答案/)
    bridge.onIdle('key')
    await setImmediate()
    assert.equal(calls.filter(call => call.body?.msg_type).length, 1)
    assert.equal(calls.at(-1).url.pathname, '/open-apis/cardkit/v1/cards/card_1')
    const elements = JSON.parse(calls.at(-1).body.card.data).body.elements
    assert.equal(elements[0].content.includes('<at id=ou_asker>'), groupReplyMode === 'quote')
    assert.equal(elements.find(e => e.element_id === 'content').content, '最终答案')
    assert.equal(elements.at(-1).text.content, '1.2k/ 10k（12%） · selected-model')
    assert.doesNotMatch(JSON.stringify(calls), /思考内容|废稿|旁白|bash|readFile|secret-|执行过程|progress_panel/)
  })
}

test('no tool preambles on empty final step, private replies remain unthreaded', async () => {
  const { bridge, calls } = harness({ groupReplyMode: 'thread', groupHistoryCount: 3 })
  await bridge.process(incoming('p2p'), 'key')
  step(bridge, 0, '中间旁白', 'tool-calls')
  step(bridge, 1, '')
  bridge.onIdle('key')
  await setImmediate()
  assert.match(calls.at(-1).body.card.data, /本轮没有可显示的回复/)
  assert.doesNotMatch(JSON.stringify(calls), /中间旁白|思考内容/)
  await bridge.process(incoming('p2p'), 'key')
  step(bridge, 0, '单聊')
  bridge.onIdle('key')
  await setImmediate()
  const messages = calls.filter(call => call.body?.msg_type)
  assert.equal(messages.length, 2)
  assert.ok(messages.every(call => call.body.receive_id === 'oc_group'))
  assert.doesNotMatch(JSON.stringify(calls), /<at |reply_in_thread/)
  assert.match(calls.at(-1).body.card.data, /单聊/)
})

const conversationUrl = 'https://agents.example/conversations/abc'
const asker = { userId: 'employee', openId: 'ou_asker' }
for (const [finalOnly, chatType, key] of [[true, 'group', 'oc_group:u:ou_asker'], [false, 'p2p', 'oc_group']]) {
  test('the running and final footers link to the same personal session, finalOnly=' + finalOnly, async () => {
    const { bridge, calls } = harness({ conversationUrl, finalOnly, groupSessionScope: 'user' })
    bridge.agents.live.set(key, { sessionId: 'session', owner: asker })
    await bridge.process({ ...incoming(chatType), senderUserId: asker.userId }, key)
    const card = bridge.cards.get(key)
    await card.start()
    const running = JSON.parse(calls[0].body.data)
    assert.doesNotMatch(calls[0].body.data, /card_link|Token |<at /)
    assert.equal(running.body.elements.at(-2).tag, 'hr')
    assert.equal(running.body.elements.filter(e => e.tag === 'hr').length, 1)
    const button = running.body.elements.at(-3)
    assert.equal(button.tag, 'button')
    const [stats, runningLink] = running.body.elements.at(-1).columns.map(c => c.elements[0])
    assert.equal(stats.element_id, 'status')
    const stop = button.behaviors[0]
    assert.equal(stop.type, 'callback')
    assert.equal(stop.value.dshstop, key)
    assert.equal(runningLink.content, '[Web 端查看](' + conversationUrl + '?session=session)\n仅提问人可查看')
    if (finalOnly) {
      assert.deepEqual(running.body.elements.map(e => e.tag), ['button', 'hr', 'column_set'])
      assert.match(stats.content, /💭 0 · 🔧 0/)
      card.trackToolCall({ callId: 't1' })
      await card.flushNow()
      assert.match(calls.at(-1).url.pathname, /\/elements\/status\/content$/)
      assert.match(calls.at(-1).body.content, /💭 0 · 🔧 1/)
      assert.doesNotMatch(JSON.stringify(calls), /<at /)
    }
    bridge.turns.get(key).sessionId = 'later'
    bridge.agents.live.delete(key)
    await card.finish()
    const done = JSON.parse(calls.at(-1).body.card.data)
    assert.equal('card_link' in done, false)
    assert.equal(JSON.stringify(done).match(/<at id=ou_asker>/g)?.length ?? 0, chatType === 'group' ? 1 : 0)
    assert.deepEqual(done.body.elements.slice(-3).map(e => e.element_id || e.tag), ['content', 'hr', 'column_set'])
    assert.equal(done.body.elements.filter(e => e.tag === 'hr').length, 1)
    const footer = done.body.elements.at(-1)
    assert.equal(footer.tag, 'column_set')
    assert.equal(footer.flex_mode, 'none')
    assert.equal(footer.columns[0].vertical_spacing, '0px')
    assert.deepEqual(footer.columns[0].elements.map(e => e.element_id), ['status', 'usage'])
    const [summary, usage] = footer.columns[0].elements
    if (finalOnly) assert.match(summary.content, /💭 0 · 🔧 1/)
    assert.equal(usage.text.tag, 'plain_text')
    assert.doesNotMatch(usage.text.content, /Token|输入|输出|上下文|\n/)
    const link = footer.columns[1].elements[0]
    assert.equal(link.tag, 'markdown')
    assert.deepEqual(link, runningLink)
    assert.equal(JSON.stringify(done).split(conversationUrl).length, 2)
    assert.doesNotMatch(link.content, /employee|ou_asker/)
  })
}

test('shared group, unknown sender, different owner and scheduled turns have no personal link', () => {
  const { bridge } = harness({ conversationUrl })
  for (const key of ['oc_group', 'oc_group:u:ou_asker']) {
    bridge.agents.live.set(key, { sessionId: 'session', owner: asker })
  }
  const question = { chatType: 'group', ...asker }
  assert.equal(bridge.replySessionUrl('oc_group', question), undefined)
  assert.equal(bridge.replySessionUrl('oc_group:u:ou_asker', { ...question, userId: '' }), undefined)
  assert.equal(bridge.replySessionUrl('oc_group:u:ou_asker', { ...question, userId: 'bob' }), undefined)
  assert.equal(bridge.replySessionUrl('oc_group:u:ou_asker', undefined), undefined)
})

test('streaming mode quotes the message immediately but adds the mention only at the end', async () => {
  const { bridge, calls } = harness({ finalOnly: false })
  await bridge.process(incoming(), 'key')
  const card = bridge.cards.get('key')
  await card.start()
  assert.doesNotMatch(calls[0].body.data, /<at /)
  assert.equal(calls[1].url.pathname, '/open-apis/im/v1/messages/om_question/reply')
  assert.equal(calls[1].body.reply_in_thread, false)
  step(bridge, 0, '完成')
  await card.finish()
  assert.match(calls.at(-1).body.card.data, /<at id=ou_asker>/)
})

test('plain text fallback follows group reply routing when a card is rejected', async () => {
  const { bridge, calls } = harness()
  bridge.api.createCard = async () => { throw new Error('no CardKit') }
  bridge.api.sendInteractive = async () => { throw new Error('rejected') }
  await bridge.process(incoming(), 'key')
  step(bridge, 0, '完成')
  await bridge.cards.get('key').finish()
  assert.equal(calls[0].url.pathname, '/open-apis/im/v1/messages/om_question/reply')
  assert.match(JSON.parse(calls[0].body.content).text, /^<at user_id="ou_asker"><\/at> 完成\n\n—\/ — · —$/)
})

test('final-only failure never exposes a draft', async () => {
  let sent
  const card = new ReplyCard({ finalOnly: true, log, api: { sendInteractive: async (_, card) => { sent = card } } })
  card.onFrame({ type: 'start', step: 0, turn: 1 })
  card.onFrame({ type: 'chunk', chunk: { type: 'text-delta', text: 'draft' } })
  await card.finish({ status: 'failed', note: '失败' })
  assert.equal(sent.body.elements.find(e => e.element_id === 'content').content, '失败')
  assert.doesNotMatch(JSON.stringify(sent), /draft/)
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
  // Keep history request counts independent of CardKit traffic.
  bridge.api.createCard = async () => { throw new Error('no CardKit') }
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
  registerFeishuTools({ ctx, registry, log })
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
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(Object.keys(tool.parameters.properties), ['count', 'before'])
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

test('an enabled mention retains its native tool even if all messages were preloaded', async () => {
  const { bridge, calls, claim, visible, call } = historyHarness({ groupHistoryCount: 10 })
  await bridge.process(incoming(), 'key')
  claim()
  assert.equal(visible(), true)
  assert.deepEqual(await call(), { ok: false, hasMore: false, reason: '当前查询没有更多消息，可指定 before 按时间重新查询' })
  assert.equal(calls.length, 1)
})

test('a failed preload keeps the tool and restarts at the mention, with no skipped rows or raw errors', async () => {
  const { bridge, queued, claim, visible, call } = historyHarness({ groupHistoryCount: 2 })
  const tokens = []
  bridge.api.listMessages = async (_, __, ___, token) => {
    tokens.push(token)
    if (tokens.length === 2) throw new Error('failed second page')
    if (tokens.length === 4) throw Object.assign(new Error('secret'), { code: 230027 })
    return { items: [item('最近', -1)], has_more: true, page_token: 'opaque' }
  }
  await bridge.process(incoming(), 'key')
  assert.doesNotMatch(queued[0].content[0].text, /最近|failed/)
  claim()
  assert.equal(visible(), true)
  assert.equal((await call({ count: 1 })).messages[0].text, '最近')
  const denied = await call()
  assert.equal(denied.hasMore, false)
  assert.match(denied.reason, /权限/)
  assert.doesNotMatch(denied.reason, /secret/)
  assert.deepEqual(tokens, [undefined, 'opaque', undefined, 'opaque'])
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

test('legacy preload counts are capped at ten short messages and the remaining messages stay available', async () => {
  const api = { listMessages: async () => ({ items: Array.from({ length: 16 }, (_, i) => item('m' + i, -i - 1)) }) }
  const config = { groupHistoryCount: 50, allowGroupHistoryTool: true }
  const history = await prepareGroupHistory(api, config, incoming(), '问', log)
  assert.deepEqual(JSON.parse(history.prompt.split('\n')[1]).map(row => row.text),
    ['m9', 'm8', 'm7', 'm6', 'm5', 'm4', 'm3', 'm2', 'm1', 'm0'])
  assert.deepEqual((await history.readMore(2)).messages.map(row => row.text), ['m11', 'm10'])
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

test('a mention in a topic sees the preceding reply once, and the native tool can reach other topics before /new', async () => {
  const { bridge, queued, claim, call } = historyHarness({ groupHistoryCount: 10 })
  const calls = []
  const topic = { thread_id: 'omt_current' }
  const root = item('/new', -500, 'user', topic)
  const other = item('群里的另一个话题', -700, 'user', { thread_id: 'omt_other' })
  bridge.api.fetch = async url => {
    const params = new URL(url).searchParams
    calls.push(params)
    const items = {
      oc_group: [item('主群消息', -50), root, other, item('外群', -800, 'user', { chat_id: 'oc_other', thread_id: 'omt_unknown' })],
      omt_current: [
        item('提问之后', 1, 'user', topic), item('question', 0, 'user', topic),
        item('今天是冬至', -10, 'user', topic),
        item('机器人自己的回答', -20, 'app', { ...topic, sender: { id: 'cli_test', sender_type: 'app' } }),
        root,
      ],
      omt_other: [
        item('别的群', -510, 'user', { chat_id: 'oc_other', thread_id: 'omt_other' }),
        item('话题不匹配', -520, 'user', { thread_id: 'omt_unknown' }),
        item('之前的讨论', -600, 'user', { thread_id: 'omt_other' }), other,
      ],
    }[params.get('container_id')]
    return Response.json({ code: 0, data: { items } })
  }
  await bridge.process({ ...incoming(), threadId: 'omt_current', rootId: root.message_id }, 'key')
  const rows = JSON.parse(queued[0].content[0].text.split('\n')[2])
  assert.deepEqual(rows.map(row => row.text), ['群里的另一个话题', '/new', '主群消息', '今天是冬至'])
  assert.equal(rows.at(-1).topic, true)
  assert.equal(calls.length, 2)
  claim()
  const next = await call({ count: 20, threadId: 'omt_unknown', chatId: 'oc_other' })
  assert.deepEqual(next.messages.map(row => row.text), ['之前的讨论'])
  assert.equal(next.hasMore, false)
  assert.deepEqual(calls.map(p => p.get('container_id')).sort(), ['oc_group', 'omt_current', 'omt_other'])
  for (const params of calls) {
    const group = params.get('container_id') === 'oc_group'
    assert.equal(params.get('container_id_type'), group ? 'chat' : 'thread')
    assert.equal(params.has('end_time'), group)
    assert.equal(params.get('sort_type'), 'ByCreateTimeDesc')
  }
  assert.equal((await call({ before: 'yesterday' })).ok, false)
  const before = await call({ before: new Date(ts - 500).toISOString() })
  assert.deepEqual(before.messages.map(m => m.text), ['群里的另一个话题', '之前的讨论'])
  assert.equal(before.messages.every(m => Date.parse(m.time) < ts - 500), true)
  const recent = await call({ before: new Date(ts + 86400000).toISOString() })
  assert.equal(recent.messages.at(-1).text, '今天是冬至')
  assert.equal(recent.callsLeft, 0)
  assert.equal((await call({ before: new Date(ts).toISOString() })).ok, false)
})

test('a root message ID is resolved to the real thread ID and per-container pagination stays independent', async () => {
  const requests = []
  const api = {
    getMessage: async id => ({ message_id: id, chat_id: 'oc_group', thread_id: 'omt_current' }),
    listMessages: async (chat, time, count, token, signal, topic) => {
      requests.push([topic, token])
      if (topic) return token ? { items: [item('更早的回复', -6)] }
        : { items: [item('后来', 1), item('最近的回复', -2)], has_more: true, page_token: 'topic-token' }
      return token ? { items: [item('更早的主群消息', -5)] }
        : { items: [item('主群消息', -1)], has_more: true, page_token: 'chat-token' }
    },
  }
  const prepared = await prepareGroupHistory(api, { groupHistoryCount: 2, allowGroupHistoryTool: true },
    { ...incoming(), rootId: 'om_root', threadId: 'om_root' }, '提问', log)
  assert.deepEqual(JSON.parse(prepared.prompt.split('\n')[1]).map(m => m.text), ['最近的回复', '主群消息'])
  const next = await prepared.readMore()
  assert.deepEqual(next.messages.map(m => m.text), ['更早的回复', '更早的主群消息'])
  assert.equal(requests.length, 4)
  assert.ok(requests.some(([id, token]) => id === 'omt_current' && token === 'topic-token'))
  assert.ok(requests.some(([id, token]) => !id && token === 'chat-token'))
})

test('a topic can supply the preload when chat lookup fails and the tool retries only the failed source', async () => {
  let chats = 0
  const api = { listMessages: async (_, __, ___, ____, signal, topic) => {
    if (topic) return { items: [item('话题消息', -1)] }
    if (!chats++) throw new Error('private')
    return { items: [item('主群', -2)] }
  } }
  const prepared = await prepareGroupHistory(api, { groupHistoryCount: 1, allowGroupHistoryTool: true },
    { ...incoming(), threadId: 'omt_self' }, '提问', log)
  assert.match(prepared.prompt, /话题消息/)
  assert.doesNotMatch(prepared.prompt, /private/)
  assert.deepEqual((await prepared.readMore()).messages.map(m => m.text), ['主群'])
  assert.equal(chats, 2)
})

test('hidden progress keeps the same response through a question, including the tool result', async () => {
  const { bridge, calls } = harness()
  await bridge.process(incoming(), 'key')
  const card = bridge.cards.get('key')
  await card.start()
  step(bridge, 0, '提问旁白', 'tool-calls')
  card.trackToolCall({ callId: 'q', name: 'ask_user_question' })
  bridge.questions.ask = async () => {
    await card.flushNow()
    assert.match(calls.at(-1).body.content, /等你选择/)
    return { answers: [] }
  }
  await bridge.askQuestions({}, { key: 'key' })
  assert.equal(bridge.cards.get('key'), card)
  card.trackToolResult({ callId: 'q', ok: true })
  step(bridge, 1, '回答')
  await card.finish()
  assert.equal(calls.filter(call => call.body?.msg_type).length, 1)
  const final = calls.at(-1).body.card.data
  assert.match(final, /💭 2 · 🔧 1 · ✅ 1 · ❌ 0/)
  assert.doesNotMatch(JSON.stringify(calls), /提问旁白|思考内容|ask_user_question/)
})

test('missing CardKit permission falls back to one static answer card, retaining model and token usage', async () => {
  const { bridge, calls } = harness()
  bridge.api.createCard = async () => { throw new Error('no CardKit') }
  const session = { id: 'session', requestContext: () => ({ model: 'actual', contextWindow: 2048 }) }
  bridge.agents.live.set('key', { sessionId: session.id, agent: { session } })
  bridge.ctx.get = name => name === 'sessionProjections' ? { snapshot() { throw new Error('unavailable') } } : undefined
  await bridge.process(incoming('p2p'), 'key')
  const card = bridge.cards.get('key')
  card.onFrame({ type: 'start', turn: 4, step: 0 })
  card.onFrame({ type: 'chunk', chunk: { type: 'text-delta', text: '完成' } })
  card.onFrame({ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 1024, outputTokens: 8 } } })
  card.onFrame({ type: 'end', outcome: { kind: 'committed', eventType: 'assistant/message' } })
  await card.finish()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.msg_type, 'interactive')
  const elements = JSON.parse(calls[0].body.content).body.elements
  assert.equal(elements.find(e => e.element_id === 'content').content, '完成')
  assert.equal(elements.at(-1).text.content, '1k/ 2k（50%） · actual')
})

test('hidden errors never forward raw upstream tool diagnostics', async () => {
  const { bridge, calls } = harness()
  await bridge.process(incoming(), 'key')
  step(bridge, 0, '隐藏旁白', 'tool-calls')
  bridge.onError('key', new Error('secret-tool: secret-arguments'))
  await setImmediate()
  assert.match(calls.at(-1).body.card.data, /执行失败/)
  assert.doesNotMatch(JSON.stringify(calls), /secret-|隐藏旁白|思考内容/)
})
