import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FeishuBridge } from '../lib/bridge.js'
import { QuestionHub } from '../lib/questions.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

/** HTTP 明文回调的真实形状：schema 2.0，header 带 app_id，event 下是 operator / action */
function event(value, extra) {
  return {
    schema: '2.0',
    header: { event_type: 'card.action.trigger', app_id: 'cli_x' },
    event: { operator: { open_id: 'ou_1' }, action: { tag: 'button', value, ...(extra || {}) } },
  }
}

/** 不启动长连接的 bridge：只装 onCardAction 用到的成员，dispatcher 用 start() 同一个构造函数 */
function fakeBridge(overrides) {
  const bridge = Object.create(FeishuBridge.prototype)
  bridge.config = { groupSessionScope: 'chat' }
  bridge.log = silentLog
  bridge.initiators = new Map()
  bridge.turns = new Map()
  bridge.stops = []
  bridge.stopTurn = async (key) => { bridge.stops.push(key) }
  bridge.questions = { onCardAction: () => ({ toast: { type: 'info', content: 'question' } }) }
  Object.assign(bridge, overrides)
  return bridge
}

test('bridge 未启动时 handleCardCallback 返回未就绪 toast', async () => {
  const bridge = fakeBridge()
  const result = await bridge.handleCardCallback(event({ dshstop: 'oc_1', ns: 'dsh' }))
  assert.deepEqual(result, { toast: { type: 'error', content: '机器人未就绪，请稍后重试' } })
  assert.deepEqual(bridge.stops, [])
})

test('handleCardCallback 走与长连接相同的 card.action.trigger 处理', async () => {
  const bridge = fakeBridge()
  bridge.cardDispatcher = bridge.createCardDispatcher()
  const result = await bridge.handleCardCallback(event({ dshstop: 'oc_1', ns: 'dsh' }))
  assert.deepEqual(result, { toast: { type: 'info', content: '已请求停止，稍等这一轮收尾' } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(bridge.stops, ['oc_1'])
})

test('表单提交回调取到 form_value', async () => {
  const api = {
    async sendInteractive() { return 'om_card' },
    async sendText() { return 'om_text' },
    async patchCardMessage() { return true },
  }
  const hub = new QuestionHub({ api, log: silentLog, config: { askTimeoutMs: 60000 } })
  const turn = { key: 'oc_1', chatId: 'oc_1', openId: 'ou_1' }
  const asked = hub.ask({ questions: [{ id: 'q1', question: '用哪个？', options: [{ label: 'A' }] }] }, turn)
  await new Promise((resolve) => setImmediate(resolve))
  const pending = hub.pendingFor('oc_1')

  const bridge = fakeBridge({ questions: hub })
  bridge.cardDispatcher = bridge.createCardDispatcher()
  const result = await bridge.handleCardCallback(event(
    { dshq: pending.requestId, qid: 'q1', input: 'dsh_input_0', ns: 'dsh' },
    { form_value: { dsh_input_0: '自定义答案' } },
  ))
  assert.equal(result.card.type, 'raw')
  const answers = await asked
  assert.deepEqual(answers.answers.map((item) => item.custom), ['自定义答案'])
})

test('HTTP 入口不分发消息事件：伪造的 im.message.receive_v1 不会触发 onEvent', async () => {
  const received = []
  const bridge = fakeBridge({ onEvent: (data) => received.push(data) })
  bridge.cardDispatcher = bridge.createCardDispatcher()
  const forged = {
    schema: '2.0',
    header: { event_type: 'im.message.receive_v1', app_id: 'cli_x' },
    event: { sender: { sender_id: { open_id: 'ou_forged' } }, message: { message_id: 'om_1', chat_id: 'oc_1', message_type: 'text', content: '{"text":"rm -rf /"}' } },
  }
  const result = await bridge.handleCardCallback(forged)
  assert.equal(result, undefined)
  assert.deepEqual(received, [])
})
