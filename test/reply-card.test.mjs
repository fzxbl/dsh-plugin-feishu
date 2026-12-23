import test from 'node:test'
import assert from 'node:assert/strict'
import { ReplyCard } from '../lib/reply-card.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

/** 正文元件（过程面板启用时会排在它前面，不能再用 elements[0] 盲取） */
const contentOf = (card) => card.body.elements.find((element) => element.element_id === 'content').content

function makeApi() {
  const calls = []
  return {
    calls,
    async createCard(card) {
      calls.push(['createCard', card])
      return 'card_1'
    },
    async sendCard(chatId, cardId) {
      calls.push(['sendCard', chatId, cardId])
      return 'msg_1'
    },
    async putCardContent(cardId, content, sequence) {
      calls.push(['putCardContent', cardId, content, sequence])
    },
    async putProgress(cardId, markdown, sequence) {
      calls.push(['putProgress', cardId, markdown, sequence])
    },
    async putProgressPanel(cardId, title, sequence) {
      calls.push(['putProgressPanel', cardId, title, sequence])
    },
    async closeStreaming(cardId, sequence, summary) {
      calls.push(['closeStreaming', cardId, sequence, summary])
    },
    async updateCard(cardId, card, sequence) {
      calls.push(['updateCard', cardId, card, sequence])
    },
    async sendText(chatId, text) {
      calls.push(['sendText', chatId, text])
    },
  }
}

function makeCard(api, overrides) {
  return new ReplyCard(
    Object.assign(
      { api, chatId: 'oc_1', title: '飞书 · 123456', intervalMs: 60000, maxChars: 8000, log: silentLog },
      overrides,
    ),
  )
}

test('start 建卡并发消息，ready 变 true', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  assert.equal(card.ready, true)
  assert.equal(api.calls[0][0], 'createCard')
  assert.equal(api.calls[1][0], 'sendCard')
  assert.equal(api.calls[1][1], 'oc_1')
  assert.equal(api.calls[1][2], 'card_1')
})

test('buildCard 用 running 状态开启流式', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  const built = api.calls[0][1]
  assert.equal(built.config.streaming_mode, true)
  assert.equal(built.header.template, 'blue')
})

test('append + flushNow 推送全文', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  card.append('第一段')
  card.append('，第二段')
  await card.flushNow()

  const put = api.calls.find((call) => call[0] === 'putCardContent')
  assert.ok(put)
  assert.equal(put[1], 'card_1')
  assert.equal(put[2], '第一段，第二段')
})

test('内容未变化时不重复推送', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  card.append('同样的内容')
  await card.flushNow()
  const firstCount = api.calls.filter((call) => call[0] === 'putCardContent').length
  await card.flushNow()
  const secondCount = api.calls.filter((call) => call[0] === 'putCardContent').length
  assert.equal(firstCount, 1)
  assert.equal(secondCount, 1)
})

test('finish 关流式并把 header 换成终态', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  card.append('最终答案')
  const ok = await card.finish({ status: 'done' })
  assert.equal(ok, true)

  const close = api.calls.find((call) => call[0] === 'closeStreaming')
  assert.ok(close)
  const update = api.calls.find((call) => call[0] === 'updateCard')
  assert.equal(update[2].header.template, 'green')
  assert.equal(contentOf(update[2]), '最终答案')
})

test('建卡失败时不抛错，finish 返回 false 供上层兜底', async () => {
  const api = makeApi()
  api.createCard = async () => {
    throw new Error('boom')
  }
  const card = makeCard(api)
  await card.start()
  assert.equal(card.ready, false)
  card.append('内容')
  const ok = await card.finish({ status: 'done' })
  assert.equal(ok, false)
})

test('超长正文被截断后再推送', async () => {
  const api = makeApi()
  const card = makeCard(api, { maxChars: 500 })
  await card.start()
  card.append('a'.repeat(2000))
  await card.flushNow()
  const put = api.calls.find((call) => call[0] === 'putCardContent')
  assert.equal(put[2].length, 500)
})

