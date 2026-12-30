import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTENT_ELEMENT_ID,
  PROGRESS_ELEMENT_ID,
  PROGRESS_PANEL_ID,
  TRUNCATED_MARK,
  buildCard,
  conversationLink,
  clipText,
} from '../lib/card.js'

test('底部会话链接编码 Markdown 和查询参数，未配置时不跳转', () => {
  const base = 'https://agents.example/conversations/abc'
  assert.equal(conversationLink(base, 'session-1&x=2'), base + '?session=session-1%26x%3D2')
  assert.equal(conversationLink(base + '(new)', 's)'), base + '%28new%29?session=s%29')
  assert.equal(conversationLink(base, ''), undefined)
  for (const url of ['', 'bad', 'javascript:alert(1)', 'https://a:b@host/path', base + '?token=example', base + '#hash']) {
    assert.equal(conversationLink(url, 'session-1'), undefined)
  }
  assert.equal('card_link' in buildCard({ status: 'done' }), false)
})

test('等待选择时保留个人会话入口和独立的停止按钮', () => {
  const sessionUrl = 'https://agents.example/conversations/abc?session=s'
  const paused = buildCard({ status: 'paused', sessionUrl, key: 'chat', mention: 'ou_asker' })
  assert.equal(paused.body.elements.at(-2).tag, 'hr')
  const stop = paused.body.elements.at(-3)
  const link = paused.body.elements.at(-1)
  assert.equal(stop.behaviors[0].value.dshstop, 'chat')
  assert.equal(link.content, '[Web 端查看](' + sessionUrl + ')\n仅提问人可查看')
  assert.equal('card_link' in paused, false)
  assert.doesNotMatch(JSON.stringify(paused), /<at /)
})

test('隐藏过程时停止在分隔线上方，未配置链接也能刷新底部统计', () => {
  const card = buildCard({ status: 'running', statusOnly: true, statusLine: '💭 0', key: 'chat', mention: 'ou_asker' })
  assert.deepEqual(card.body.elements.map(e => e.element_id || e.tag), ['button', 'hr', 'status'])
  assert.equal(card.body.elements.at(-1).content, '💭 0')
  assert.doesNotMatch(JSON.stringify(card), /<at /)
})

test('中断卡没有用量时，状态仍在分隔线下方', () => {
  const card = buildCard({ status: 'stopped', note: '请重新提问', statusLine: '⛔ 已中断 · 服务重启' })
  assert.deepEqual(card.body.elements.map(e => e.element_id || e.tag), ['content', 'hr', 'status'])
})

test('running 卡片开启流式并指定正文元件 id', () => {
  const card = buildCard({ status: 'running', title: '提问 · 123456', body: '第一段', streaming: true })
  assert.equal(card.schema, '2.0')
  assert.equal(card.config.width_mode, 'fill')
  assert.equal(card.config.streaming_mode, true)
  assert.equal(card.config.update_multi, true)
  assert.ok(card.config.streaming_config.print_frequency_ms.default > 0)
  assert.equal(card.header.template, 'blue')
  assert.equal(card.header.title.content, '提问 · 123456')
  assert.equal(card.body.elements[0].tag, 'markdown')
  assert.equal(card.body.elements[0].element_id, CONTENT_ELEMENT_ID)
  assert.equal(card.body.elements[0].content, '第一段')
})

test('终态卡片不开启流式，标题回落到状态默认值', () => {
  const done = buildCard({ status: 'done', body: '完成', streaming: true })
  assert.equal(done.config.width_mode, 'fill')
  assert.equal(done.config.streaming_mode, false)
  assert.equal(done.config.streaming_config, undefined)
  assert.equal(done.header.template, 'green')
  assert.equal(done.header.title.content, '回复')

  assert.equal(buildCard({ status: 'failed' }).header.template, 'red')
  assert.equal(buildCard({ status: 'stopped' }).header.template, 'grey')
})

test('未知状态按 running 处理，空正文用占位符', () => {
  const card = buildCard({ status: 'whatever', body: '   ' })
  assert.equal(card.header.template, 'blue')
  // 中间态不能留白：留白会让用户以为卡片坏了
  assert.equal(card.body.elements[0].content, '正在回复…')
})

