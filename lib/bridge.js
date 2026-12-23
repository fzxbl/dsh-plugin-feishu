import { setTimeout as delay } from 'node:timers/promises'
import * as larkModule from '@larksuiteoapi/node-sdk'
import { AgentPool, subscribeAgent } from './agents.js'
import { executeCommand, parseCommand } from './commands.js'
import { autoSyncSlashCommands } from './slash-commands.js'
import { FeishuApi } from './feishu-api.js'
import { chatOfKey, conversationKey, extractItemText, normalizeEvent } from './inbound.js'
import { isOwnMessage, prepareGroupHistory } from './group-history.js'
import { webActive } from './web-sessions.js'
import { SerialQueue } from './queue.js'
import { QuestionHub } from './questions.js'
import { FeishuApprovalClient } from './approval.js'
import { ReplyCard } from './reply-card.js'
import { conversationLink } from './card.js'
import { CardRegistry, cardRegistryPath, sweepStaleCards } from './card-registry.js'
import { ReactionManager } from './reaction.js'
import { createSessionStore, normalizeOwner } from './session-store.js'
import { createTrace } from './trace.js'
import { createUserMessage } from './user-message.js'

// 同时兼容 CJS 默认导出与 ESM 命名导出两种形态
const lark = larkModule.default || larkModule

/** 去重窗口：飞书会重投事件，按 message_id 挡住重复处理 */
const SEEN_LIMIT = 1000
/** 回调到达时该机器人的长连接还没就绪（或已停止）：HTTP 入口与 bridge 共用这句提示 */
export const NOT_READY_TOAST = '机器人未就绪，请稍后重试'
/** 不支持的消息类型提示的静默窗口（毫秒），避免用户连发图片时被刷屏 */
const UNSUPPORTED_HINT_INTERVAL_MS = 60000
/** 飞书用户名缓存时长：姓名几乎不变，但通讯录接口有频率限制，不能每条消息都查 */
const NAME_CACHE_MS = 10 * 60 * 1000
/** 内容去重窗口：同一条文字在窗口内重复进来只处理一次（飞书重投 / 用户手抖连发） */
const CONTENT_DEDUPE_TTL_MS = 5000
/** 引用消息展开的默认上限（字符） */
const DEFAULT_QUOTED_MESSAGE_MAX_CHARS = 8000
/** 插件停止时收尾卡片的最长等待：接口挂住也不能让插件卸载卡死 */
const LIVE_CARD_CLOSE_TIMEOUT_MS = 2500
/** 卡片心跳超过这么久没写成功，就认定「假活」，强制翻成已中断 */
const CARD_STALE_MS = 3 * 60 * 1000
/** 巡检间隔：不用太勤，只在心跳已经不正常时才动手 */
const CARD_WATCHDOG_INTERVAL_MS = 60 * 1000
/** 服务重启后清扫残留卡片时给用户的解释 */
const SWEEP_NOTE = '服务重启中，本轮回复已中断'
/** 卡片停在「回复中」时给用户的解释（与 pi-feishu-bridge 同一口径） */
const INTERRUPTED_NOTE = '服务重启中，本轮回复已中断，请重发这条消息'
/** ptc 预设的子调用事件：真正干活的工具藏在 run_code 里，只有这两个事件能看到 */
const PTC_DISPATCH_START = 'tool/ptc-dispatch-start'
const PTC_DISPATCH_END = 'tool/ptc-dispatch'
/** 子agent 唤醒轮的卡片标题前缀（R3）；后面拼 ` · <子agent 会话 id 前 6 位>` */
const SUBAGENT_WAKE_TITLE = '子agent 回来了'
/** 定时任务轮的卡片标题；查得到任务标题时拼成 `定时任务：<title>` */
const SCHEDULE_TITLE = '定时任务'
/** 任务标题进卡片标题前截断，避免一张卡顶着一长串标题 */
const SCHEDULE_TITLE_MAX_CHARS = 60
/** dsh-schedule 的变更通知（inject 送达，不是任务投递）：不出卡 */
const SCHEDULE_CHANGE_PREFIX = '[SCHEDULE CHANGE]'
/** 非 live 会话的定时任务轮用独立的卡片键：与 chat 的入站会话键分开，不碰 chat 的当前绑定 */
const SCHEDULE_KEY_PREFIX = 'schedule:'
/** 定时任务按会话反查 chat 的最长等待：超时就不推（反查不阻塞投递，见 onScheduleResolve） */
const SCHEDULE_LOOKUP_TIMEOUT_MS = 2000
/** 反查期间排队的事件上限：正常只有 claimed 加几帧，超了说明反查异常慢，直接放弃 */
const SCHEDULE_PENDING_EVENTS_MAX = 500
/** withTimeout 超时时的哨兵值 */
const LOOKUP_TIMED_OUT = Symbol('lookup-timed-out')

/**
 * 飞书 <-> dsh 的桥。
 *
 * 数据流：
 *   飞书 WS 事件 -> normalizeEvent -> 每会话串行队列 -> agent.followup
 *   agent 流式事件 -> ReplyCard -> CardKit 局部更新 -> 飞书卡片
 *
 * 设计要点：
 * 1. 事件回调必须立刻返回（飞书 3 秒内要 ack），实际处理全部丢进队列异步执行。
 * 2. 同一会话串行：连发多条消息不会让两条消息同时驱动同一轮次。
 * 3. 只有本插件投递的轮次才推卡片（expectTurn），避免 web 端在同一会话里
 *    手动对话时凭空多出一张飞书卡片。
 */
export class FeishuBridge {
  constructor(options) {
    const settings = options || {}
    this.ctx = settings.ctx
    this.config = settings.config
    this.log = settings.log
    /** 关键链路追踪：debug 关闭时是空函数（见 lib/trace.js） */
    this.trace = createTrace({ config: this.config })

    this.api = new FeishuApi({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      domain: this.config.domain,
      log: this.log,
    })
    this.store = createSessionStore(this.config, this.log)
    this.queue = new SerialQueue()
    this.agents = new AgentPool({
      ctx: this.ctx,
      config: this.config,
      store: this.store,
      log: this.log,
      onFrame: (key, frame) => this.onFrame(key, frame),
      onIdle: (key) => this.onIdle(key),
      onError: (key, error) => this.onError(key, error),
      onClaimed: (key, payload) => this.onClaimed(key, payload),
    })

    /** @type {Map<string, ReplyCard>} 当前这一轮的卡片 */
    this.cards = new Map()
    /** @type {Map<string, { chatId: string, chatType: string, openId: string, threadId: string, title: string, at: number, senderName?: string, sessionId?: string }>} 最近一条消息的会话信息 */
    this.turns = new Map()
    /**
     * 本插件认领、尚在等待结果的轮次：会话键 -> 认领记录。
     * @type {Map<string, { turns: Set<number>, wildcard: boolean, title?: string }>}
     */
    this.expectTurn = new Map()
    /**
     * `/new` 执行者：下一次新建会话时作为会话主人（只在内存，Pod 重建后改为下一条消息的发送人）。
     * @type {Map<string, import('./session-store.js').Owner>}
     */
    this.pendingOwners = new Map()
    /**
     * 每个会话「当前轮发起人」的身份快照：会话键 -> turn 记录。
     * turns 每条消息都会被覆盖，群里中途插话会改掉发送人；身份必须钉在发起人身上。
     * @type {Map<string, object>}
     */
    this.initiators = new Map()
    /** 飞书侧的人机问答：把 dsh 的提问发成卡片，等按钮点击或文字作答 */
    this.questions = new QuestionHub({ api: this.api, log: this.log, config: this.config })
    /** 飞书审批应用：模型通过工具建单 / 查单，这里只做 API 封装，不接管 dsh 的 approval/request */
    this.approval = new FeishuApprovalClient({ api: this.api, log: this.log, config: this.config })
    /** 飞书侧表情回执：收到挂「收到」，跑完换完成 / 失败（留空即关闭） */
    this.reactions = new ReactionManager({
      api: this.api,
      log: this.log,
      ackEmoji: this.config.reactEmoji,
    })
    /** @type {Set<import('./reply-card.js').ReplyCard>} 在册卡片：插件停止时统一收尾 */
    this.liveCards = new Set()
    /** 在跑卡片的持久化在册表：进程崩了也能在下次启动时把假活的卡翻成已中断 */
    this.registry = new CardRegistry(cardRegistryPath(this.config.statePath, this.config.appId), this.log)
    /** 巡检定时器：专门抓「心跳还在、但接口一直失败」的假活卡片 */
    this.cardWatchdog = undefined
    /** @type {Map<string, string[]>} 会话键 -> 还在等结果的消息（用于结算表情） */
    this.awaitingReactions = new Map()
    /** @type {Map<string, { text: string, at: number }>} 会话键 -> 最近处理过的正文 */
    this.recentContent = new Map()
    /** @type {(() => void)|undefined} session/event 监听的注销函数 */
    this.offSessionEvent = undefined
    /** @type {(() => void)|undefined} schedule/resolve-agent 瀑布监听的注销函数 */
    this.offScheduleResolve = undefined
    /**
     * 定时任务推送盯着的会话：dsh sessionId -> 监听记录。
     * 只收录不在 live 池里的会话；反查 chat 期间是 pending，查不到就摘掉（见 watchSchedule）。
     * @type {Map<string, { key: string, sessionId: string, agent: any, disposers: Function[], state: 'pending'|'ready'|'released', queue: Function[], scheduleTurns: Set<number> }>}
     */
    this.scheduleWatches = new Map()
    /** 反查 chat 的超时（毫秒）；单测可调小 */
    this.scheduleLookupTimeoutMs = SCHEDULE_LOOKUP_TIMEOUT_MS
    /** @type {Map<string, { name: string, at: number }>} open_id -> 姓名缓存（仅在开启姓名解析时使用） */
    this.names = new Map()
    /** @type {Set<string>} 已处理过的 message_id */
    this.seen = new Set()
    /** @type {Map<string, number>} 上次「不支持的消息类型」提示时间 */
    this.hinted = new Map()

    this.wsClient = undefined
    /** HTTP 明文回调用的分发器：长连接建立时创建，只注册 card.action.trigger（见 handleCardCallback） */
    this.cardDispatcher = undefined
    this.botOpenId = ''
    this.stopped = false
    /** 长连接状态：connecting | online | reconnecting | error | stopped */
    this.connection = 'connecting'
    /** @type {string|undefined} 最近一次错误 */
    this.connectionError = undefined
    /** @type {((state: { state: string, error?: string, since: number }) => void)|undefined} */
    this.onConnectionChange = settings.onConnectionChange
  }