test('finish 带 note 且无正文时用 note 作为终态正文', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  const ok = await card.finish({ status: 'failed', note: '执行失败：超时' })
  assert.equal(ok, true)
  const update = api.calls.find((call) => call[0] === 'updateCard')
  assert.equal(update[2].header.template, 'red')
  assert.equal(contentOf(update[2]), '执行失败：超时')
})

test('dispose 后不再推送', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  card.dispose()
  card.append('之后的内容')
  await card.flushNow()
  assert.equal(api.calls.filter((call) => call[0] === 'putCardContent').length, 0)
})

test('工具调用会推送执行过程面板与标题', async () => {
  const api = makeApi()
  api.putProgress = async (cardId, content, sequence) => {
    api.calls.push(['putProgress', cardId, content, sequence])
  }
  api.putProgressPanel = async (cardId, title, sequence) => {
    api.calls.push(['putProgressPanel', cardId, title, sequence])
  }
  const card = makeCard(api)
  await card.start()
  card.trackToolCall({ callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' })
  await card.flushNow()

  const progress = api.calls.find((call) => call[0] === 'putProgress')
  assert.ok(progress)
  assert.ok(progress[2].startsWith('> '))
  assert.ok(progress[2].includes('bash'))
  const panel = api.calls.find((call) => call[0] === 'putProgressPanel')
  assert.ok(panel)
  assert.ok(panel[2].includes('正在执行 bash'))

  card.trackToolResult({ message: { callId: 'c1', isError: false } })
  await card.flushNow()
  const latest = api.calls.filter((call) => call[0] === 'putProgress').pop()
  assert.ok(latest[2].includes('✅'))
})

test('finish 时过程清单必须赶在关流式之前推送', async () => {
  const api = makeApi()
  api.putProgress = async (cardId, content, sequence) => {
    api.calls.push(['putProgress', cardId, content, sequence])
  }
  api.putProgressPanel = async (cardId, title, sequence) => {
    api.calls.push(['putProgressPanel', cardId, title, sequence])
  }
  const card = makeCard(api)
  await card.start()
  card.append('答案')
  card.trackToolCall({ callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' })
  await card.finish({ status: 'done' })

  const progressIndex = api.calls.findIndex((call) => call[0] === 'putProgress')
  const closeIndex = api.calls.findIndex((call) => call[0] === 'closeStreaming')
  assert.ok(progressIndex >= 0)
  assert.ok(progressIndex < closeIndex)
})

test('pauseForAsk 定格成橙色「等你选择」并关闭本卡', async () => {
  const api = makeApi()
  const card = makeCard(api, { key: 'oc_1' })
  await card.start()
  card.append('说到一半')
  const paused = await card.pauseForAsk('等你选择')
  assert.equal(paused, true)
  assert.equal(card.closed, true)

  const update = api.calls.find((call) => call[0] === 'updateCard')
  assert.equal(update[2].header.template, 'orange')
  assert.ok(contentOf(update[2]).includes('等你选择'))
  assert.equal(contentOf(update[2]), '等你选择\n\n说到一半', '备注与正文各出现一次，不能重复' )
  // 定格后停止按钮仍在：用户可以直接放弃这轮
  assert.ok(update[2].body.elements.some((element) => element.tag === 'button'))

  // 定格之后不再接受正文与过程推送
  const putCount = api.calls.filter((call) => call[0] === 'putCardContent').length
  card.append('后续内容')
  await card.flushNow()
  assert.equal(api.calls.filter((call) => call[0] === 'putCardContent').length, putCount)
})

test('markAnswered：把已关闭的暂停卡原地翻成灰色「已选择」', async () => {
  const api = makeApi()
  const card = makeCard(api, { key: 'oc_1' })
  await card.start()
  card.append('已经说到一半')
  await card.pauseForAsk('等你选择')
  const ok = await card.markAnswered()
  assert.equal(ok, true)

  const updates = api.calls.filter((call) => call[0] === 'updateCard')
  const final = updates[updates.length - 1][2]
  assert.equal(final.header.template, 'grey')
  assert.equal(final.header.title.content, '已选择')
  assert.equal(contentOf(final), '已经说到一半')
  assert.equal(final.body.elements.some((element) => element.tag === 'button'), false, '终态不再给停止按钮')
})

test('settlePaused：取消时把暂停卡翻成灰色「已停止」并带说明', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  await card.pauseForAsk('等你选择')
  assert.equal(await card.settlePaused('stopped', '提问已结束'), true)
  const updates = api.calls.filter((call) => call[0] === 'updateCard')
  const final = updates[updates.length - 1][2]
  assert.equal(final.header.template, 'grey')
  assert.equal(final.header.title.content, '已停止')
  assert.equal(contentOf(final), '提问已结束')
})

test('卡片还没建起来时 pauseForAsk 返回 false，由上层照常发问题卡', async () => {
  const api = makeApi()
  api.createCard = async () => {
    throw new Error('boom')
  }
  const card = makeCard(api)
  await card.start()
  assert.equal(await card.pauseForAsk('已暂停'), false)
  assert.equal(card.closed, true)
})

// ---- 帧状态机接线（正文只发最终回复）----

function startFrame(turn, step, attemptId, revision) {
  return { type: 'start', attemptId: attemptId || 'a' + turn + step, revision: revision || 0, turn, step }
}

function deltaFrame(attemptId, text) {
  return { type: 'chunk', attemptId, revision: 0, index: 0, time: 0, chunk: { type: 'text-delta', index: 0, text } }
}

function endFrame(attemptId) {
  return { type: 'end', attemptId, revision: 0, index: 0, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } }
}

test('onFrame 多步：finish 推送的正文只含最终回复，中间步进旁白', async () => {
  const api = makeApi()
  const card = makeCard(api)
  card.onFrame(startFrame(0, 0, 'att-1'))
  card.onFrame(deltaFrame('att-1', '我先看一下文件'))
  card.onFrame(endFrame('att-1'))
  card.onFrame(startFrame(0, 1, 'att-2'))
  card.onFrame(deltaFrame('att-2', '现在改代码'))
  card.onFrame(endFrame('att-2'))
  card.onFrame(startFrame(0, 2, 'att-3'))
  card.onFrame(deltaFrame('att-3', '改好了，结论是没问题'))
  card.onFrame(endFrame('att-3'))
  await card.finish({ status: 'done' })

  const contents = api.calls.filter((call) => call[0] === 'putCardContent').map((call) => call[2])
  const final = contents[contents.length - 1]
  assert.equal(final, '改好了，结论是没问题')
  // 中间步骤的旁白进过程面板，不再出现在正文里
  const progress = api.calls.filter((call) => call[0] === 'putProgress').map((call) => call[2])
  const panel = progress.join('\n')
  assert.ok(panel.includes('我先看一下文件'))
  assert.ok(panel.includes('现在改代码'))
  assert.equal(final.includes('我先看一下文件'), false)
})

test('同步重试：废弃 attempt 的文本被清掉，不污染最终正文', async () => {
  const api = makeApi()
  const card = makeCard(api)
  card.onFrame(startFrame(0, 0, 'att-1', 0))
  card.onFrame(deltaFrame('att-1', '这是要被丢弃的半截'))
  card.onFrame(startFrame(0, 0, 'att-2', 1))
  card.onFrame(deltaFrame('att-2', '真正的回答'))
  card.onFrame(endFrame('att-2'))
  await card.finish({ status: 'done' })

  const contents = api.calls.filter((call) => call[0] === 'putCardContent').map((call) => call[2])
  assert.equal(contents[contents.length - 1], '真正的回答')
})

test('正文清空时不推空串：占位文本顶上（飞书拒空 content）', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  card.setText('')
  await card.flushNow()
  const contents = api.calls.filter((call) => call[0] === 'putCardContent').map((call) => call[2])
  assert.equal(contents[contents.length - 1], '正在处理…')
  assert.equal(contents.includes(''), false)
})

test('执行中的占位直接报正在跑的工具，不是干巴巴一句「正在处理」', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  card.trackToolCall({ callId: 'c1', name: 'bash', arguments: '{"command":"ls -la"}' })
  await card.flushNow()
  const contents = api.calls.filter((call) => call[0] === 'putCardContent').map((call) => call[2])
  assert.equal(contents[contents.length - 1], '⏳ 正在执行 bash ls -la…')

  // 工具跑完、模型还没开口：退回通用占位
  card.trackToolResult({ callId: 'c1', ok: true })
  card.setText('')
  await card.flushNow()
  const after = api.calls.filter((call) => call[0] === 'putCardContent').map((call) => call[2])
  assert.equal(after[after.length - 1], '正在处理…')
})

