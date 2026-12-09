/**
 * 明文卡片回调入口：飞书卡片回调改走 HTTP、由另一个持有 encrypt_key 的服务统一接收时，
 * 对方把属于本插件（按钮 value.ns）的回调解密后 POST 到这里。
 *
 * 为什么不做签名校验：本插件进程里跑着无沙箱的模型，持有任何能伪造飞书回调的密钥都会
 * 连带削弱对方的人工确认防线；这里只处理停止与选择题这类低风险操作，只应暴露给可信的内部转发方。
 *
 * 收到的明文交给对应机器人 bridge 的 handleCardCallback，与长连接走同一套处理函数。
 */
import { createServer } from 'node:http'
import { NOT_READY_TOAST } from './bridge.js'

export const CALLBACK_PATH = '/feishu/card-callback'
/** 与转发方保持一致的请求体上限 */
const MAX_BODY_BYTES = 1 << 20
const NOT_READY = { toast: { type: 'error', content: NOT_READY_TOAST } }

/**
 * 解析 `host:port`。
 * @param {string} listen
 * @returns {{ host: string, port: number }}
 */
export function parseListen(listen) {
  const text = String(listen || '').trim()
  const index = text.lastIndexOf(':')
  const host = index > 0 ? text.slice(0, index) : ''
  const portText = index > 0 ? text.slice(index + 1) : ''
  const port = Number(portText)
  if (!host || !/^\d+$/.test(portText) || port > 65535) {
    throw new Error(`callbackListen ${JSON.stringify(text)} 非法，须为 host:port（如 0.0.0.0:3090）`)
  }
  return { host, port }
}

/**
 * 启动明文回调入口。
 * @param {{
 *   listen: string,
 *   findBridge: (appId: string) => { handleCardCallback(payload: object): Promise<object|undefined> }|undefined,
 *   log: { info: Function, warn: Function },
 * }} options
 * @returns {Promise<{ port: number, server: import('node:http').Server, close(): Promise<void> }>}
 */
export async function startCardCallbackServer({ listen, findBridge, log }) {
  const { host, port } = parseListen(listen)
  const server = createServer((req, res) => {
    void handle(req, res, findBridge, log)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  // 监听成功后的错误（如 accept 时 EMFILE）没有监听器会让整个进程崩溃：只记日志
  server.on('error', (error) => {
    log.error('飞书卡片明文回调入口出错', { host, port, error: String(error) })
  })
  const address = server.address()
  const boundPort = address && typeof address === 'object' ? address.port : port
  log.info('飞书卡片明文回调入口已监听', { host, port: boundPort, path: CALLBACK_PATH })
  return {
    port: boundPort,
    server,
    close: () => new Promise((resolve) => {
      server.close(() => resolve())
      // 转发方用 keep-alive 时空闲连接会拖住 close
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
    }),
  }
}

async function handle(req, res, findBridge, log) {
  const path = String(req.url || '').split('?')[0]
  if (path !== CALLBACK_PATH) return reply(res, 404, { error: 'not found' })
  if (req.method !== 'POST') return reply(res, 405, { error: 'method not allowed' })

  let body
  try {
    body = await readBody(req)
  } catch (error) {
    if (error && error.code === 'TOO_LARGE') return reply(res, 413, { error: 'payload too large' })
    return reply(res, 400, { error: 'bad request' })
  }

  let payload
  try {
    payload = JSON.parse(body)
  } catch {
    return reply(res, 400, { error: 'bad json' })
  }

  const appId = String((payload && payload.header && payload.header.app_id) || (payload && payload.app_id) || '')
  const bridge = appId ? findBridge(appId) : undefined
  if (!bridge) {
    log.warn('卡片回调找不到对应机器人', { appId })
    return reply(res, 200, NOT_READY)
  }
  try {
    const result = await bridge.handleCardCallback(payload)
    return reply(res, 200, result && typeof result === 'object' ? result : {})
  } catch (error) {
    log.warn('卡片回调处理失败', { appId, error: String(error) })
    return reply(res, 200, NOT_READY)
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        done = true
        const error = new Error('payload too large')
        error.code = 'TOO_LARGE'
        reject(error)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => {
      if (!done) {
        done = true
        reject(error)
      }
    })
  })
}

function reply(res, status, data) {
  const text = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * 回调入口的生命周期管理：插件热重建时按 callbackListen 决定保留、重开还是关闭 listener。
 *
 * 地址不变就保留：先关后开同一端口会撞上 EADDRINUSE，重建期间的回调也会丢。
 * 所有操作串在一条 promise 链上，保证「先关旧端口，再开新端口」的顺序。
 * 启动失败只记日志、不阻断长连接；同一地址下次 sync 时会重试。
 *
 * @param {{
 *   findBridge: (appId: string) => object|undefined,
 *   log: { info: Function, warn: Function, error: Function },
 *   start?: typeof startCardCallbackServer,
 * }} options
 * @returns {{ sync(listen: string): Promise<void>, close(): Promise<void> }}
 */
export function createCallbackServerManager({ findBridge, log, start = startCardCallbackServer }) {
  let chain = Promise.resolve()
  let current // { listen, server }

  const stopCurrent = async () => {
    if (!current) return
    const { server } = current
    current = undefined
    await server.close()
  }

  const enqueue = (step) => {
    chain = chain.then(step, step)
    return chain
  }

  return {
    sync(listen) {
      const next = String(listen || '').trim()
      return enqueue(async () => {
        if (current && current.listen === next) return
        await stopCurrent()
        if (!next) return
        try {
          current = { listen: next, server: await start({ listen: next, findBridge, log }) }
        } catch (error) {
          log.error('飞书卡片明文回调入口启动失败', { listen: next, error: String(error) })
        }
      })
    },
    close() {
      return enqueue(stopCurrent)
    },
  }
}