  /** 更新长连接状态并通知外面（插件用它给界面推状态灯） */
  setConnection(state, error) {
    if (state === this.connection && error === this.connectionError) return
    this.connection = state
    this.connectionError = error
    if (typeof this.onConnectionChange === 'function') {
      try {
        this.onConnectionChange({ state, error, since: Date.now() })
      } catch (notifyError) {
        this.log.warn('上报长连接状态失败', { error: String(notifyError) })
      }
    }
  }

  /** 启动：载入会话映射 -> 查机器人信息 -> 建立飞书长连接。 */
  async start() {
    await this.store.load()
    // 上次进程留下的「回复中」卡片：先清扫再连飞书，用户一进来就看到真相（NFR-2③）
    await this.registry.load()
    await sweepStaleCards(this.registry, this.api, this.log, SWEEP_NOTE)

    try {
      const bot = await this.api.botInfo()
      this.botOpenId = bot.open_id || ''
      this.log.info('飞书机器人信息已获取', { app: bot.app_name || '', botOpenId: this.botOpenId })
    } catch (error) {
      // 群聊里判断「是否 @ 我」依赖 botOpenId；拿不到就降级，不阻断启动
      this.log.warn('获取机器人信息失败，群聊 @ 判定将失效', { error: String(error) })
    }

    if (this.stopped) return

    // 把支持的指令注册到飞书输入框的「/」面板；失败只记日志，不影响长连接
    autoSyncSlashCommands(this.api, { log: this.log, key: this.config.appId })

    const dispatcher = this.createEventDispatcher()
    // HTTP 明文回调入口只认卡片回调：与长连接共用处理函数，但不带消息事件
    this.cardDispatcher = this.createCardDispatcher()

    this.wsClient = new lark.WSClient({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      domain: this.config.domain,
      loggerLevel: lark.LoggerLevel.error,
      // 状态回调都往插件里报，界面据此亮「已连接」绿灯；凭据错了会在 onError 里体现
      onReady: () => {
        this.setConnection('online')
        this.log.info('飞书长连接已就绪')
      },
      onReconnecting: () => {
        this.setConnection('reconnecting')
        this.log.warn('飞书长连接断开，正在重连')
      },
      onReconnected: () => {
        this.setConnection('online')
        this.log.info('飞书长连接已恢复')
      },
      onError: (error) => {
        this.setConnection('error', error instanceof Error ? error.message : String(error))
        this.log.error('飞书长连接错误', { error: String(error) })
      },
    })
    this.wsClient.start({ eventDispatcher: dispatcher })

    // 会话事件是本插件「执行过程清单」的唯一数据源：tool/call 记开始、tool/result 记结果。
    // 只监听不分发：事件里带的是全局会话，按 session.id 过滤出本项目投递的那些。
    if (typeof this.ctx.on === 'function') {
      this.offSessionEvent = this.ctx.on('session/event', (session, event) => {
        this.onSessionEvent(session, event)
      })
    }
    // 定时任务到点：dsh-schedule 先经这个瀑布拿目标会话的 agent，再 followup。这里只旁听结果
    this.listenSchedules()
    this.startCardWatchdog()
    this.log.info('飞书长连接已启动', {
      domain: this.config.domain,
      workdir: this.config.workdir,
      statePath: this.config.statePath,
      requireMentionInGroup: this.config.requireMentionInGroup,
      allowedOpenIds: this.config.allowedOpenIds.length,
    })
  }

  /** 停止：断开长连接、清定时器、中断在跑的轮次。 */
  async stop() {
    this.stopped = true
    this.cardDispatcher = undefined
    this.stopCardWatchdog()
    this.setConnection('stopped')
    // 先结算等待中的提问，再断连接：否则挂着的 Promise 永远等不到答案
    this.questions.cancelAll('飞书桥接已停止')
    // 先把在册卡片翻成「已中断」再断连接：否则卡片会永久停在「回复中」
    await this.finishLiveCards()
    await this.reactions.clear()
    if (typeof this.offSessionEvent === 'function') {
      try {
        this.offSessionEvent()
      } catch (error) {
        this.log.debug('注销会话事件监听失败（忽略）', { error: String(error) })
      }
      this.offSessionEvent = undefined
    }
    if (typeof this.offScheduleResolve === 'function') {
      try {
        this.offScheduleResolve()
      } catch (error) {
        this.log.debug('注销定时任务监听失败（忽略）', { error: String(error) })
      }
      this.offScheduleResolve = undefined
    }
    for (const sessionId of [...this.scheduleWatches.keys()]) this.releaseScheduleWatch(sessionId)
    for (const card of this.cards.values()) card.dispose()
    this.cards.clear()
    this.agents.disposeAll()
    try {
      if (this.wsClient && typeof this.wsClient.close === 'function') await this.wsClient.close()
    } catch (error) {
      this.log.warn('关闭飞书长连接失败', { error: String(error) })
    }
    // 文件版先落盘；PG 版写入已串行入库，close 等写完并关连接池
    if (typeof this.store.save === 'function') await this.store.save()
    await this.store.close()
    this.log.info('飞书桥接已停止')
  }

  /** 飞书事件入口：只做归一化、去重、入队，绝不在这里 await 业务逻辑。 */
  onEvent(raw) {
    try {
      const event = normalizeEvent(raw, {
        botOpenId: this.botOpenId,
        requireMentionInGroup: this.config.requireMentionInGroup,
      })

      if (event.kind === 'ignore') {
        this.log.debug('忽略飞书事件', { reason: event.reason })
        if (String(event.reason).startsWith('unsupported-')) {
          void this.hintUnsupported(event.chatId, event.messageType)
        }
        return
      }

      if (this.seen.has(event.messageId)) {
        this.log.debug('重复事件已忽略', { messageId: event.messageId })
        return
      }
      this.remember(event.messageId)

      const key = conversationKey(event, this.config.groupSessionScope, this.config.separateThreadSessions !== false)
      if (key === undefined) {
        // 每人独立会话却拿不到发送人：不能回落到共享键，否则会串会话
        this.log.warn('群聊消息缺少发送人 open_id，已丢弃', { chatId: event.chatId, messageId: event.messageId })
        void this.reactions.settle(event.messageId, 'ignored')
        return
      }
      // 两次 @ 即使文字相同，中间的群消息也可能不同。@ 只按上面的消息 ID 去重。
      if (!(event.chatType === 'group' && event.mentionedBot) && this.isDuplicateContent(key, event.text)) {
        this.log.debug('重复内容已忽略', { key })
        void this.reactions.settle(event.messageId, 'ignored')
        return
      }
      // 收到消息先挂一个表情：长任务里它比卡片更早给出「看到了」的反馈
      void this.reactions.markPending(event.messageId)
      this.queue
        .run(key, () => this.process(event, key))
        .catch((error) => this.log.error('处理飞书消息失败', { key, error: String(error) }))
    } catch (error) {
      this.log.error('解析飞书事件失败', { error: String(error) })
    }
  }