test('切步不清空正文：工具执行期间上一步的文字还在，新步开口才替换', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  const startFrame = (step, attemptId) => ({ type: 'start', attemptId, revision: 0, turn: 0, step })
  const chunkFrame = (attemptId, body) => ({ type: 'chunk', attemptId, revision: 0, index: 0, chunk: body })

  card.onFrame(startFrame(0, 'a0'))
  card.onFrame(chunkFrame('a0', { type: 'text-delta', index: 0, text: '第一步的旁白' }))
  card.onFrame({ type: 'end', attemptId: 'a0', revision: 0, index: 0, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } })

  // 进入第二步（工具要跑一阵）：正文不能被清成占位
  card.onFrame(startFrame(1, 'a1'))
  card.trackToolCall({ callId: 'c1', name: 'bash', arguments: '{"command":"npm test"}' })
  await card.flushNow()
  assert.equal(card.bodyText(), '第一步的旁白')

  // 第二步开口：整段换成第二步的内容，不接在旧文本后面
  card.onFrame(chunkFrame('a1', { type: 'text-delta', index: 0, text: '最终结论' }))
  assert.equal(card.bodyText(), '最终结论')
})

test('末步为空：finish 回落到上一步的文本，卡片不留白', async () => {
  const api = makeApi()
  const card = makeCard(api)
  card.onFrame(startFrame(0, 0, 'att-1'))
  card.onFrame(deltaFrame('att-1', '先说一句'))
  card.onFrame(endFrame('att-1'))
  card.onFrame(startFrame(0, 1, 'att-2'))
  card.onFrame({ type: 'end', attemptId: 'att-2', revision: 0, index: 0, outcome: { kind: 'abandoned' } })
  await card.finish({ status: 'done' })

  const contents = api.calls.filter((call) => call[0] === 'putCardContent').map((call) => call[2])
  assert.equal(contents[contents.length - 1], '先说一句')
})

