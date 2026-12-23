import { AppRegistration, registerRoute } from './register-app.js'
import { registerStatusRoute } from './status-route.js'
import { createCallbackServerManager } from './card-callback-server.js'
import { Config } from './schema.js'
import { botStatePath, describeConfig, readField, resolveBots, resolveConfig } from './config.js'
import { createLog } from './log.js'
import { referencedCredentials, resolveTemplates } from './credentials.js'
import { webApi } from './web-sessions.js'
import { FeishuBridge } from './bridge.js'
import { registerFeishuTools } from './tools.js'
import { registerFeishuAgentPredicate } from './feishu-agent.js'
import { registerTurnIdentity } from './turn-identity.js'

/**
 * dsh-plugin-feishu 插件入口。
 *
 * 这是一个 DSH（DeepSeek Harness）插件：装进 profile 后由 dsh 的 cordis 加载，
 * 在 dsh 进程内直接驱动 Agent（不需要另起 daemon、不需要公网回调地址），
 * 通过飞书长连接（WebSocket）收发消息。
 */

export const name = 'dsh-plugin-feishu'

/** 需要宿主提供的服务：agents（AgentRegistry）。缺它就不 apply。 */
export const inject = ['agents']

export { Config }

/** 宿主没有 appExit 服务时的兜底退出；测试换掉它。 */
export const internals = {
  /** 构造一台机器人的连接；测试换掉它以免真连飞书 */
  createBridge(options) {
    return new FeishuBridge(options)
  },
  exit(code) {
    process.exitCode = code
    process.exit(code)
  },
}

/**
 * store=postgres 时启动失败是致命的：k8s 存活探针只看 GET /，进程留着就永远不会被重启，
 * 机器人会一直不可用。默认让进程以 1 退出、由编排层重启：优先用 dsh 的 appExit（dsh-cmdline
 * 提供，会有序 dispose 其它插件，例如会话事件插件把缓冲 flush 进 PG），没有才直接 process.exit。
 * 测试用 setFatalHandler 换掉。
 */
export function defaultFatalHandler(error, ctx) {
  let appExit
  try {
    appExit = ctx?.get?.('appExit')
  } catch {
    appExit = undefined
  }
  if (typeof appExit === 'function') {
    appExit(1)
    return
  }
  internals.exit(1)
}

let onFatal = defaultFatalHandler

export function setFatalHandler(handler) {
  onFatal = typeof handler === 'function' ? handler : onFatal
}

/** 启动前校验存储配置：返回错误文案；没问题返回 undefined。必须在构造任何 bridge 之前调用。 */
export function checkStoreConfig(values) {
  if (values.store === 'postgres' && !String(values.postgresUrl || '').trim()) {
    return 'store=postgres 需要填写 postgresUrl'
  }
  return undefined
}

/**
 * 启动一台机器人并处理失败。file 存储保持上游行为（只记日志，进程照常）；
 * postgres 存储失败（load 被拒等）= 状态置 error + 致命退出，不能带着空映射或不可用的机器人活着。
 */
export function startInstance(instance, { store, spec, label, scoped, statuses, ctx }) {
  return instance.start().catch((error) => {
    scoped.error('飞书机器人启动失败', { error: String(error) })
    if (store !== 'postgres') return
    statuses.set(spec.key, { appId: spec.appId, name: label, state: 'error', error: String(error), since: Date.now() })
    onFatal(error, ctx)
  })
}

/**
 * 解析一台机器人的 appSecret：字面量原样返回；含 `${credential:NAME}` 时经 credentials 服务解析。
 * 失败（无服务 / ref 未配置）直接抛出，文案带 ref 名、不带值；状态由调用方在确认
 * 仍是当前一轮（generation 未变）后再写，避免过期的失败盖掉新一轮的状态。
 * 解析后的值只返回给调用方，不写回配置或状态。
 */
export async function resolveBotSecret(spec, credentials) {
  if (referencedCredentials(spec.appSecret).length === 0) return spec.appSecret
  return resolveTemplates(spec.appSecret, credentials, `bots.${spec.appId || spec.key}.appSecret`)
}

/** 插件页保存后等这么久再重建，避免用户连续改几个字段时反复连断 */
const REBUILD_DELAY_MS = 300

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config
 */