  /** 处理一条消息：权限 -> 命令 -> 投递给 agent。 */
  async process(message, key) {
    if (!this.isAllowed(message)) {
      this.log.warn('拒绝未授权的飞书用户', { openId: message.senderOpenId, chatId: message.chatId })
      await this.api
        .sendText(message.chatId, '没有访问权限。你的 open_id：' + (message.senderOpenId || '未知'))
        .catch(() => {})
      void this.reactions.settle(message.messageId, 'ignored')
      return
    }

    // A bare conversation key can also be a shared group. Only an
    // authenticated p2p event can establish the private-chat association.
    if (message.chatType === 'p2p') await this.store.observePrivateChat?.(message)
    if (webActive(this.store.get(key)?.sessionId)) {
      await this.api.sendText(message.chatId, '这个会话正在网页处理消息，请等本轮结束后重试。')
      void this.reactions.settle(message.messageId, 'ignored')
      return
    }

    const turn = {
      key,
      chatId: message.chatId,
      chatType: message.chatType,
      openId: message.senderOpenId,
      userId: message.senderUserId || '',
      unionId: message.senderUnionId || '',
      senderName: '',
      threadId: message.threadId,
      messageId: message.messageId,
      reply: groupReply(message, this.config.groupReplyMode),
      tenantKey: message.tenantKey,
      senderTenantKey: message.senderTenantKey,
      title: this.titleOf(message),
      at: Date.now(),
    }
    this.turns.set(key, turn)

    const command = parseCommand(message.text)
    if (command) {
      // 命令优先：/stop 不能被当成上一个问题的答案吞掉；等待中的提问一并取消
      this.questions.cancel(key, '收到命令，这次提问已取消')
      const result = await executeCommand(this, message, key, command)
      if (result && result.reply) await this.api.sendText(message.chatId, result.reply, turn.reply)
      void this.reactions.settle(message.messageId, 'done')
      return
    }

    // 有等待中的提问：这条文本当成答案，不能再投递成新一轮消息，否则答案会变成新问题
    if (message.text && this.questions.pendingFor(key)) {
      const answered = this.questions.answerByText(key, message.text)
      if (answered) {
        this.log.info('飞书用户用文字回答了提问', { key })
        void this.reactions.settle(message.messageId, 'done')
        return
      }
    }

    // 每条消息独立获取群名，避免群改名或权限收回后继续附加旧名称。
    const [senderName, chatName] = await Promise.all([
      this.resolveSenderName(message.senderOpenId),
      message.chatType === 'group' ? this.api.chatName(message.chatId).catch(() => '') : '',
    ])
    turn.senderName = senderName
    // 卡片标题也跟着换成姓名（`飞书 · 苏文广`）：只显示 open_id 尾号时用户分不清是谁在问
    if (turn.senderName) turn.title = this.titleOf(message, turn.senderName)
    const deliver = async (target) => {
      // Resolve the actual session first. A /new or failed resume starts with
      // a fresh window, even when the Feishu conversation key is unchanged.
      const saved = this.store.get(key)
      const previous = saved?.sessionId === turn.sessionId ? saved?.groupHistory : undefined
      const text = message.text || '[用户仅 @ 了机器人，未附加文字]'
      const quoted = previous?.ids?.includes(message.parentId) ? text : await this.withQuotedMessage({ ...message, text })
      const { prompt, readMore, checkpoint } = await prepareGroupHistory(this.api, this.config, message, quoted, this.log, {
        previous, botOpenId: this.botOpenId, quotedId: quoted !== text ? message.parentId : undefined,
      })
      // The previous turn may have gone idle during the Feishu requests.
      this.pinInitiator(key, turn)
      this.armTurn(key)
      const early = this.cardFor(key)
      if (early) void early.start()
      this.expectReaction(key, message.messageId)
      // 群名是外部文本，单独标记，不改变身份解析依赖的首行或任何授权字段。
      const input = createUserMessage(chatName ? '[飞书群名，仅供识别] ' + JSON.stringify(chatName) + '\n' + prompt : prompt, turn)
      // followup/steer can synchronously claim the input. Do not expose a queued
      // question's history to the agent still answering the previous question.
      if (readMore) {
        const entry = this.expectTurn.get(key)
        entry.pendingHistory ??= new Map()
        entry.pendingHistory.set(input.id, { agent: target, readMore })
      }
      // Only a running agent can accept steering. Never retry a submitted message as a queue item.
      if (this.config.busyMessageMode === 'steer' && target.status === 'running' && typeof target.steer === 'function') {
        target.steer(input)
      } else {
        target.followup(input)
      }
      const sessions = typeof this.ctx.get === 'function' ? this.ctx.get('sessions') : undefined
      if (sessions && typeof sessions.flush === 'function') {
        await sessions.flush(target.session)
      }
      if (checkpoint) await this.store.saveGroupHistory(key, turn.sessionId, checkpoint)
    }

    // 会话主人：/new 执行者优先，否则是这条消息的发送人；只在真的新建会话时被写进映射
    const owner = this.pendingOwners.get(key) || ownerOfTurn(turn)
    let agent = await this.agents.resolve(key, owner)
    this.pendingOwners.delete(key)
    turn.sessionId = (agent.session && agent.session.id) || ''
    this.trace('deliver', { key, messageId: message.messageId, sessionId: turn.sessionId, textLen: turn.text ? turn.text.length : 0 })
    try {
      await deliver(agent)
      this.log.debug('消息已投递给 agent', { key, sessionId: agent.session && agent.session.id })
    } catch (error) {
      // 借用的网页会话可能刚好被关掉（agent 已 dispose）：解除绑定后重新解析再投一次。
      // 只重试一次，避免真失败时无限重试。
      let delivered = false
      if (this.agents.isBorrowed(key)) {
        this.agents.release(key)
        try {
          agent = await this.agents.resolve(key, owner)
          turn.sessionId = (agent.session && agent.session.id) || ''
          // 重投可能新建会话，已发出的进度卡在收尾时应指向重投后的会话。
          const card = this.cards.get(key)
          if (card) card.sessionUrl = this.replySessionUrl(key, this.initiators.get(key))
          await deliver(agent)
          delivered = true
          this.log.info('借用的网页会话已失效，已恢复后重投', { key, sessionId: turn.sessionId })
        } catch (retryError) {
          this.log.warn('借用的会话重投也失败', { key, error: String(retryError) })
        }
      }
      if (!delivered) {
        this.expectTurn.delete(key)
        this.settleReactions(key, 'failed')
        this.log.error('投递消息给 agent 失败', { key, error: String(error) })
        const card = this.cards.get(key)
        if (card) {
          this.cards.delete(key)
          this.liveCards.delete(card)
          await card.finish({ status: 'failed', note: '消息投递失败，请重试' })
        } else {
          await this.api.sendText(message.chatId, '消息投递失败，请重试', turn.reply).catch(() => {})
        }
      }
    }
  }