test('执行过程面板排在正文之前，并带自己的元件 id', () => {
  const card = buildCard({
    status: 'running',
    body: '答案',
    progress: '> ⏳ **bash** `ls`',
    progressTitle: '执行过程（正在执行 bash）',
  })
  assert.equal(card.body.elements.length, 2)
  const panel = card.body.elements[0]
  assert.equal(panel.tag, 'collapsible_panel')
  assert.equal(panel.element_id, PROGRESS_PANEL_ID)
  assert.equal(panel.expanded, false)
  assert.equal(panel.header.title.content, '执行过程（正在执行 bash）')
  assert.equal(panel.elements[0].element_id, PROGRESS_ELEMENT_ID)
  assert.equal(panel.elements[0].content, '> ⏳ **bash** `ls`')
  assert.equal(card.body.elements[1].element_id, CONTENT_ELEMENT_ID)
  assert.equal(card.body.elements[1].content, '答案')
})

test('中间态带 key 时出现停止按钮，终态不出现', () => {
  const running = buildCard({ status: 'running', key: 'oc_1' })
  const button = running.body.elements[running.body.elements.length - 1]
  assert.equal(button.tag, 'button')
  assert.equal(button.value.dshstop, 'oc_1')
  assert.equal(button.behaviors[0].value.dshstop, 'oc_1')

  const done = buildCard({ status: 'done', key: 'oc_1' })
  assert.equal(done.body.elements.some((element) => element.tag === 'button'), false)
})

test('paused 卡片橙色、备注只出现一次（正文为空不再叠占位）', () => {
  const card = buildCard({ status: 'paused', note: '等你选择' })
  assert.equal(card.header.template, 'orange')
  assert.equal(card.header.title.content, '等你选择')
  assert.equal(card.config.streaming_mode, false)
  assert.equal(card.body.elements[0].content, '等你选择')

  const withBody = buildCard({ status: 'paused', body: '已经查到两步', note: '等你选择' })
  assert.equal(withBody.body.elements[0].content, '等你选择\n\n已经查到两步')

  const answered = buildCard({ status: 'answered', body: '已经查到两步' })
  assert.equal(answered.header.template, 'grey')
  assert.equal(answered.header.title.content, '已选择')
  assert.equal(answered.body.elements[0].content, '已经查到两步')
})

test('clipText 不超限时原样返回', () => {
  assert.equal(clipText('短文本', 100), '短文本')
  assert.equal(clipText('', 100), '')
  assert.equal(clipText(undefined, 100), '')
})

test('clipText 超限时截断并带省略标记', () => {
  const result = clipText('a'.repeat(200), 100)
  assert.equal(result.length, 100)
  assert.ok(result.endsWith(TRUNCATED_MARK))
})

test('过程面板：清单还空着时也要建出元件（否则后续推送全被 400 拒）', () => {
  const card = buildCard({ status: 'running', body: '', streaming: true, progress: '', progressEnabled: true })
  const panel = card.body.elements.find((element) => element.element_id === 'progress_panel')
  assert.ok(panel, 'progressEnabled 为真时必须留出面板元件')
  assert.equal(panel.elements[0].element_id, 'progress')
  assert.equal(panel.elements[0].content, ' ', '飞书不接受空 content，用空格占位')

  const off = buildCard({ status: 'running', body: '' })
  assert.equal(off.body.elements.some((element) => element.element_id === 'progress_panel'), false)
})

test('ns 非空时停止按钮的 value 与 behaviors 都带 ns', () => {
  const card = buildCard({ status: 'running', key: 'oc_1', ns: 'dsh' })
  const button = card.body.elements[card.body.elements.length - 1]
  assert.deepEqual(button.value, { dshstop: 'oc_1', ns: 'dsh' })
  assert.deepEqual(button.behaviors[0].value, { dshstop: 'oc_1', ns: 'dsh' })
})

test('ns 为空时停止按钮与不传 ns 的旧卡逐字节一致', () => {
  assert.equal(
    JSON.stringify(buildCard({ status: 'running', key: 'oc_1', ns: '' })),
    JSON.stringify(buildCard({ status: 'running', key: 'oc_1' })),
  )
})