export function apply(ctx, config) {
  const raw = config || {}
  const log = createLog(ctx, () => Boolean(readField(raw.debug, false)), {
    // 落盘位置每次写时重新算会太贵，所以启动读一次；改目录后重建插件即可生效
    dir: readField(raw.logDir, '') || undefined,
    maxBytes: Number(readField(raw.logMaxBytes, 0)) || undefined,
  })

  /** 每台机器人一条长连接：键 = App ID */
  const bridges = new Map()
  /**
   * 每台机器人的连接状态，界面上的绿灯与状态灯都读它：
   * missing（缺凭证）| connecting | online | reconnecting | error | stopped
   * @type {Map<string, { appId: string, name: string, state: string, error?: string, since: number }>}
   */
  const statuses = new Map()
  let appliedKey
  let timer
  /** credentials 服务（可选依赖）；缺它只影响含模板的 appSecret */
  let credentials
  /** 每次 stopBridges 自增：异步解析凭证期间被重建/卸载的启动要作废 */
  let generation = 0
  /** 当前被 appSecret 引用的凭证名，轮换时据此判断是否重启 */
  let usedRefs = new Set()

  /** 一次性读齐所有 volatile 字段：半个旧值半个新值会连错账号 */
  const readAll = () => ({
    bots: readField(raw.bots, {}),
    appId: readField(raw.appId, ''),
    appSecret: readField(raw.appSecret, ''),
    domain: readField(raw.domain, ''),
    workdir: readField(raw.workdir, ''),
    // agentPreset / permissionPreset 之前漏在这里：建会话时永远读到空值，
    // 插件页填了也当没填。漏读是沉默失败，补上并保持和其它字段同一份快照。
    busyMessageMode: readField(raw.busyMessageMode, 'queue'),
    agentPreset: readField(raw.agentPreset, ''),
    permissionPreset: readField(raw.permissionPreset, ''),
    allowedOpenIds: readField(raw.allowedOpenIds, []),
    requireMentionInGroup: readField(raw.requireMentionInGroup, true),
    groupHistoryCount: readField(raw.groupHistoryCount, 0),
    allowGroupHistoryTool: readField(raw.allowGroupHistoryTool, false),
    includeBotMessages: readField(raw.includeBotMessages, true),
    groupReplyMode: readField(raw.groupReplyMode, 'quote'),
    finalOnly: readField(raw.finalOnly, true),
    conversationUrl: readField(raw.conversationUrl, ''),
    replyBodyMode: readField(raw.replyBodyMode, 'final'),
    showReasoning: readField(raw.showReasoning, false),
    // 新增字段同样要进快照：漏读 = 插件页填了也永远不生效（agentPreset 就栽过这一次）
    resolveSenderName: readField(raw.resolveSenderName, true),
    askTimeoutMs: readField(raw.askTimeoutMs, 600000),
    // 飞书审批应用：审批定义号 + 可选控件 id，同样必须进快照，否则插件页填了不生效
    approvalCode: readField(raw.approvalCode, ''),
    approvalWidgetId: readField(raw.approvalWidgetId, ''),
    streamIntervalMs: readField(raw.streamIntervalMs, 700),
    maxReplyChars: readField(raw.maxReplyChars, 8000),
    // 表情回执 / 执行过程 / 引用展开：同样必须进快照，否则插件页填了不生效
    reactEmoji: readField(raw.reactEmoji, 'Get'),
    progressMode: readField(raw.progressMode, 'steps'),
    includeQuotedMessage: readField(raw.includeQuotedMessage, true),
    quotedMessageMaxChars: readField(raw.quotedMessageMaxChars, 8000),
    statePath: readField(raw.statePath, ''),
    // 会话映射存储后端：同样必须进快照，否则插件页选了 postgres 也永远走文件
    store: readField(raw.store, 'file'),
    postgresUrl: readField(raw.postgresUrl, ''),
    groupSessionScope: readField(raw.groupSessionScope, 'chat'),
    separateThreadSessions: readField(raw.separateThreadSessions, true),
    debug: readField(raw.debug, false),
    logDir: readField(raw.logDir, ''),
    logMaxBytes: readField(raw.logMaxBytes, 0),
    // 卡片回调命名空间 / 明文回调入口：同样必须进快照，否则插件页填了不生效
    cardNs: readField(raw.cardNs, ''),
    callbackListen: readField(raw.callbackListen, ''),
  })

  /**
   * 明文卡片回调入口（callbackListen）：一个进程一个端口，按回调里的 app_id 找机器人。
   * 用闭包读 bridges 的实时内容，配置热重建清空重建 Map 后也能找到新 bridge。
   */
  const findBridge = (appId) => {
    for (const bridge of bridges.values()) {
      if (bridge.config?.appId === appId) return bridge
    }
  }
  const callbackServers = createCallbackServerManager({ findBridge, log })

  /** 给一台机器人的日志加来源标记：多机器人时能分清是哪台在说话（落盘后也能检索） */
  const botLog = (label) => log.scope(label)

  const stopBridges = () => {
    const current = [...bridges.entries()]
    bridges.clear()
    statuses.clear()
    generation += 1
    for (const [key, instance] of current) {
      void instance.stop().catch((error) => log.warn('停止飞书机器人失败', { bot: key, error: String(error) }))
    }
  }

  const startBridges = () => {
    const values = readAll()
    appliedKey = JSON.stringify(values)
    // 地址不变时 manager 保留原 listener；先于凭证检查，缺凭证时回调也能拿到「未就绪」提示
    void callbackServers.sync(values.callbackListen)

    const specs = resolveBots(values, process.env)
    usedRefs = new Set(specs.flatMap((spec) => referencedCredentials(spec.appSecret)))
    if (specs.length === 0) {
      // 没配凭证时保持休眠：--dump-config、单测、以及只想先装上插件的人都不该被打断
      log.warn('未配置飞书应用凭证，插件保持休眠（在插件页填好后会自动生效）')
      return
    }

    // 存储配置错误在构造任何 bridge 之前拦下：首次 apply 与热重建走同一条致命路径，不会泄漏已启动的 bridge
    const storeError = checkStoreConfig(values)
    if (storeError) {
      const error = new Error(storeError)
      for (const spec of specs) {
        const label = spec.name || spec.appId.slice(0, 10) || '未命名'
        statuses.set(spec.key, { appId: spec.appId, name: label, state: 'error', error: storeError, since: Date.now() })
      }
      log.error('会话映射存储配置无效', { error: storeError })
      onFatal(error, ctx)
      return
    }

    // 多台机器人时各自落一份会话映射，避免同一个 chat 在两台之间串会话
    const shared = resolveConfig(values, process.env)
    const multi = specs.length > 1

    const startGeneration = generation
    for (const spec of specs) {
      const label = spec.name || spec.appId.slice(0, 10) || '未命名'
      if (referencedCredentials(spec.appSecret).length === 0) {
        launch(spec, spec.appSecret, label, { values, shared, multi })
        continue
      }
      // 模板：先解析再建连，解析完成前不带空 secret 连接
      statuses.set(spec.key, { appId: spec.appId, name: label, state: 'connecting', since: Date.now() })
      // credentials 服务可能晚于本插件注入（cordis 的 inject 回调在 startBridges 之后才跑）：
      // 此时只保持 connecting，不报错；服务到位后 inject 回调会重建一次。服务在但 ref 缺失仍走下面的 error。
      if (credentials === undefined || credentials === null) continue
      void resolveBotSecret(spec, credentials)
        .then((secret) => {
          if (startGeneration !== generation) return
          launch(spec, secret, label, { values, shared, multi })
        })
        .catch((error) => {
          // 过期的一轮（期间发生过重建/卸载）不许改状态
          if (startGeneration !== generation) return
          const message = String(error && error.message ? error.message : error)
          statuses.set(spec.key, { appId: spec.appId, name: label, state: 'error', error: message, since: Date.now() })
          log.error('飞书机器人启动失败', { bot: label, error: message })
        })
    }
  }

  /** 用已解析的 secret 启动一台机器人 */
  const launch = (spec, appSecret, label, { values, shared, multi }) => {
    const resolved = resolveConfig({
      ...values,
      appId: spec.appId,
      appSecret,
      statePath: multi ? botStatePath(shared.statePath, spec.appId) : values.statePath,
    }, process.env)
    const scoped = botLog(label)

    if (!resolved.enabled) {
      statuses.set(spec.key, {
        appId: spec.appId,
        name: label,
        state: 'missing',
        error: '缺少 ' + resolved.missing.join('、'),
        since: Date.now(),
      })
      scoped.warn('这台机器人缺少凭证，跳过', { missing: resolved.missing })
      return
    }
    statuses.set(spec.key, { appId: spec.appId, name: label, state: 'connecting', since: Date.now() })
    const instance = internals.createBridge({
      ctx,
      config: resolved,
      log: scoped,
      onConnectionChange: (info) => {
        const previous = statuses.get(spec.key)
        statuses.set(spec.key, {
          appId: spec.appId,
          name: label,
          state: info.state,
          error: info.error,
          since: info.since,
          ...(previous && previous.state === info.state ? { since: previous.since } : {}),
        })
      },
    })
    bridges.set(spec.key, instance)
    scoped.info('飞书机器人已启动', describeConfig(resolved))
    void startInstance(instance, { store: resolved.store, spec, label, scoped, statuses, ctx })
  }

  const rebuild = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    stopBridges()
    startBridges()
  }

  // credentials 是软依赖：缺它时含模板的 appSecret 会让对应机器人置 error，其余照常。
  // 服务晚于插件就绪时，若有机器人在等它，则重建一次。
  let started = false
  ctx.inject(['credentials'], (scoped) => {
    credentials = scoped.credentials
    // 凭证轮换：payload 是 ref 名；被引用才重启，热生效
    const stopListening = scoped.on('credentials/reference-updated', (ref) => {
      if (!usedRefs.has(String(ref))) return
      log.info('凭证已轮换，重建飞书连接', { ref: String(ref) })
      rebuild()
    })
    if (started && usedRefs.size > 0) rebuild()
    return () => {
      stopListening?.()
      credentials = undefined
    }
  })

  startBridges()
  started = true

  /**
   * 工具与提问共用的账本：只认本插件 live 池里的 agent。
   * 用闭包读 bridges 的实时内容，而不是启动时的快照 —— 配置热重建会把 Map 清空重建。
   */
  const ownerOf = (agent) => {
    for (const bridge of bridges.values()) {
      const turn = bridge.turnOf(agent)
      if (turn) return { bridge, turn, key: turn.key }
    }
    return undefined
  }
  const registry = {
    ownerOf,
    owns: (agent) => ownerOf(agent) !== undefined,
  }

  // 跨插件判据：knowledge-flow 的 /learn 应用要靠它按「当前 agent」识别飞书会话，
  // 不能靠进程级 env（本地会话会被误判成飞书）。插件卸载时注销，避免留下悬空闭包。
  const disposeAgentPredicate = registerFeishuAgentPredicate(registry.owns)
  // 共享入口应用的发卡通道，保留凭据和 token 缓存在本插件。
  const confirmKey = Symbol.for('dsh.feishu.confirmApi')
  const confirmApi = (appId) => {
    const api = findBridge(appId)?.api
    if (!api) return undefined
    return {
      send: (openId, card, uuid) => api.sendPrivateCard(openId, card, uuid),
      patch: (messageId, card) => api.patchCardMessage(messageId, card, AbortSignal.timeout(15_000)),
    }
  }
  globalThis[confirmKey] = confirmApi
  const webKey = Symbol.for('dsh.feishu.webSessions')
  const web = webApi(findBridge)
  globalThis[webKey] = web
  // 跨插件身份：dsh-feishu-identity 据此得知当前轮是谁在说话
  const disposeTurnIdentity = registerTurnIdentity((agent) => {
    for (const bridge of bridges.values()) {
      const identity = bridge.identityOf(agent)
      if (identity) return identity
    }
    return undefined
  })

  /**
   * 把 dsh 的提问接到飞书：只接管本插件会话的提问，其余一律 next() 交回去。
   *
   * prepend 不能省：浏览器侧（api/remotes）也注册了同一个 waterfall 的转发器，
   * 排在它后面的话，飞书会话的提问会先被转发到 Web UI，飞书这边永远收不到卡片。
   */
  ctx.on(
    'user-questions/request',
    async (request, next) => {
      const owner = ownerOf(request && request.agent)
      if (!owner) return next()
      return owner.bridge.askQuestions(request, owner.turn)
    },
    { prepend: true },
  )

  // 飞书工具：按来源会话可见（tools 是软依赖，缺它只影响工具面，桥接照常跑）
  ctx.inject(['tools'], (scoped) => {
    registerFeishuTools({ ctx: scoped, registry, log })
  })

  // 扫码创建应用：浏览器半侧轮询 /api/feishu.register 拿二维码与凭证。
  // webServer 是软依赖 —— CLI / 无 Web 的 profile 里没有它，插件照常跑，只是没有扫码入口。
  const registration = new AppRegistration({
    log: { info: (message, detail) => log.info(message, detail), warn: (message, detail) => log.warn(message, detail) },
  })
  let stopRegisterRoute
  let stopStatusRoute
  ctx.inject(['webServer'], (web) => {
    stopRegisterRoute = registerRoute(web.webServer, registration)
    // 连接状态：浏览器侧据此给侧栏图标点绿灯、给每台机器人显示状态
    stopStatusRoute = registerStatusRoute(web.webServer, statuses)
    return () => {
      stopStatusRoute?.()
      stopRegisterRoute?.()
      stopStatusRoute = undefined
      stopRegisterRoute = undefined
      registration.cancel()
    }
  })

  // 插件页保存配置后热重建：先断开旧连接，再按新值启动
  const onVolatileUpdate = () => {
    if (JSON.stringify(readAll()) === appliedKey) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      log.info('检测到配置变更，正在重建飞书连接')
      stopBridges()
      startBridges()
    }, REBUILD_DELAY_MS)
    // 不吊住进程退出
    if (typeof timer.unref === 'function') timer.unref()
  }
  ctx.on('loader/volatile-update', onVolatileUpdate)

  // cordis 插件可以返回 disposer：插件被卸载/进程退出时断开长连接
  return () => {
    if (timer !== undefined) clearTimeout(timer)
    stopRegisterRoute?.()
    registration.cancel()
    disposeAgentPredicate()
    disposeTurnIdentity()
    if (globalThis[webKey] === web) delete globalThis[webKey]
    if (globalThis[confirmKey] === confirmApi) delete globalThis[confirmKey]
    stopBridges()
    void callbackServers.close()
  }
}