  /** 长连接用的事件分发器：消息事件 + 卡片回调。 */
  createEventDispatcher() {
    const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error })
    dispatcher.register({
      'im.message.receive_v1': (data) => {
        if (data.app_id && data.app_id !== this.config.appId) return
        this.onEvent(data)
        // 立即返回：飞书要求 3 秒内响应，实际处理在队列里异步进行
        return undefined
      },
      'card.action.trigger': (data) => {
        // 仅长连接能触发写操作确认，3090 明文转发没有这个入口。
        if (data.action?.value?.ns !== 'dshconfirm') return this.onCardAction(data)
        const decide = globalThis[Symbol.for('dsh.feishu.confirmClick')]?.get(this.config.appId)
        if (!decide || this.stopped || data.app_id !== this.config.appId) {
          return { toast: { type: 'error', content: NOT_READY_TOAST } }
        }
        return decide(data)
      },
    })
    return dispatcher
  }

  /**
   * HTTP 明文回调用的分发器：只注册 card.action.trigger，与长连接走同一个处理函数，
   * 数据形状也一致（SDK 会把 schema 2.0 的 header / event 拍平后再交给处理函数）。
   *
   * 为什么不复用 createEventDispatcher：事件类型由请求方在 header.event_type 里自报，
   * 明文入口不验签，带上消息事件就等于让能连到端口的人冒充任意用户给 agent 发消息。
   */
  createCardDispatcher() {
    const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error })
    dispatcher.register({
      'card.action.trigger': (data) => this.onCardAction(data),
    })
    return dispatcher
  }

  /**
   * HTTP 明文卡片回调入口（见 card-callback-server.js）：只分发卡片回调，其余事件类型一律忽略。
   * 长连接尚未建立（cardDispatcher 还没创建）时回「未就绪」toast，不抛错。
   * @param {object} payload 解密后的回调明文（schema 2.0）
   * @returns {Promise<object|undefined>} 处理函数返回的 toast / 卡片；没有可回写的内容时为 undefined
   */
  async handleCardCallback(payload) {
    if (!this.cardDispatcher) return { toast: { type: 'error', content: NOT_READY_TOAST } }
    const result = await this.cardDispatcher.invoke(payload, { needCheck: false })
    return result && typeof result === 'object' ? result : undefined
  }

  /**
   * 卡片按钮回调：目前只有选择题卡（`dshq`）与停止按钮（`dshstop`）。
   * 必须同步返回：飞书长连接把回调返回值直接当作本次点击的 toast 响应。
   */
  onCardAction(data) {
    const event = data && data.event ? data.event : data
    const action = event && event.action
    const value = action && action.value && typeof action.value === 'object' ? action.value : {}
    // 卡片上的「停止」按钮：先回 toast 再异步停，飞书要求回调同步返回
    if (typeof value.dshstop === 'string') {
      // 每人独立会话：群里谁都能看到卡片，但只有会话主人能停（共享群保持上游行为，任何人可停）
      if (this.config.groupSessionScope === 'user') {
        const key = value.dshstop
        const initiator = this.initiators.get(key)
        const owner = (initiator && initiator.openId) || (this.turns.get(key) && this.turns.get(key).openId) || ''
        const operator = String((event && event.operator && (event.operator.open_id || event.operator.openId)) || '')
        if (!owner || operator !== owner) {
          this.log.info('忽略非会话主人的停止点击', { key, operator, owner })
          return { toast: { type: 'info', content: '只有会话本人可以停止这一轮' } }
        }
      }
      void this.stopTurn(value.dshstop).catch((error) => {
        this.log.warn('卡片停止按钮执行失败', { error: String(error) })
      })
      return { toast: { type: 'info', content: '已请求停止，稍等这一轮收尾' } }
    }
    return this.questions.onCardAction(data)
  }

  /**
   * 认领一轮：让这个会话的流式帧有资格推卡片（唯一的认领入口）。
   *
   * 记录形状 `{ turns, wildcard, title }`：
   * - `wildcard`：飞书入站投递时认领，此刻还没有 turn 号，由收到的首帧定型；
   * - `turns`：子agent 唤醒轮由 `agent/inbox/claimed` 直接带 turn 号认领，只放行这几个 turn 的帧
   *   —— 同一会话里别的入口（网页端）发起的轮次因此不会搭车出卡（R2）；
   * - `title`：唤醒轮建卡时用的标题，用完即清。
   * 粒度仍到会话：R5 要求同一时刻最多一张活卡，卡片继续复用 `cards.get(key)`。
   */
  armTurn(key, turn, title) {
    let entry = this.expectTurn.get(key)
    if (!entry) {
      entry = { turns: new Set(), wildcard: false }
      this.expectTurn.set(key, entry)
    }
    const number = Number(turn)
    if (Number.isFinite(number)) entry.turns.add(number)
    else entry.wildcard = true
    if (title) entry.title = title
    this.trace('arm', { key, turn: Number.isFinite(number) ? number : null, title: title || null, wildcard: entry.wildcard, turns: [...entry.turns] })
    return entry
  }

  /**
   * `agent/inbox/claimed`：一轮真的开跑、这批消息被取进了这一步。
   *
   * 只认「子agent 回来了」这两种来源（白名单，见 docs/需求-子agent异步回传.md 5.2）：
   * - `subagent-settled`：子agent 跑完，把结论汇总给主 agent；
   * - `agent-message`：子agent 中途主动发消息。
   * 消息到来时主 agent 可能已经 idle 过（`onIdle` 早已删掉认领记录），唤醒轮的回复就无处可去。
   * 这里在**轮次真正开始**时重新认领，比 `inserted` 稳：inserted 之后消息还可能被 /stop 清掉，
   * 认领了却没有轮次会残留到下一轮（`claimed` 之后即使 step 被拒，轮次收尾时的 idle 也会清掉）。
   *
   * 另外认 `schedule`：定时任务到点投递（见 claimSchedule）。
   */
  onClaimed(key, payload) {
    if (webActive(payload?.agent?.session?.id || this.agents?.get(key)?.sessionId)) return
    const message = payload && payload.message
    const source = message && message.source
    const kind = source && source.kind
    // DSH claims inputs before resolving the step's tools. Only a message we
    // delivered on this exact agent can supply the cursor, never a restored log.
    const entry = this.expectTurn.get(key)
    if (entry) {
      const pending = entry.pendingHistory?.get(message?.id)
      entry.pendingHistory?.delete(message?.id)
      entry.history = kind === 'user' && pending?.agent === payload.agent ? pending : undefined
    }
    this.trace('claimed', {
      key,
      kind: kind || null,
      turn: Number.isFinite(Number(payload.turn)) ? Number(payload.turn) : null,
      sender: (source && source.senderSessionId) || null,
      hasTurnRecord: Boolean(this.turns.get(key)),
    })
    if (kind === 'schedule') {
      this.claimSchedule(key, payload)
      return
    }
    if (kind !== 'subagent-settled' && kind !== 'agent-message') return
    const turn = Number(payload.turn)
    if (!Number.isFinite(turn)) return
    // 还得知道往哪儿发：没有入站记录（插件重启后用户还没发过消息）就没法建卡
    if (!this.turns.get(key)) {
      this.log.debug('收到子agent 回传，但缺少飞书会话记录，跳过', { key })
      return
    }
    const sender = String(source.senderSessionId || '').slice(0, 6)
    this.armTurn(key, turn, sender ? SUBAGENT_WAKE_TITLE + ' · ' + sender : SUBAGENT_WAKE_TITLE)
    // 有活卡时由 onFrame 的 start 帧顺带 start()，这里重复调也无害（幂等）
    this.log.info('子agent 回传，已认领唤醒轮', { key, turn, kind, sender })
  }

  /**
   * 旁听 dsh-schedule 的 `schedule/resolve-agent` 瀑布（dsh-schedule/src/runtime.ts 的 activate）。
   *
   * 定时任务只投给建任务时 chat 绑定的那条会话。到点时 dsh 自己负责把会话拉起来：
   * 瀑布的兜底是 sessionController.resolveAgent —— 宿主里已活着就复用，不活就 resume，
   * 都登记在 ctx.agents 里。所以这里**不 resume、不进 live 池**，只调 next() 拿到同一个 agent，
   * 再给它挂监听；拿到 agent 之后 dsh 才 followup，监听一定赶得上这一轮的 claimed。
   *
   * @returns {(() => void)|undefined}
   */
  listenSchedules() {
    if (this.offScheduleResolve || typeof this.ctx.on !== 'function') return this.offScheduleResolve
    // prepend：排在最外层。别的激活方（如 SDK jsonrpc server）自己解析、不调 next，排在它们后面就旁听不到；
    // 本监听总是调 next()，排在最外层不改变由谁来解析
    this.offScheduleResolve = this.ctx.on(
      'schedule/resolve-agent',
      (sessionId, next) => this.onScheduleResolve(sessionId, next),
      { prepend: true },
    )
    return this.offScheduleResolve
  }

  /**
   * 瀑布监听：拿到 dsh 解析出的 agent 立刻原样交回，不等反查。
   * 反查走 PG 时可能慢甚至挂住；这里一等，全宿主的定时投递都跟着卡住。
   * 监听是同步挂上的（见 watchSchedule），反查在后台跑，出任何错都不能挡住投递。
   */
  async onScheduleResolve(sessionId, next) {
    const agent = await next()
    try {
      this.watchSchedule(String(sessionId || ''), agent)
    } catch (error) {
      this.log.warn('定时任务推送准备失败（不影响投递）', { sessionId: String(sessionId || ''), error: String(error) })
    }
    return agent
  }

  /**
   * 给定时任务的目标会话挂监听，让这一轮的回复推到它绑定过的 chat。
   * - 已在 live 池（chat 当前就绑着它，且是同一个 agent）：池里的监听会走 onClaimed，这里不重复挂；
   * - 否则**同步**挂上监听再返回：dsh 拿到 agent 后马上 followup，监听必须赶在这一轮的 claimed 之前；
   *   反查 chat 在后台跑（最多 scheduleLookupTimeoutMs），结果出来之前收到的事件先排队，
   *   查到 chat 再按顺序补放；查不到 / 超时 / 出错就摘监听、丢掉队列，不推；
   * - 卡片用独立键 `schedule:<sessionId>`：chat 已换到别的会话也照样往那个 chat 发卡，
   *   而 chat 的当前绑定、live 池都不动。
   */
  watchSchedule(sessionId, agent) {
    if (this.stopped || !sessionId || !agent || !agent.ctx || typeof agent.ctx.on !== 'function') return
    if (this.isLiveAgent(sessionId, agent)) return
    const existing = this.scheduleWatches.get(sessionId)
    if (existing && existing.agent === agent) return
    if (existing) this.releaseScheduleWatch(sessionId)

    const key = SCHEDULE_KEY_PREFIX + sessionId
    /** state：pending（反查中，事件排队）| ready（直接处理）| released（已摘，事件丢弃） */
    const watch = { key, sessionId, agent, disposers: [], state: 'pending', queue: [], scheduleTurns: new Set() }
    const run = (task) => {
      if (watch.state === 'ready') {
        task()
        return
      }
      if (watch.state !== 'pending') return
      if (watch.queue.length >= SCHEDULE_PENDING_EVENTS_MAX) {
        this.log.warn('定时任务反查太久，排队事件超限，放弃推送', { sessionId })
        this.releaseScheduleWatch(sessionId, agent)
        return
      }
      watch.queue.push(task)
    }
    const release = () => this.releaseScheduleWatch(sessionId, agent)
    watch.disposers = subscribeAgent(agent, {
      onFrame: (frame) => run(() => this.onFrame(key, frame)),
      // 收尾就摘：认领过的轮次跑完了；没认领到投递（投递没成 / 被 /stop 清掉）也不再留着
      onIdle: () => run(() => {
        this.onIdle(key)
        release()
      }),
      onError: (error) => run(() => {
        this.onError(key, error)
        release()
      }),
      onClaimed: (payload) => {
        const message = payload && payload.message
        const kind = message && message.source && message.source.kind
        // 只转定时任务投递：盯着的会话被子agent 叫醒等别的来源，不能往（可能已换了会话的）chat 发卡
        if (kind !== 'schedule' || isScheduleChange(message)) return
        // 立刻记下这个 turn：同一会话若也在 live 池里，onFrame 据此不让入站认领把这一轮再出一张卡
        const turn = Number(payload.turn)
        if (Number.isFinite(turn)) watch.scheduleTurns.add(turn)
        run(() => this.onClaimed(key, payload))
      },
      onDisposed: release,
    })
    this.scheduleWatches.set(sessionId, watch)
    void this.resolveScheduleWatch(watch)
  }

  /** 后台反查 chat：查到就写会话记录并补放排队的事件；否则摘监听。 */
  async resolveScheduleWatch(watch) {
    const { sessionId, agent, key } = watch
    let chat
    try {
      chat = await withTimeout(this.store.findChatBySession(sessionId), this.scheduleLookupTimeoutMs, LOOKUP_TIMED_OUT)
    } catch (error) {
      this.log.warn('定时任务反查飞书 chat 失败，不推送', { sessionId, error: String(error) })
      chat = undefined
    }
    if (this.scheduleWatches.get(sessionId) !== watch || watch.state !== 'pending') return
    if (chat === LOOKUP_TIMED_OUT) {
      this.log.warn('定时任务反查飞书 chat 超时，不推送', { sessionId, timeoutMs: this.scheduleLookupTimeoutMs })
      chat = undefined
    }
    if (!chat || !chat.chatId) {
      this.trace('schedule-skip', { sessionId, reason: 'unbound' })
      this.releaseScheduleWatch(sessionId, agent)
      return
    }
    const known = this.turns.get(chat.key)
    const parsed = chatOfKey(chat.key)
    this.turns.set(key, {
      key,
      chatId: chat.chatId,
      chatType: (known && known.chatType) || chat.chatType || '',
      // 每人独立会话的键里带主人 open_id：卡片上的「停止」按钮据此校验
      openId: parsed.openId,
      userId: '',
      unionId: '',
      senderName: '',
      threadId: '',
      messageId: '',
      title: SCHEDULE_TITLE,
      at: Date.now(),
      sessionId,
    })
    watch.state = 'ready'
    const queued = watch.queue
    watch.queue = []
    for (const task of queued) {
      if (watch.state !== 'ready') break
      task()
    }
    this.log.info('定时任务目标会话不在 live 池，已挂推送监听', { sessionId, chatKey: chat.key, chatId: chat.chatId })
  }

  /** 这个 agent 是否就是 live 池里某个飞书会话正在用的那一个 */
  isLiveAgent(sessionId, agent) {
    const liveKey = this.keyOfSession(sessionId)
    const entry = liveKey ? this.agents.get(liveKey) : undefined
    return Boolean(entry && entry.agent === agent)
  }

  /** 摘掉定时任务推送的监听；传了 agent 时只摘那一份（避免误摘后来换上的新监听） */
  releaseScheduleWatch(sessionId, agent) {
    const watch = this.scheduleWatches.get(sessionId)
    if (!watch || (agent && watch.agent !== agent)) return
    this.scheduleWatches.delete(sessionId)
    watch.state = 'released'
    watch.queue = []
    for (const dispose of watch.disposers) {
      try {
        dispose()
      } catch (error) {
        this.log.debug('摘除定时任务监听失败', { sessionId, error: String(error) })
      }
    }
    // 卡片还在跑（停止 / 报错收尾在别处做）时不动 turns，收尾仍要用它找 chat
    if (!this.cards.has(watch.key)) {
      this.turns.delete(watch.key)
      this.expectTurn.delete(watch.key)
    }
  }

  /** 卡片键 -> 定时任务推送记录（只有 `schedule:` 键才有） */
  scheduleWatchOf(key) {
    if (!String(key || '').startsWith(SCHEDULE_KEY_PREFIX)) return undefined
    const watch = this.scheduleWatches.get(String(key).slice(SCHEDULE_KEY_PREFIX.length))
    return watch && watch.key === key ? watch : undefined
  }

  /**
   * 定时任务轮开跑：认领这个 turn，标题取任务标题。
   * - `[SCHEDULE CHANGE]` 是变更通知（inject 送达、跟着下一轮被认领），不是投递：不出卡；
   * - live 池的键上收到投递，但这条会话已被 schedule 监听盯着：交给监听那一路，不出两张卡；
   * - 标题：文本里有 `schedule_title_json` 就用；dsh 的提醒正文实际只带 schedule_id
   *   （renderReminderFraming / renderRecurringReminderBatchFraming），就按 id 向 schedule 服务查。
   */
  claimSchedule(key, payload) {
    const message = payload && payload.message
    if (isScheduleChange(message)) return
    const turn = Number(payload.turn)
    if (!Number.isFinite(turn)) return
    if (!this.scheduleWatchOf(key)) {
      const entry = this.agents.get(key)
      if (entry && this.scheduleWatches.has(entry.sessionId)) return
    }
    if (!this.turns.get(key)) {
      this.log.debug('收到定时任务投递，但缺少飞书会话记录，跳过', { key })
      return
    }
    const text = messageText(message)
    const title = scheduleTitleOf(text)
    const armed = this.armTurn(key, turn, title ? scheduleCardTitle([title]) : SCHEDULE_TITLE)
    // 定时任务轮没有飞书发言人：identityOf 据此返回 undefined（不冒用会话主人 / 上一轮发起人）
    markScheduleTurn(armed, turn)
    if (!title) void this.lookupScheduleTitle(key, armed, scheduleIdsOf(text))
    this.log.info('定时任务投递，已认领这一轮', { key, turn })
  }

  /** 按任务 id 查标题；卡片还没建出来时把认领记录的标题换掉，晚了就保持「定时任务」。 */
  async lookupScheduleTitle(key, entry, ids) {
    if (ids.length === 0) return
    let service
    try {
      service = typeof this.ctx.get === 'function' ? this.ctx.get('schedule') : undefined
    } catch {
      service = undefined
    }
    if (!service || typeof service.view !== 'function') return
    const titles = []
    for (const id of ids) {
      try {
        const found = await service.view({ id })
        const title = found && typeof found.title === 'string' ? found.title.trim() : ''
        if (title) titles.push(title)
      } catch (error) {
        this.log.debug('查定时任务标题失败', { id, error: String(error) })
      }
    }
    if (titles.length === 0) return
    if (this.expectTurn.get(key) !== entry || entry.title !== SCHEDULE_TITLE) return
    entry.title = scheduleCardTitle(titles)
  }

  /**
   * agent 流式帧：归属判断（哪一步、哪次 attempt）全在 ReplyStream 里做，
   * 这里只负责「认不认这一轮 / start 时保证有卡」并把帧转给卡片。
   * - `start`：帧自带 `turn` / `step`，用它做归属判断；同时记下这次 attempt 的 id；
   * - `chunk` / `end`：**不带 turn**（dsh 的 `AssistantStreamAttempt` 只在 start 帧写 turn），
   *   只能按「这一轮已经开过卡、且 attemptId 对得上」放行 —— 曾经按 turn 号过滤，
   *   结果 `Number(undefined) = NaN` 把所有 delta 都丢了，卡片只剩占位符（0.7.0 的回归）。
   */
  onFrame(key, frame) {
    const entry = this.expectTurn.get(key)
    if (!entry || !frame) return
    if (frame.type !== 'start') {
      // 被让给定时任务监听的那一轮（见下方 start 分支）：尾帧也不能写进入站卡
      if (entry.skipAttemptId && frame.attemptId && String(frame.attemptId) === entry.skipAttemptId) {
        this.trace('frame-drop', { key, type: frame.type, reason: 'schedule-turn' })
        return
      }
      const card = this.cards.get(key)
      if (!card) {
        this.trace('frame-drop', { key, type: frame.type, reason: 'no-card' })
        return
      }
      // 上一轮 / 被丢弃那次 attempt 的尾帧不能写进当前卡
      if (entry.attemptId && frame.attemptId && String(frame.attemptId) !== entry.attemptId) {
        this.trace('frame-drop', { key, type: frame.type, reason: 'attempt' })
        return
      }
      card.onFrame(frame)
      return
    }
    const turn = Number(frame.turn)
    // 唤醒轮按 turn 号放行：同一会话里别的轮次不能搭车出卡
    if (!entry.wildcard && !entry.turns.has(turn)) {
      this.trace('frame-drop', { key, type: frame.type, turn: Number.isFinite(turn) ? turn : null, turns: [...entry.turns] })
      return
    }
    // 同一会话的这个 turn 已被定时任务监听认领（会话既在 live 池又被 schedule 盯着）：
    // 入站认领不能定型到它上面，否则同一轮出两张卡；入站认领留给下一轮
    if (entry.wildcard && Number.isFinite(turn) && this.isWatchedScheduleTurn(key, turn)) {
      entry.skipAttemptId = frame.attemptId ? String(frame.attemptId) : undefined
      entry.currentTurn = turn
      markScheduleTurn(entry, turn)
      this.trace('frame-drop', { key, type: frame.type, turn, reason: 'schedule-turn' })
      return
    }
    this.trace('frame-start', { key, turn: Number.isFinite(turn) ? turn : null, step: frame.step, wildcard: entry.wildcard, hasCard: this.cards.has(key) })
    // 入站认领在这一刻定型：之后只认这一轮（提问后的「接上条」卡仍属同一轮）
    if (entry.wildcard && Number.isFinite(turn)) {
      entry.wildcard = false
      entry.turns.add(turn)
      // 由飞书入站消息开出的轮次：只有这些轮次有发言人（见 identityOf）
      if (!entry.inboundTurns) entry.inboundTurns = new Set()
      entry.inboundTurns.add(turn)
    }
    entry.attemptId = frame.attemptId ? String(frame.attemptId) : undefined
    entry.skipAttemptId = undefined
    if (Number.isFinite(turn)) entry.currentTurn = turn
    const card = this.cardFor(key, entry.title)
    if (!card) return
    // 交付即建卡：start 帧再兜一次底（提问后新建的「接上条」卡就靠这个起来）
    entry.title = undefined
    void card.start()
    card.onFrame(frame)
  }

  /** live 池的键对应的会话里，这个 turn 是不是被定时任务监听认领走了 */
  isWatchedScheduleTurn(key, turn) {
    if (this.scheduleWatches.size === 0 || this.scheduleWatchOf(key)) return false
    const live = this.agents.get(key)
    const watch = live ? this.scheduleWatches.get(live.sessionId) : undefined
    return Boolean(watch && watch.scheduleTurns.has(turn))
  }

  /** 一轮结束：收尾卡片，标记本插件不再等待结果。 */
  onIdle(key) {
    this.trace('idle', { key, armed: this.expectTurn.has(key), hasCard: this.cards.has(key) })
    if (!this.expectTurn.delete(key)) return
    this.settleReactions(key, 'done')
    const card = this.cards.get(key)
    this.cards.delete(key)
    if (!card) return
    this.liveCards.delete(card)
    this.trace('finish-done', { key, cardId: card.cardId, textLen: card.bodyText ? card.bodyText().length : -1 })
    void card.finish({ status: 'done' }).catch((error) => {
      this.log.warn('收尾卡片失败', { key, error: String(error) })
    })
  }

  /** 轮次出错：卡片转红，并把错误摘要发出去。 */
  onError(key, error) {
    const text = describeError(error, this.config?.finalOnly)
    this.log.error('会话执行失败', { key, error: String(error) })
    const reply = isInboundTurnActive(this.expectTurn.get(key)) ? this.initiators.get(key)?.reply : undefined
    if (!this.expectTurn.delete(key)) return
    this.settleReactions(key, 'failed')
    const card = this.cards.get(key)
    this.cards.delete(key)
    if (card) this.liveCards.delete(card)
    const turn = this.turns.get(key)
    if (card) {
      void card.finish({ status: 'failed', note: '执行失败：' + text })
      return
    }
    if (turn) void this.api.sendText(turn.chatId, '执行失败：' + text, reply).catch(() => {})
  }

  /** 当前会话的卡片；没有就按最近一条消息建一个（title 给唤醒轮用）。 */
  cardFor(key, title) {
    const existing = this.cards.get(key)
    if (existing) return existing
    const turn = this.turns.get(key)
    if (!turn) return undefined
    return this.newCard(key, title || turn.title)
  }

  /** 只有能核对提问人和会话主人的个人会话才显示入口。控制面仍会独立校验登录身份。 */
  replySessionUrl(key, initiator) {
    if (!this.config.conversationUrl || !initiator?.userId || !initiator.openId) return
    if (initiator.chatType !== 'p2p' && !key.endsWith(':u:' + initiator.openId)) return
    const live = this.agents.get(key)
    if (live?.owner?.userId !== initiator.userId || live.owner.openId !== initiator.openId) return
    return conversationLink(this.config.conversationUrl, live.sessionId)
  }

  /** 建一张新卡并登记到会话与在册表（resume 时标题带「接上条」）。 */
  newCard(key, title, stats) {
    const turn = this.turns.get(key)
    if (!turn) return undefined
    const initiator = isInboundTurnActive(this.expectTurn.get(key)) ? this.initiators.get(key) : undefined
    this.trace('new-card', { key, title: title || turn.title })
    const card = new ReplyCard({
      api: this.api,
      chatId: turn.chatId,
      key,
      title: title || turn.title,
      ns: this.config.cardNs,
      intervalMs: this.config.streamIntervalMs,
      maxChars: this.config.maxReplyChars,
      reply: initiator?.reply,
      finalOnly: this.config.finalOnly,
      sessionUrl: this.replySessionUrl(key, initiator),
      stats,
      readContext: () => this.replyContext(key),
      progressMode: this.config.progressMode,
      // 正文策略：final 只留最终回复（中间步降级成旁白进过程面板）
      bodyMode: this.config.replyBodyMode,
      showReasoning: this.config.showReasoning,
      log: this.log,
      trace: this.trace,
      // 在册登记 / 注销：进程崩溃后靠它把卡翻成「已中断」
      onCardCreated: (cardId) => {
        void this.registry.add({ cardId, key, chatId: turn.chatId, title: card.title, since: Date.now() })
      },
      onCardClosed: (cardId) => {
        void this.registry.remove(cardId)
      },
    })
    this.cards.set(key, card)
    this.liveCards.add(card)
    return card
  }

  // 在 idle 回调里同步读取当前会话，定时任务的监听随后就会释放。
  // request/context 仅在模型或窗口变化时写入，不能只监听本轮新增事件。
  replyContext(key) {
    const session = (this.scheduleWatchOf(key) || this.agents.get(key))?.agent?.session
    if (!session) return
    let request
    try {
      request = session.requestContext?.()
      const projections = this.ctx.get?.('sessionProjections')
      const pressure = projections?.snapshot(session, ['contextPressure'])?.values?.contextPressure
      return { ...request, ...pressure }
    } catch (error) {
      this.log.debug('读取上下文占用失败，使用本轮上报的用量', { error: String(error) })
      return request
    }
  }

  // ---- 命令宿主接口（commands.js 调用）----

  /**
   * @param {string} key
   * @param {{ senderUserId?: string, senderOpenId?: string, senderUnionId?: string }} [message] 执行 /new 的消息：执行者成为新会话主人
   */
  async newSession(key, message) {
    this.questions.cancel(key, '会话已重置，这次提问已取消')
    const card = this.cards.get(key)
    this.cards.delete(key)
    if (card) {
      this.liveCards.delete(card)
      void card.finish({ status: 'stopped', note: '会话已重置' })
    }
    this.settleReactions(key, 'ignored')
    this.expectTurn.delete(key)
    this.initiators.delete(key)
    await this.agents.destroy(key)
    if (message) {
      this.pendingOwners.set(key, normalizeOwner({
        userId: message.senderUserId,
        openId: message.senderOpenId,
        unionId: message.senderUnionId,
        name: await this.resolveSenderName(message.senderOpenId),
      }))
    }
  }

  async stopTurn(key) {
    this.questions.cancel(key, '收到 /stop，这次提问已取消')
    const card = this.cards.get(key)
    this.cards.delete(key)
    this.expectTurn.delete(key)
    this.settleReactions(key, 'ignored')
    const watch = this.scheduleWatchOf(key)
    const stopped = watch ? cancelAgent(watch.agent, this.log) : this.agents.cancel(key, new Error('feishu: /stop'))
    if (card) {
      this.liveCards.delete(card)
      // 中断时把还在跑的步骤标成 ⛔，否则收尾后仍显示「进行中」
      card.abortProgress()
      void card.finish({ status: 'stopped' })
    }
    return stopped
  }

  describeStatus(key) {
    return this.agents.describe(key)
  }

  async setWorkdir(key, arg) {
    const directory = String(arg || '').trim()
    if (!directory) {
      const status = this.agents.describe(key)
      return '用法：/cwd <目录>\n当前工作目录：' + status.cwd
    }
    const saved = this.store.get(key)
    // 整行重写映射：主人必须带上，否则 /cwd 会把共享群的身份清掉
    await this.store.set(key, { sessionId: (saved && saved.sessionId) || '', cwd: directory, owner: saved && saved.owner })
    return '已记录本会话的工作目录：' + directory + '\n（对下一次 /new 或新建会话生效）'
  }

  /**
   * 把 dsh 的提问接到飞书（index.js 的 user-questions/request 回调）。
   *
   * 为什么要在提问前后动卡片：回复卡正在流式输出，问题卡是另一条消息，
   * 两张同时「活着」时用户不知道该操作哪张；而且 dsh 等回答期间不会再有新 delta，
   * 卡片会停在半句话上，看起来像卡死。所以提问前把卡定格成「等你选择」，
   * 回答完再开一张新卡承接后续回复 —— 绝不在旧卡上原地续写。
   */
  async askQuestions(request, turn) {
    const key = turn && turn.key
    const card = key ? this.cards.get(key) : undefined
    // 隐藏模式保留同一张回复卡，选择题仍用独立的交互卡。
    if (card?.finalOnly) {
      card.waitingForAnswer = true
      card.schedule()
      try {
        return await this.questions.ask(request, turn)
      } finally {
        card.waitingForAnswer = false
        card.schedule()
      }
    }
    if (card) {
      this.cards.delete(key)
      this.liveCards.delete(card)
      await card.pauseForAsk('等你选择')
    }
    // 提问有始有终：答完把暂停卡翻成「已选择」，超时/取消翻成「已结束」，
    // 再另开一张「回复（接上条）」承接后续输出；不再沿用旧标题拼「（接上条）」。
    // 注意不能按 expectTurn 预判：超时/取消时它可能还在，只有 ask 正常 resolve 才算答完。
    let answered = false
    try {
      const result = await this.questions.ask(request, turn)
      answered = true
      return result
    } finally {
      if (card) {
        await (answered ? card.markAnswered() : card.settlePaused('stopped', '提问已结束'))
      }
      if (answered) {
        const next = this.newCard(key, '回复（接上条）', card?.stats)
        if (next) void next.start()
      }
    }
  }

  /**
   * 会话事件入口：工具调用与结果（含 ptc 子调用）。
   * 数据源是 dsh 的 session/event，按 session.id 过滤出本插件的会话。
   */
  onSessionEvent(session, event) {
    if (!event) return
    const type = event.type
    if (type === 'turn/end') {
      // Queued turns can follow one another without an intervening idle event.
      const entry = this.expectTurn.get(this.keyOfSession(session?.id))
      if (entry) delete entry.history
      return
    }
    if (type !== 'tool/call' && type !== 'tool/result' && type !== PTC_DISPATCH_START && type !== PTC_DISPATCH_END) return
    const sessionId = session && session.id
    // 定时任务推送的卡片挂在独立键上：有活卡就先认它
    const watch = sessionId ? this.scheduleWatches.get(sessionId) : undefined
    const key = watch && this.cards.has(watch.key) ? watch.key : this.keyOfSession(sessionId)
    if (!key) return
    const card = this.cards.get(key)
    if (!card) return
    const data = event.data || {}
    if (type === 'tool/call') card.trackToolCall(data)
    else if (type === 'tool/result') card.trackToolResult(data)
    // ptc 预设下真正干活的是 run_code 里的子调用：用 subCallId 当 callId 才能配上对，
    // 否则过程面板里只剩一条孤零零的 run_code，用户看不出到底跑了什么
    else if (type === PTC_DISPATCH_START) {
      card.trackToolCall({ callId: data.subCallId, name: data.name, arguments: data.arguments })
    } else {
      card.trackToolResult({ callId: data.subCallId, ok: !data.isError })
    }
  }

  /** session.id -> 飞书会话键（只在插件 live 池里找，网页端会话不参与） */
  keyOfSession(sessionId) {
    if (!sessionId) return undefined
    for (const [key, entry] of this.agents.live) {
      const id = entry.sessionId || (entry.agent && entry.agent.session && entry.agent.session.id) || ''
      if (id === sessionId) return key
    }
    return undefined
  }

  /**
   * 展开被引用的那条消息。
   *
   * 飞书「回复某条消息」时事件只带 parent_id，不带被引用内容；
   * 不展开的话模型看到的就是一句「这个改一下」，根本不知道「这个」是什么。
   * 查不到 / 没权限就按原消息投递：引用是增强信息，不能因为它失败而丢消息。
   */
  async withQuotedMessage(message) {
    if (this.config.includeQuotedMessage === false) return message.text
    const parentId = message.parentId || ''
    if (!parentId || parentId === message.messageId) return message.text
    try {
      const item = await this.api.getMessage(parentId)
      if (message.chatType === 'group' && isOwnMessage(item, this.config.appId, this.botOpenId)) return message.text
      const quoted = extractItemText(item)
      const body = String(quoted.text || '').trim()
      if (!body) return message.text
      const limit = this.config.quotedMessageMaxChars || DEFAULT_QUOTED_MESSAGE_MAX_CHARS
      const clipped = body.length > limit ? body.slice(0, limit) + '\n…（引用过长，已截断）' : body
      return '[Quoted message]\ntype: ' + (quoted.messageType || 'unknown')
        + '\n---\n' + clipped + '\n---\n[User]\n' + message.text
    } catch (error) {
      this.log.debug('展开引用消息失败（按原消息投递）', { parentId, error: String(error) })
      return message.text
    }
  }

  /** 内容去重：5 秒内同会话同一段文字只处理一次。 */
  isDuplicateContent(key, text) {
    const now = Date.now()
    const previous = this.recentContent.get(key)
    this.recentContent.set(key, { text: String(text || ''), at: now })
    if (this.recentContent.size > 500) {
      const oldest = this.recentContent.keys().next().value
      if (oldest !== undefined) this.recentContent.delete(oldest)
    }
    if (!previous) return false
    return previous.text === String(text || '') && now - previous.at <= CONTENT_DEDUPE_TTL_MS
  }

  /** 记下「这条消息还在等结果」：一轮结束时统一结算表情。 */
  expectReaction(key, messageId) {
    if (!messageId) return
    const list = this.awaitingReactions.get(key) || []
    if (list.indexOf(messageId) < 0) list.push(messageId)
    // 异常路径可能留下没结算的残留，别让一个会话无限增长
    if (list.length > 10) list.splice(0, list.length - 10)
    this.awaitingReactions.set(key, list)
  }

  /** 结算某会话所有等待中消息的表情（done / failed / ignored）。 */
  settleReactions(key, outcome) {
    const list = this.awaitingReactions.get(key) || []
    if (list.length === 0) return
    this.awaitingReactions.delete(key)
    for (const messageId of list) void this.reactions.settle(messageId, outcome)
  }

  /**
   * 插件停止前把在册卡片统一收尾。
   * 不做这件事的话，重启后卡片会永久停在「回复中」，用户以为还在跑（2026-10-14 的真实事故）。
   * 单卡最多等 2.5 秒：接口挂住时不能让插件卸载流程卡死。
   */
  /** 巡检：把长时间写不进去的卡片强制翻成「已中断」，不让它假装还在跑 */
  startCardWatchdog() {
    if (this.cardWatchdog || this.stopped) return
    this.cardWatchdog = setInterval(() => {
      void this.scanStaleCards()
    }, CARD_WATCHDOG_INTERVAL_MS)
    if (typeof this.cardWatchdog.unref === 'function') this.cardWatchdog.unref()
  }

  stopCardWatchdog() {
    if (!this.cardWatchdog) return
    clearInterval(this.cardWatchdog)
    this.cardWatchdog = undefined
  }

  async scanStaleCards() {
    if (this.stopped) return
    const stale = [...this.liveCards].filter((card) => card.isStale(CARD_STALE_MS))
    for (const card of stale) {
      this.log.warn('卡片长时间没有更新，强制中断', {
        cardId: card.cardId,
        key: card.key,
        idleMs: Date.now() - card.lastSyncAt,
      })
      this.liveCards.delete(card)
      if (card.key) {
        this.cards.delete(card.key)
        this.expectTurn.delete(card.key)
      }
      await card.forceInterrupt('卡片长时间没有更新').catch((error) => {
        this.log.warn('强制中断卡片失败', { cardId: card.cardId, error: String(error) })
      })
    }
  }

  async finishLiveCards() {
    const cards = [...this.liveCards]
    this.liveCards.clear()
    await Promise.all(cards.map((card) => {
      const closing = card.finish({ status: 'stopped', note: INTERRUPTED_NOTE }).catch(() => false)
      return Promise.race([closing, delay(LIVE_CARD_CLOSE_TIMEOUT_MS)])
    }))
  }

  isAllowed(message) {
    const list = this.config.allowedOpenIds
    if (list.length === 0) return true
    return list.indexOf(message.senderOpenId) >= 0
  }

  /**
   * 某个 agent 属于哪个飞书会话（工具守卫与提问守卫共用）。
   *
   * 只认本插件 live 池里的 agent：Web 直开的会话不在池里，
   * 因此飞书工具对它不可见、飞书提问回调也不会接管它的提问。
   *
   * @param {any} agent
   * @returns {object|undefined} turn + key + sessionId
   */
  turnOf(agent) {
    if (!agent || webActive(agent.session?.id)) return undefined
    for (const [key, entry] of this.agents.live) {
      if (entry.agent !== agent) continue
      const turn = this.turns.get(key)
      if (!turn) return undefined
      const sessionId = entry.sessionId || (agent.session && agent.session.id) || ''
      return { ...turn, key, sessionId }
    }
    return undefined
  }

  groupHistoryFor(key, agent) {
    if (this.stopped || !this.config.allowGroupHistoryTool) return undefined
    const history = this.expectTurn.get(key)?.history
    return history && history.agent === agent ? history.readMore : undefined
  }

  /** 无进行中轮次时，把这条消息的发送人记为当前轮发起人。 */
  pinInitiator(key, turn) {
    if (this.expectTurn.has(key)) return
    this.initiators.set(key, { ...turn })
  }

  /**
   * 跨插件身份：agent 正处于飞书轮次时返回身份，否则 undefined。
   * 轮次结束（expectTurn 清除）后不再返回。
   * - 共享群会话（scope=chat）：会话主人（建出会话或执行 /new 的人），与本轮谁发言无关；
   * - 私聊与每人独立群会话：该轮发起人。
   * speaker* 字段另列本轮发言人（开出这一轮的那条飞书入站消息的发送人），与会话主人无关；
   * 不是入站消息开出的轮次（子agent 唤醒轮等）发言人为空串。管理员判定只能看发言人。
   *
   * @param {any} agent
   * @returns {import('./turn-identity.js').TurnIdentity | undefined}
   */
  identityOf(agent) {
    const current = this.turnOf(agent)
    if (!current || !this.expectTurn.has(current.key)) return undefined
    // 定时任务轮没有飞书发言人：不冒用会话主人或上一轮发起人（MCP 调用不带用户 _meta，管理员工具会拒绝）
    if (isScheduleTurnActive(this.expectTurn.get(current.key))) return undefined
    // 共享群会话取映射里的会话主人；主人缺失（旧条目）时身份清空（fail closed），
    // 不能退回最近一条消息的发送人。发起人记录缺失同理。
    const shared = current.chatType !== 'p2p' && this.config.groupSessionScope !== 'user'
    let who = {}
    if (shared) {
      // 活会话记住的主人优先：映射行可能已被淘汰；没有活会话记录时再看映射
      const live = typeof this.agents.ownerOf === 'function' ? this.agents.ownerOf(current.key) : undefined
      const saved = this.store.get(current.key)
      const owner = live || (saved && saved.owner)
      if (owner && (owner.userId || owner.openId)) who = { ...owner, senderName: owner.name }
    } else {
      who = this.initiators.get(current.key) || {}
    }
    const entry = this.expectTurn.get(current.key)
    const speaker = isInboundTurnActive(entry) ? this.initiators.get(current.key) || {} : {}
    return {
      userId: who.userId || '',
      openId: who.openId || '',
      unionId: who.unionId || '',
      senderName: who.senderName || '',
      chatId: current.chatId || '',
      // 缺 chat_type 按群聊处理（fail closed）：私聊才能做插件与 skill 的写操作
      chatType: current.chatType === 'p2p' ? 'p2p' : 'group',
      sessionId: current.sessionId || '',
      speakerUserId: speaker.userId || '',
      speakerOpenId: speaker.openId || '',
      ...(speaker.messageId ? {
        appId: this.config.appId,
        messageId: speaker.messageId,
        tenantKey: speaker.tenantKey || '',
        senderTenantKey: speaker.senderTenantKey || '',
        threadId: speaker.threadId || '',
      } : {}),
    }
  }

  /**
   * 解析发送人姓名（可选能力）：需要通讯录权限 contact:contact.base:readonly。
   * 缺少权限时告警，其他失败只记 debug。失败时缓存空值 —— 姓名是锦上添花，不能拖慢甚至打断消息投递。
   */
  async resolveSenderName(openId) {
    if (!this.config.resolveSenderName || !openId) return ''
    const cached = this.names.get(openId)
    const now = Date.now()
    if (cached && now - cached.at < NAME_CACHE_MS) return cached.name
    let name = ''
    try {
      name = await this.api.userName(openId)
    } catch (error) {
      if (error?.code === 99991672) {
        this.log.warn('查询飞书姓名被拒绝，请检查应用身份权限 contact:contact.base:readonly 并确认版本已发布', { code: error.code })
      } else {
        this.log.debug('解析飞书用户名失败', { openId, error: String(error) })
      }
    }
    this.names.set(openId, { name, at: now })
    return name
  }

  titleOf(message, senderName) {
    const base = message.chatType === 'group' ? '飞书群聊' : '飞书'
    const name = String(senderName || '').trim()
    if (name) return base + ' · ' + name
    return base + ' · ' + String(message.senderOpenId || message.chatId).slice(-6)
  }

  remember(messageId) {
    this.seen.add(messageId)
    if (this.seen.size <= SEEN_LIMIT) return
    const oldest = this.seen.values().next().value
    if (oldest !== undefined) this.seen.delete(oldest)
  }

  /** 对「不支持的消息类型」给一次温和提示（带静默窗口）。 */
  async hintUnsupported(chatId, messageType) {
    if (!chatId) return
    const now = Date.now()
    const last = this.hinted.get(chatId) || 0
    if (now - last < UNSUPPORTED_HINT_INTERVAL_MS) return
    this.hinted.set(chatId, now)
    await this.api
      .sendText(chatId, unsupportedMessageHint(messageType))
      .catch(() => {})
  }
}