test('max-tokens 截断：收尾备注里说明被截断', async () => {
  const api = makeApi()
  const card = makeCard(api)
  card.onFrame(startFrame(0, 0, 'att-1'))
  card.onFrame(deltaFrame('att-1', '说到一半'))
  card.onFrame({ type: 'chunk', attemptId: 'att-1', revision: 0, index: 1, time: 0, chunk: { type: 'finish', reason: { type: 'max-tokens' } } })
  card.onFrame(endFrame('att-1'))
  await card.finish({ status: 'done' })

  const updated = api.calls.filter((call) => call[0] === 'updateCard').map((call) => call[2])
  const note = JSON.stringify(updated[updated.length - 1])
  assert.ok(note.includes('长度上限'))
})

test('finish 会把折叠面板标题一起同步（关流后改不动了）', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  card.progress.trackCall({ callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' })
  card.progress.trackResult({ callId: 'c1', ok: true })
  card.progress.noteStep(1)
  await card.finish({ status: 'done' })
  const panel = api.calls.filter((call) => call[0] === 'putProgressPanel').at(-1)
  assert.ok(panel[2].startsWith('第 2 步 · 执行过程'))
  const update = api.calls.find((call) => call[0] === 'updateCard')
  assert.equal(update[2].body.elements.find((element) => element.element_id === 'progress_panel').header.title.content, panel[2])
})

test('建卡时就带上过程面板，第一次推送才落得上去', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  const created = api.calls.find((call) => call[0] === 'createCard')[1]
  const panel = created.body.elements.find((element) => element.element_id === 'progress_panel')
  assert.ok(panel, '建卡时没留面板元件，后面的 putProgress 会全部 400')
})

