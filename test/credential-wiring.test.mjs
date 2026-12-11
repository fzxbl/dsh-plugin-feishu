import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, internals } from '../lib/index.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const TEMPLATE = '${credential:FEISHU_APP_SECRET}'

/** 假 ctx：只实现 apply 用到的 on / inject，并抓住状态路由的 handler。 */
function harness({ service, bots } = {}) {
  const handlers = new Map()
  const pending = []
  let statusRoute
  const created = []
  const original = internals.createBridge
  internals.createBridge = (options) => {
    const bridge = {
      options,
      start: async () => {},
      stop: async () => {},
      turnOf: () => undefined,
      identityOf: () => undefined,
    }
    created.push(bridge)
    return bridge
  }
  const on = (name, fn) => {
    if (!handlers.has(name)) handlers.set(name, [])
    handlers.get(name).push(fn)
    return () => {}
  }
  const ctx = {
    on,
    inject(names, fn) {
      const name = names[0]
      if (name === 'credentials') {
        if (service) return fn({ credentials: service, on })
        pending.push(fn)
      } else if (name === 'webServer') {
        return fn({ webServer: { register: (route) => { statusRoute = route; return () => {} } } })
      }
      return undefined
    },
  }
  const config = {
    logDir: mkdtempSync(join(tmpdir(), 'feishu-wiring-')),
    bots: bots || { cli_a: { name: 'a', appSecret: TEMPLATE } },
  }
  const dispose = apply(ctx, config)
  return {
    created,
    emit: (name, ...args) => (handlers.get(name) || []).forEach((fn) => fn(...args)),
    provide: (svc) => pending.forEach((fn) => fn({ credentials: svc, on })),
    async status() {
      let body = ''
      await statusRoute.handler({ method: 'GET' }, { writeHead() {}, end(text) { body = text } })
      return JSON.parse(body).bots
    },
    close() {
      dispose()
      internals.createBridge = original
    },
  }
}

function countingService(table, onResolve) {
  const calls = []
  return {
    calls,
    async resolve(ref) {
      calls.push(ref)
      if (onResolve) return onResolve(ref)
      return ref in table ? { value: table[ref] } : undefined
    },
  }
}

test('credentials 服务就绪：模板解析后用真实 secret 建连，状态不含 secret', async () => {
  const service = countingService({ FEISHU_APP_SECRET: 'real-secret' })
  const h = harness({ service })
  try {
    await tick()
    assert.equal(h.created.length, 1)
    assert.equal(h.created[0].options.config.appSecret, 'real-secret')
    assert.ok(!JSON.stringify(await h.status()).includes('real-secret'))
  } finally { h.close() }
})

test('ref 未配置：状态 error 且带 ref 名，不建连', async () => {
  const h = harness({ service: countingService({}) })
  try {
    await tick()
    assert.equal(h.created.length, 0)
    const [bot] = await h.status()
    assert.equal(bot.state, 'error')
    assert.match(bot.error, /FEISHU_APP_SECRET/)
  } finally { h.close() }
})

test('credentials 服务尚未注入：状态 connecting、无错误；服务晚到后自动重建并建连', async () => {
  const h = harness()
  try {
    await tick()
    const [bot] = await h.status()
    assert.equal(bot.state, 'connecting')
    assert.equal(bot.error, undefined)
    assert.equal(h.created.length, 0)

    h.provide(countingService({ FEISHU_APP_SECRET: 'late' }))
    await tick()
    assert.equal(h.created.length, 1)
    assert.equal(h.created[0].options.config.appSecret, 'late')
  } finally { h.close() }
})

test('credentials/reference-updated：被引用的 ref 触发重建，无关 ref 不触发', async () => {
  const service = countingService({ FEISHU_APP_SECRET: 'v1' })
  const h = harness({ service })
  try {
    await tick()
    assert.equal(service.calls.length, 1)

    h.emit('credentials/reference-updated', 'OTHER_REF')
    await tick()
    assert.equal(service.calls.length, 1)
    assert.equal(h.created.length, 1)

    h.emit('credentials/reference-updated', 'FEISHU_APP_SECRET')
    await tick()
    assert.equal(service.calls.length, 2)
    assert.equal(h.created.length, 2)
  } finally { h.close() }
})

test('过期的解析失败不会盖掉新一轮的状态', async () => {
  const gates = []
  const service = countingService({}, () => new Promise((resolve) => gates.push(resolve)))
  const h = harness({ service })
  try {
    await tick()
    assert.equal(gates.length, 1)
    h.emit('credentials/reference-updated', 'FEISHU_APP_SECRET') // 重建：第二轮解析开始
    await tick()
    assert.equal(gates.length, 2)

    gates[0](undefined) // 第一轮（已过期）失败
    await tick()
    assert.equal((await h.status())[0].state, 'connecting')
    assert.equal(h.created.length, 0)

    gates[1]({ value: 'v2' })
    await tick()
    assert.equal(h.created.length, 1)
    assert.equal(h.created[0].options.config.appSecret, 'v2')
    assert.equal((await h.status())[0].state, 'connecting')
  } finally { h.close() }
})

test('launch 抛错：状态置 error（带消息、不带 secret），不抛未处理拒绝', async () => {
  const service = countingService({ FEISHU_APP_SECRET: 'real-secret' })
  const h = harness({ service })
  const original = internals.createBridge
  try {
    // 第二次起让构造抛错：触发一次重建
    internals.createBridge = () => { throw new Error('boom') }
    h.emit('credentials/reference-updated', 'FEISHU_APP_SECRET')
    await tick()
    const [bot] = await h.status()
    assert.equal(bot.state, 'error')
    assert.match(bot.error, /boom/)
    assert.ok(!JSON.stringify(bot).includes('real-secret'))
  } finally { internals.createBridge = original; h.close() }
})