function groupReply(message, mode) {
  if (message.chatType !== 'group' || !message.messageId) return undefined
  const inThread = mode === 'thread'
  const mention = !inThread && /^ou_[a-zA-Z0-9_-]+$/.test(message.senderOpenId) ? message.senderOpenId : ''
  return { messageId: message.messageId, inThread, mention }
}

/**
 * 不支持的消息类型给用户的提示。
 * 富文本（post）现在是支持的，只有「富文本里没有文字」才会走到这里，说法要与之区分，
 * 否则用户看到「收到的是 post」会以为格式不认识。
 */
function unsupportedMessageHint(messageType) {
  if (messageType === 'post') {
    return '这条富文本里没有解析到文字（图片 / 附件暂时还不支持），请直接发文字。'
  }
  return '暂时只支持文本消息，收到的是 ' + String(messageType || '未知类型') + '。'
}

/**
 * 最多等 ms 毫秒；超时返回 timedOut 哨兵（计时器 unref，不拖住进程退出）。
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {symbol} timedOut
 * @returns {Promise<T | symbol>}
 */
function withTimeout(promise, ms, timedOut) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timedOut), ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer))
}

/** 把认领记录里的某个 turn 标成定时任务轮 */
function markScheduleTurn(entry, turn) {
  if (!entry || !Number.isFinite(Number(turn))) return
  if (!entry.scheduleTurns) entry.scheduleTurns = new Set()
  entry.scheduleTurns.add(Number(turn))
}