test('并发写入串行化：sequence 严格递增，不会出现倒序被飞书拒', async () => {
  const api = makeApi()
  const card = makeCard(api)
  await card.start()
  card.trackToolCall({ callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' })
  card.setText('第一段')
  // 两拍并发：正文与过程各自入队
  await Promise.all([card.flush(), card.flushProgress()])
  const sequences = api.calls.filter((call) => typeof call[3] === 'number').map((call) => call[3])
  for (let index = 1; index < sequences.length; index += 1) {
    assert.ok(sequences[index] > sequences[index - 1], 'sequence 必须严格递增：' + sequences.join(','))
  }
})

// ---- NFR-1 卡片存活感知 / NFR-2 终态兜底 ----

test('建卡竞态：建卡期间到达的工具调用不丢，建好后补一次刷新', async () => {
  const api = makeApi()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const create = api.createCard
  api.createCard = async (card) => {
    await gate
    return create(card)
  }
  const card = makeCard(api)
  const starting = card.start()
  // 建卡还没回来：此时 schedule() 不能把这次变更静默丢掉
  card.trackToolCall({ callId: 'c1', name: 'bash', arguments: '{"command":"pnpm build"}' })
  release()
  await starting
  await card.flushNow()
  const contents = api.calls.filter((call) => call[0] === 'putCardContent').map((call) => call[2])
  assert.equal(contents[contents.length - 1], '⏳ 正在执行 bash pnpm build…')
})

test('心跳：没有新事件也会定时刷新状态行（已用时长看得见地走字）', async () => {
  const api = makeApi()
  api.putCardStatus = async (cardId, content, sequence) => {
    api.calls.push(['putCardStatus', cardId, content, sequence])
  }
  let clock = 0
  const card = makeCard(api, { now: () => clock, heartbeatMs: 10, retryBaseMs: 0 })
  await card.start()
  clock += 5000
  await new Promise((resolve) => setTimeout(resolve, 40))
  card.dispose()
  const lines = api.calls.filter((call) => call[0] === 'putCardStatus').map((call) => call[2])
  assert.ok(lines.length >= 1, '心跳至少要推一次状态行')
  assert.match(lines[lines.length - 1], /已用 00:05/)
})

test('状态行含步号与当前工具；长参数被截断', async () => {
  const api = makeApi()
  const card = makeCard(api, { now: () => 0, heartbeatMs: 0 })
  card.progress.noteStep(2)
  card.trackToolCall({ callId: 'c1', name: 'bash', arguments: '{"command":"' + 'x'.repeat(200) + '"}' })
  const line = card.statusLine()
  assert.match(line, /第 3 步/)
  assert.match(line, /bash/)
  assert.ok(line.length < 120, '状态行不能无限长：实际 ' + line.length)
})

test('收尾写入失败会重试：第 3 次成功就不降级', async () => {
  const api = makeApi()
  let attempts = 0
  api.updateCard = async (cardId, card, sequence) => {
    attempts += 1
    if (attempts < 3) throw new Error('timeout')
    api.calls.push(['updateCard', cardId, card, sequence])
  }
  const card = makeCard(api, { retryBaseMs: 0 })
  await card.start()
  card.append('最终答案')
  const ok = await card.finish()
  assert.equal(ok, true)
  assert.equal(attempts, 3)
  assert.equal(api.calls.filter((call) => call[0] === 'sendText').length, 0)
})

test('收尾彻底失败：纯文本兜底并明说卡片没更新（NFR-3）', async () => {
  const api = makeApi()
  api.updateCard = async () => {
    throw new Error('boom')
  }
  const card = makeCard(api, { retryBaseMs: 0 })
  await card.start()
  card.append('最终答案')
  const ok = await card.finish()
  assert.equal(ok, false)
  const texts = api.calls.filter((call) => call[0] === 'sendText').map((call) => call[2])
  assert.ok(texts.length >= 1)
  assert.match(texts[texts.length - 1], /卡片状态更新失败/)
  assert.match(texts[texts.length - 1], /最终答案/)
})

test('isStale：只在超过阈值没有成功写入时为真', async () => {
  const api = makeApi()
  let clock = 0
  const card = makeCard(api, { now: () => clock, heartbeatMs: 0 })
  await card.start()
  assert.equal(card.isStale(180000), false)
  clock += 200000
  assert.equal(card.isStale(180000), true)
})

test('forceInterrupt：把假活的卡片翻成已中断并注销在册记录', async () => {
  const api = makeApi()
  const closed = []
  const card = makeCard(api, { now: () => 0, heartbeatMs: 0, onCardClosed: (id) => closed.push(id) })
  await card.start()
  const ok = await card.forceInterrupt('卡片长时间没有更新')
  assert.equal(ok, true)
  assert.deepEqual(closed, ['card_1'])
  const updated = api.calls.filter((call) => call[0] === 'updateCard').pop()
  assert.match(JSON.stringify(updated[2]), /卡片长时间没有更新|已中断/)
  assert.equal(card.closed, true)
})

test('传了 ns 时，建卡的停止按钮带上 ns', async () => {
  const api = makeApi()
  const card = makeCard(api, { key: 'oc_1', ns: 'dsh' })
  await card.start()
  const created = api.calls[0][1]
  const button = created.body.elements.find((element) => element.tag === 'button')
  assert.deepEqual(button.value, { dshstop: 'oc_1', ns: 'dsh' })
})

function modelStep(card, step, attemptId, text, usage, reason = 'stop', outcome = 'committed') {
  card.onFrame({ type: 'start', turn: 7, step, attemptId })
  const chunk = chunk => card.onFrame({ type: 'chunk', attemptId, chunk })
  chunk({ type: 'reasoning-delta', index: 0, text: '不应展示的推理' })
  chunk({ type: 'text-delta', index: 1, text })
  if (usage) {
    chunk({ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } })
    chunk({ type: 'usage', usage })
  }
  chunk({ type: 'finish', reason: { kind: reason } })
  card.onFrame({ type: 'end', attemptId, outcome: { kind: outcome } })
}

test('隐藏过程时，卡片按心跳更新且不发送中间文本、工具或推理，结束后停止刷新', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const api = makeApi()
  api.putCardStatus = async (...args) => api.calls.push(['status', ...args])
  let now = 0
  const card = makeCard(api, { finalOnly: true, intervalMs: 700, now: () => now, key: 'oc_1' })
  await card.start()
  modelStep(card, 0, 'first', '隐藏旁白', { inputTokens: 100, outputTokens: 12 }, 'tool-calls')
  const call = { name: 'privateTool', arguments: 'privateArgs', callId: 'x' }
  card.trackToolCall(call)
  card.trackToolCall(call)
  card.trackToolCall({ ...call, callId: 'y' })
  card.trackToolCall({ ...call, callId: 'z' })
  card.trackToolResult({ callId: 'unknown', ok: true })
  card.trackToolResult({ callId: 'x', ok: true })
  card.trackToolResult({ callId: 'x', ok: false })
  card.trackToolResult({ message: { toolCallId: 'y', isError: true, content: 'privateResult' } })
  t.mock.timers.tick(700)
  await card.writes
  assert.equal(api.calls.filter(([op]) => op === 'status').length, 1)
  assert.equal(api.calls.at(-1)[2], "<font color='grey'>💭 1 · 🔧 3 · ✅ 1 · ❌ 1 · 0s</font>")
  now = 15000
  t.mock.timers.tick(14300)
  await card.writes
  assert.match(api.calls.at(-1)[2], /💭 1 · 🔧 3 · ✅ 1 · ❌ 1 · 15s/)
  assert.deepEqual(api.calls.map(([op]) => op), ['createCard', 'sendCard', 'status', 'status'])
  await card.finish()
  const final = api.calls.at(-1)[2]
  assert.match(contentOf(final), /没有可显示/)
  assert.equal(final.body.elements.at(-1).text.content, '100/ — · —')
  assert.doesNotMatch(JSON.stringify(api.calls), /private|隐藏旁白|不应展示的推理|执行过程/)
  assert.equal(card.heartbeatTimer, undefined)
  assert.equal(card.timer, undefined)
})

