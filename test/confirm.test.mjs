import test from 'node:test'
import assert from 'node:assert/strict'
import { FeishuBridge } from '../lib/bridge.js'
import { FeishuApi } from '../lib/feishu-api.js'
import { normalizeEvent } from '../lib/inbound.js'

test('tenant keys survive both raw and SDK-flattened messages', () => {
  const header = { tenant_key: 'app-tenant' }
  const event = {
    sender: { sender_type: 'user', tenant_key: 'speaker-tenant', sender_id: { open_id: 'ou_x' } },
    message: { message_id: 'om_1', chat_id: 'oc_1', message_type: 'text', content: '{"text":"ok"}' },
  }
  for (const raw of [{ header, event }, { ...header, ...event }]) {
    const inbound = normalizeEvent(raw)
    assert.equal(inbound.tenantKey, 'app-tenant')
    assert.equal(inbound.senderTenantKey, 'speaker-tenant')
  }
})

test('inbound messages from a different application cannot create a turn', async () => {
  const bridge = Object.create(FeishuBridge.prototype)
  bridge.config = { appId: 'cli_app' }
  const received = []
  bridge.onEvent = (event) => received.push(event.app_id)
  const ws = bridge.createEventDispatcher()
  for (const app_id of ['other', 'cli_app']) {
    await ws.invoke({ schema: '2.0', header: { event_type: 'im.message.receive_v1', app_id }, event: {} }, { needCheck: false })
  }
  assert.deepEqual(received, ['cli_app'])
})

test('only the authenticated Feishu connection can deliver a confirmation', async (t) => {
  const bridge = Object.create(FeishuBridge.prototype)
  bridge.config = { appId: 'cli_app' }
  bridge.questions = { onCardAction: () => undefined }
  bridge.cardDispatcher = bridge.createCardDispatcher()
  const ws = bridge.createEventDispatcher()
  const key = Symbol.for('dsh.feishu.confirmClick')
  const calls = []
  globalThis[key] = new Map([['cli_app', async (data) => { calls.push(data); return { toast: { type: 'info' } } }]])
  t.after(() => { delete globalThis[key] })
  const payload = {
    schema: '2.0',
    header: { event_type: 'card.action.trigger', app_id: 'cli_app', tenant_key: 'app-tenant', event_id: 'evt' },
    event: { operator: { open_id: 'ou_x' }, action: { value: { ns: 'dshconfirm' } } },
  }
  await bridge.handleCardCallback(payload)
  assert.equal(calls.length, 0)
  await ws.invoke(payload, { needCheck: false })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].event_id, 'evt')
  assert.equal(calls[0].tenant_key, 'app-tenant')
  payload.header.app_id = 'other'
  await ws.invoke(payload, { needCheck: false })
  assert.equal(calls.length, 1)
})

test('private cards send through open_id and reuse the operation uuid', async () => {
  const api = new FeishuApi({})
  api.request = async (method, path, body, attempt, signal) => {
    assert.ok(signal instanceof AbortSignal)
    assert.equal(method, 'POST')
    assert.equal(path, '/open-apis/im/v1/messages?receive_id_type=open_id')
    assert.deepEqual(body, { receive_id: 'ou_x', msg_type: 'interactive', content: '{}', uuid: 'op-id' })
    return { data: { message_id: 'om_1' } }
  }
  assert.equal(await api.sendPrivateCard('ou_x', {}, 'op-id'), 'om_1')
  await assert.rejects(api.sendPrivateCard('oc_g', {}, 'op-id'))
  await assert.rejects(api.sendPrivateCard('ou_x', {}, ''))
  api.request = async () => ({ data: {} })
  await assert.rejects(api.sendPrivateCard('ou_x', {}, 'op-id'), /message_id/)
})

test('group cards keep chat_id delivery and CardKit references', async () => {
  const api = new FeishuApi({})
  const cards = []
  api.request = async (method, path, body) => {
    assert.equal(method, 'POST')
    assert.equal(path, '/open-apis/im/v1/messages?receive_id_type=chat_id')
    assert.equal(body.receive_id, 'oc_group')
    assert.equal(body.msg_type, 'interactive')
    assert.equal(Object.hasOwn(body, 'uuid'), false)
    cards.push(JSON.parse(body.content))
    return { data: { message_id: 'om_group' } }
  }
  assert.equal(await api.sendInteractive('oc_group', { elements: [] }), 'om_group')
  assert.equal(await api.sendCard('oc_group', 'card_xyz'), 'om_group')
  assert.deepEqual(cards, [{ elements: [] }, { type: 'card', data: { card_id: 'card_xyz' } }])
})