/**
 * 认领记录当前是不是定时任务轮。currentTurn 由 start 帧写入；还没有帧时，
 * 只要已认领了定时任务轮且不是在等入站首帧，就按定时任务轮算（fail closed）。
 */
function isScheduleTurnActive(entry) {
  if (!entry || !entry.scheduleTurns || entry.scheduleTurns.size === 0) return false
  if (Number.isFinite(entry.currentTurn)) return entry.scheduleTurns.has(entry.currentTurn)
  return !entry.wildcard
}

/**
 * 认领记录当前是不是飞书入站消息开出的轮次：还在等入站首帧（wildcard），
 * 或 start 帧写入的 currentTurn 是由入站认领定型的那一轮。
 */
function isInboundTurnActive(entry) {
  if (!entry) return false
  if (Number.isFinite(entry.currentTurn)) return Boolean(entry.inboundTurns && entry.inboundTurns.has(entry.currentTurn))
  return entry.wildcard === true
}

/** 用户消息的正文（文本段拼接） */
function messageText(message) {
  const content = message && Array.isArray(message.content) ? message.content : []
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

/** dsh-schedule 的变更通知（index.ts 的 notify）：以 `[SCHEDULE CHANGE]` 开头 */
function isScheduleChange(message) {
  return messageText(message).trimStart().startsWith(SCHEDULE_CHANGE_PREFIX)
}

/** 读 `<field>: <JSON>` 形式的一行；不是合法 JSON 时为 undefined */
function jsonLine(text, field) {
  const prefix = field + ': '
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith(prefix)) continue
    try {
      return JSON.parse(line.slice(prefix.length))
    } catch {
      return undefined
    }
  }
  return undefined
}