test('隐藏模式用一行图标展示统计和耗时，收尾沿用相同格式', async () => {
  const api = makeApi()
  let now = 0
  const card = makeCard(api, { finalOnly: true, now: () => now })
  await card.start()
  modelStep(card, 0, 'a', '旁白', undefined, 'tool-calls')
  for (let n = 0; n < 8; n++) {
    const callId = 'id-' + n
    card.trackToolCall({ callId })
    card.trackToolResult({ callId, ok: n !== 0 })
  }
  modelStep(card, 1, 'b', '答案')
  now = 483000
  const line = "<font color='grey'>💭 2 · 🔧 8 · ✅ 7 · ❌ 1 · 8m 3s</font>"
  assert.equal(card.statusLine(), line)
  now += 3600000
  assert.match(card.statusLine(), /1h 8m 3s/)
  now = 483000
  await card.finish()
  const elements = api.calls.at(-1)[2].body.elements
  assert.deepEqual(elements.map(e => e.element_id || e.tag), ['content', 'hr', 'status', 'usage'])
  assert.equal(elements[2].content, line)
  assert.equal(elements[2].text_size, 'notation')
})

test('完成卡左右各两行，窗口和模型直接显示数值和名称', async () => {
  const api = makeApi()
  const card = makeCard(api, {
    finalOnly: true,
    sessionUrl: 'https://agents.example/conversations/abc?session=s',
    readContext: () => ({ model: 'deepseek-v4.1-flash-1017', projectedTokens: 26_800, contextWindow: 1_000_000 }),
  })
  modelStep(card, 0, 'a', '答案', { inputTokens: 26_730, outputTokens: 70 })
  await card.finish()
  const final = api.calls.at(-1)[2]
  const elements = final.body.elements
  assert.deepEqual(elements.map(e => e.element_id || e.tag), ['content', 'hr', 'column_set'])
  const [left, right] = elements.at(-1).columns
  assert.equal(left.elements.length, 2)
  assert.match(left.elements[0].content, /💭 1 · 🔧 0 · ✅ 0 · ❌ 0/)
  assert.equal(left.elements[1].text.content, '26.8k/ 1M（3%） · deepseek-v4.1-flash-1017')
  assert.deepEqual(final.config.style.text_size[left.elements[1].text.text_size],
    { default: 'notation', pc: 'notation', mobile: 'x-small' })
  assert.equal(left.elements[0].text_size, 'notation')
  assert.equal(right.elements[0].content.split('\n').length, 2)
})

