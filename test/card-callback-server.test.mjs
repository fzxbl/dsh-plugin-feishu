import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { parseListen, startCardCallbackServer } from '../lib/card-callback-server.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }
const NOT_READY = { toast: { type: 'error', content: '机器人未就绪，请稍后重试' } }

function event(value) {
  return {
    schema: '2.0',
    header: { event_type: 'card.action.trigger', app_id: 'cli_x' },
    event: { operator: { open_id: 'ou_1' }, action: { tag: 'button', value } },
  }
}

async function withServer(findBridge, run) {
  const server = await startCardCallbackServer({ listen: '127.0.0.1:0', findBridge, log: silentLog })
  try {
    await run(`http://127.0.0.1:${server.port}`, server)
  } finally {
    await server.close()
  }
}

const post = (base, body, path = '/feishu/card-callback') =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body })

test('停止回调交给对应 bridge，响应原样写回', async () => {
  const seen = []
  const bridge = { handleCardCallback: async (payload) => { seen.push(payload); return { toast: { type: 'info', content: 'ok' } } } }
  await withServer((appId) => (appId === 'cli_x' ? bridge : undefined), async (base) => {
    const res = await post(base, JSON.stringify(event({ dshstop: 'oc_1', ns: 'dsh' })))
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /application\/json/)
    assert.deepEqual(await res.json(), { toast: { type: 'info', content: 'ok' } })
    assert.deepEqual(seen, [event({ dshstop: 'oc_1', ns: 'dsh' })])
  })
})

test('拍平形状（顶层 app_id）也能找到 bridge', async () => {
  const bridge = { handleCardCallback: async () => ({ toast: { type: 'info', content: 'flat' } }) }
  await withServer((appId) => (appId === 'cli_x' ? bridge : undefined), async (base) => {
    const res = await post(base, JSON.stringify({ app_id: 'cli_x', action: { value: { dshstop: 'oc_1' } } }))
    assert.deepEqual(await res.json(), { toast: { type: 'info', content: 'flat' } })
  })
})

test('处理结果为 undefined 时回 {}', async () => {
  await withServer(() => ({ handleCardCallback: async () => undefined }), async (base) => {
    const res = await post(base, JSON.stringify(event({ dshstop: 'oc_1' })))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), {})
  })
})

test('未知 app_id 回未就绪 toast', async () => {
  await withServer(() => undefined, async (base) => {
    const res = await post(base, JSON.stringify(event({ dshstop: 'oc_1' })))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), NOT_READY)
  })
})

test('bridge 处理抛错时回未就绪 toast', async () => {
  await withServer(() => ({ handleCardCallback: async () => { throw new Error('boom') } }), async (base) => {
    const res = await post(base, JSON.stringify(event({ dshstop: 'oc_1' })))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), NOT_READY)
  })
})

test('坏 JSON 回 400；GET 回 405；其他路径 404；超过 1 MiB 回 413', async () => {
  await withServer(() => undefined, async (base) => {
    assert.equal((await post(base, '{not json')).status, 400)
    assert.equal((await fetch(base + '/feishu/card-callback')).status, 405)
    assert.equal((await post(base, '{}', '/other')).status, 404)
    const big = JSON.stringify({ pad: 'x'.repeat(1024 * 1024) })
    assert.equal((await post(base, big)).status, 413)
  })
})

test('close 后端口释放', async () => {
  const server = await startCardCallbackServer({ listen: '127.0.0.1:0', findBridge: () => undefined, log: silentLog })
  const port = server.port
  await server.close()
  await new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', () => probe.close(resolve))
  })
})

test('parseListen 解析与报错', () => {
  assert.deepEqual(parseListen('0.0.0.0:3090'), { host: '0.0.0.0', port: 3090 })
  assert.deepEqual(parseListen('127.0.0.1:0'), { host: '127.0.0.1', port: 0 })
  for (const bad of ['3090', 'a:b', '', ':3090', '0.0.0.0:70000']) {
    assert.throws(() => parseListen(bad), /callbackListen/, bad)
  }
})

import { createCallbackServerManager } from '../lib/card-callback-server.js'

/** 假启动函数：记录每次启动 / 关闭，不真正占端口 */
function fakeStarter() {
  const events = []
  const start = async ({ listen }) => {
    events.push(['start', listen])
    return { port: 1, close: async () => { events.push(['close', listen]) } }
  }
  return { events, start }
}

test('callbackListen 为空时不监听', async () => {
  const { events, start } = fakeStarter()
  const manager = createCallbackServerManager({ findBridge: () => undefined, log: silentLog, start })
  await manager.sync('')
  await manager.close()
  assert.deepEqual(events, [])
})

test('热重建且 callbackListen 不变时不重启 listener', async () => {
  const { events, start } = fakeStarter()
  const manager = createCallbackServerManager({ findBridge: () => undefined, log: silentLog, start })
  await manager.sync('0.0.0.0:3090')
  await manager.sync('0.0.0.0:3090')
  assert.deepEqual(events, [['start', '0.0.0.0:3090']])
  await manager.close()
})

test('callbackListen 变化时先关旧端口再开新端口；置空即关闭', async () => {
  const { events, start } = fakeStarter()
  const manager = createCallbackServerManager({ findBridge: () => undefined, log: silentLog, start })
  manager.sync('0.0.0.0:3090')
  manager.sync('0.0.0.0:3091')
  await manager.sync('')
  assert.deepEqual(events, [
    ['start', '0.0.0.0:3090'],
    ['close', '0.0.0.0:3090'],
    ['start', '0.0.0.0:3091'],
    ['close', '0.0.0.0:3091'],
  ])
})

test('启动失败只记日志，之后同一地址可重试', async () => {
  const errors = []
  let attempts = 0
  const start = async () => {
    attempts += 1
    if (attempts === 1) throw new Error('EADDRINUSE')
    return { port: 1, close: async () => {} }
  }
  const log = { ...silentLog, error: (message, detail) => errors.push([message, detail]) }
  const manager = createCallbackServerManager({ findBridge: () => undefined, log, start })
  await manager.sync('0.0.0.0:3090')
  assert.equal(errors.length, 1)
  await manager.sync('0.0.0.0:3090')
  assert.equal(attempts, 2)
  await manager.close()
})

test('真实端口：同地址热重建后仍可访问', async () => {
  const manager = createCallbackServerManager({
    findBridge: () => ({ handleCardCallback: async () => ({ toast: { type: 'info', content: 'ok' } }) }),
    log: silentLog,
  })
  const probe = await startCardCallbackServer({ listen: '127.0.0.1:0', findBridge: () => undefined, log: silentLog })
  const port = probe.port
  await probe.close()
  await manager.sync(`127.0.0.1:${port}`)
  await manager.sync(`127.0.0.1:${port}`)
  const res = await post(`http://127.0.0.1:${port}`, JSON.stringify(event({ dshstop: 'oc_1' })))
  assert.deepEqual(await res.json(), { toast: { type: 'info', content: 'ok' } })
  await manager.close()
})

test('listen 之后 server 再报错只记日志，不让进程崩溃', async () => {
  const errors = []
  const log = { ...silentLog, error: (message, detail) => errors.push([message, detail]) }
  const server = await startCardCallbackServer({ listen: '127.0.0.1:0', findBridge: () => undefined, log })
  try {
    server.server.emit('error', new Error('EMFILE'))
    assert.equal(errors.length, 1)
    assert.match(String(errors[0][1].error), /EMFILE/)
  } finally {
    await server.close()
  }
})