/** 正文里自带的任务标题（`schedule_title_json`）；没有或解析失败为空串 */
function scheduleTitleOf(text) {
  const value = jsonLine(text, 'schedule_title_json')
  return typeof value === 'string' ? value.trim() : ''
}

/** 正文里的任务 id：单条提醒是 `schedule_id_json`，批量提醒是 `reminders_json[].schedule_id` */
function scheduleIdsOf(text) {
  const single = jsonLine(text, 'schedule_id_json')
  if (typeof single === 'string' && single) return [single]
  const batch = jsonLine(text, 'reminders_json')
  if (!Array.isArray(batch)) return []
  const ids = batch.map((item) => (item && typeof item.schedule_id === 'string' ? item.schedule_id : '')).filter(Boolean)
  return [...new Set(ids)]
}

/** `定时任务：<标题>`，多个任务用顿号连起来，过长截断 */
function scheduleCardTitle(titles) {
  const joined = titles.join('、')
  const clipped = joined.length > SCHEDULE_TITLE_MAX_CHARS ? joined.slice(0, SCHEDULE_TITLE_MAX_CHARS) + '…' : joined
  return SCHEDULE_TITLE + '：' + clipped
}

/** 中断一个不在 live 池里的 agent（定时任务推送盯着的会话）；没在跑时返回 false */
function cancelAgent(agent, log) {
  if (!agent || agent.status !== 'running') return false
  try {
    agent.cancel(new Error('feishu: /stop'))
    return true
  } catch (error) {
    log.warn('中断会话失败', { sessionId: agent.session && agent.session.id, error: String(error) })
    return false
  }
}

function describeError(error, finalOnly) {
  const raw = (() => {
    if (!error) return '未知错误'
    if (error instanceof Error) return error.message
    if (typeof error === 'string') return error
    if (error.message) return String(error.message)
    return String(error)
  })()
  // 把 dsh 内核的报错翻成人话：飞书用户看不到「AgentOptions」这种词也没用
  if (raw.includes('has no provider/model')) {
    return '这个飞书会话还没有可用的默认模型：先在 dsh 界面里选一次模型（会记为默认），再发一次消息'
  }
  if (raw.includes('model-unavailable') || raw.includes('provider-models-unavailable')) {
    return '默认模型当前不可用（可能是 API Key 没配或模型下线）：在 dsh 里换一个模型后再试'
  }
  // 上游异常有时会带工具名、调用参数或响应原文。
  return finalOnly ? '本轮未能完成，请稍后重试' : raw
}
/**
 * 一轮消息的发送人作为会话主人。
 * @param {{ userId?: string, openId?: string, unionId?: string, senderName?: string }} turn
 * @returns {import('./session-store.js').Owner}
 */
export function ownerOfTurn(turn) {
  return normalizeOwner({ userId: turn.userId, openId: turn.openId, unionId: turn.unionId, name: turn.senderName })
}