test('用量跨单位时正确舍入，百分比仍按原始数值计算', async () => {
  const api = makeApi()
  const card = makeCard(api, {
    finalOnly: true,
    readContext: () => ({ projectedTokens: 524_950, contextWindow: 999_950 }),
  })
  modelStep(card, 0, 'a', '答案', { inputTokens: 999, outputTokens: 999 })
  await card.finish()
  assert.equal(api.calls.at(-1)[2].body.elements.at(-1).text.content, '525k/ 1M（52%） · —')
})

for (const finalOnly of [true, false]) {
  test('没有投影时仅用末次已提交的输入含缓存，finalOnly=' + finalOnly, async () => {
    const api = makeApi()
    const card = makeCard(api, { finalOnly, readContext: () => ({ model: 'model_v2', contextWindow: 10000 }) })
    await card.start()
    modelStep(card, 0, 'a', '旁白', { inputTokens: 100, outputTokens: 40, cacheReadTokens: 10, reasoningTokens: 20 }, 'tool-calls')
    modelStep(card, 1, 'b', '废稿', { inputTokens: 9999, outputTokens: 9999 }, 'error', 'abandoned')
    modelStep(card, 1, 'c', '最终答案', { inputTokens: 800, cacheReadTokens: 150, cacheWriteTokens: 50, outputTokens: 50 })
    card.onFrame({ type: 'end', attemptId: 'c', outcome: { kind: 'committed' } })
    await card.finish()
    const final = api.calls.at(-1)[2]
    const elements = final.body.elements
    assert.equal(contentOf(final), '最终答案')
    assert.deepEqual(elements.slice(-4).map(e => e.element_id || e.tag), ['content', 'hr', 'status', 'usage'])
    assert.equal(elements.at(-1).text.content, '1k/ 10k（10%） · model_v2')
    if (finalOnly) {
      assert.match(elements.at(-2).content, /💭 2 · 🔧 0 · ✅ 0 · ❌ 0/)
      assert.doesNotMatch(JSON.stringify(api.calls), /旁白|废稿|不应展示的推理/)
    }
  })
}

test('缺失用量不复用前一步的数值', async () => {
  const api = makeApi()
  const card = makeCard(api, { finalOnly: true })
  modelStep(card, 0, 'a', '旁白', { inputTokens: 100, outputTokens: 0 }, 'tool-calls')
  modelStep(card, 1, 'b', '结论')
  await card.finish()
  const footer = api.calls.at(-1)[2].body.elements.at(-1).text.content
  assert.equal(footer, '—/ — · —')
})

test('隐藏模式在停止、故障和看门狗中断时不会发布未提交的正文', async () => {
  for (const status of ['stopped', 'failed', 'interrupted']) {
    const api = makeApi()
    const card = makeCard(api, { finalOnly: true, retryBaseMs: 0 })
    await card.start()
    card.onFrame({ type: 'start', step: 0, turn: 1 })
    card.onFrame({ type: 'chunk', chunk: { type: 'text-delta', text: '绝密草稿' } })
    card.trackToolCall({ callId: 'x', name: 'privateTool' })
    if (status === 'interrupted') await card.forceInterrupt()
    else await card.finish({ status })
    assert.equal(api.calls.at(-1)[0], 'updateCard')
    assert.deepEqual(api.calls.at(-1)[2].body.elements.map(e => e.element_id || e.tag), ['content', 'hr', 'status', 'usage'])
    assert.doesNotMatch(JSON.stringify(api.calls), /绝密草稿|privateTool/)
    assert.equal(card.heartbeatTimer, undefined)
  }
})

test('隐藏模式等正在发送的卡片和最后一次心跳完成，更新失败时文本仍含答案和统计', async () => {
  const api = makeApi()
  const gate = Promise.withResolvers()
  api.putCardStatus = async () => { await gate.promise; api.calls.push(['status']) }
  api.updateCard = async () => { throw new Error('rejected') }
  const card = makeCard(api, { finalOnly: true, retryBaseMs: 0 })
  await card.start()
  modelStep(card, 0, 'a', '答案', { inputTokens: 10, outputTokens: 3 })
  void card.flushNow()
  await Promise.resolve()
  const finishing = card.finish()
  gate.resolve()
  await finishing
  assert.deepEqual(api.calls.map(call => call[0]), ['createCard', 'sendCard', 'status', 'closeStreaming', 'sendText'])
  assert.match(api.calls.at(-1)[2], /答案\n\n10\/ — · —$/)
})

test('先收到结束事件再发完进度卡时，等待原卡并过滤含工具块的前言', async () => {
  const api = makeApi()
  const gate = Promise.withResolvers()
  const send = api.sendCard
  api.sendCard = async (...args) => { await gate.promise; return send(...args) }
  const card = makeCard(api, { finalOnly: true })
  void card.start()
  await Promise.resolve()
  card.onFrame({ type: 'start', step: 0, turn: 1 })
  card.onFrame({ type: 'chunk', chunk: { type: 'text-delta', text: '工具前言' } })
  card.onFrame({ type: 'chunk', chunk: { type: 'block-end', index: 1, block: { type: 'tool-call', name: 'private' } } })
  card.onFrame({ type: 'end', outcome: { kind: 'committed', eventType: 'assistant/message' } })
  const finishing = card.finish()
  await Promise.resolve()
  assert.deepEqual(api.calls.map(call => call[0]), ['createCard'])
  gate.resolve()
  await finishing
  assert.deepEqual(api.calls.map(call => call[0]), ['createCard', 'sendCard', 'closeStreaming', 'updateCard'])
  assert.doesNotMatch(JSON.stringify(api.calls), /工具前言|private/)
})
