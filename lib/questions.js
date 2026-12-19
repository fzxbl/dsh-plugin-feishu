import { randomUUID } from 'node:crypto'
import { buildQuestionCard, parseCardAction, CUSTOM_ANSWER_MAX } from './question-card.js'

/**
 * 飞书侧的人机问答：接 dsh 的 `user-questions/request` waterfall。
 *
 * 为什么不另造一条问答通道：dsh 的提问是「工具调用暂停，等 answerer 返回」，
 * 只有把答案作为答案返回，暂停中的工具调用才会继续；另发一条普通消息只会变成新一轮对话。
 *
 * 一个会话同一时刻只允许一个问题在等：飞书是线性对话，两个问题叠在一起，
 * 用户分不清在回答哪一个，回调也对不上号。
 */

/** 超时上下限：太短会把正常思考打断，太长等于永久挂住 */
const MIN_TIMEOUT_MS = 10 * 1000
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

/** 已结束问题的快照保留时长：处理「卡片已经翻成终态，用户又点了一下」的迟到回调 */
const SETTLED_TTL_MS = 30 * 60 * 1000

/**
 * 把用户的自由文本解析成答案。
 * 规则（从最确定到最宽松）：
 *   1. 纯数字 -> 第 N 个选项（飞书里最顺手的回答方式）
 *   2. 与某个选项标签完全一致 -> 选它
 *   3. 多选题 -> 按逗号/顿号/空格拆分后取能对上的项
 *   4. 包含关系（只输入了选项的一部分）-> 选第一个包含它的选项
 *   5. 都对不上 -> 作为自定义回答（custom），selected 为空
 *
 * @param {{ id: string, options?: Array<{label: string}>, multiSelect?: boolean }} question
 * @param {string} text
 * @returns {{ picks: string[], custom?: string }}
 */
export function parseTextAnswer(question, text) {
  const raw = String(text || '').trim()
  const options = Array.isArray(question && question.options) ? question.options : []
  const labels = options.map((option) => String(option.label))
  if (labels.length === 0) return { picks: [], custom: raw }

  const index = Number(raw)
  if (Number.isInteger(index) && index >= 1 && index <= labels.length) {
    return { picks: [labels[index - 1]] }
  }
  if (labels.indexOf(raw) >= 0) return { picks: [raw] }

  if (question && question.multiSelect) {
    const parts = raw.split(/[,，、\s]+/).map((part) => part.trim()).filter(Boolean)
    const matched = parts.filter((part) => labels.indexOf(part) >= 0)
    if (matched.length > 0) return { picks: matched }
  }

  const fuzzy = labels.find((label) => raw !== '' && (label.indexOf(raw) >= 0 || raw.indexOf(label) >= 0))
  if (fuzzy) return { picks: [fuzzy] }

  return { picks: [], custom: raw }
}

/**
 * 把一次点击/一段文本归一化成 dsh 的答案项。
 * 选项标签对不上的一律丢弃：模型只应看到它给出的选项，或被明确标成 custom 的自由输入。
 */
function normalizeAnswer(question, payload) {
  const options = Array.isArray(question.options) ? question.options : []
  const labels = options.map((option) => String(option.label))
  const picks = (payload.picks || []).map((item) => String(item)).filter((item) => labels.length === 0 || labels.indexOf(item) >= 0)
  const custom = typeof payload.custom === 'string' ? payload.custom.trim().slice(0, CUSTOM_ANSWER_MAX) : ''

  if (picks.length > 0) {
    return {
      id: question.id,
      selected: question.multiSelect ? picks : [picks[0]],
      ...(custom ? { custom } : {}),
    }
  }
  return { id: question.id, selected: [], ...(custom ? { custom } : {}) }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export class QuestionHub {
  constructor(options) {
    const settings = options || {}
    this.api = settings.api
    this.log = settings.log
    this.config = settings.config || {}
    /** @type {Map<string, object>} 会话键 -> 待回答的问题 */
    this.pending = new Map()
    /** @type {Map<string, object>} requestId -> 已结束问题的快照（迟到点击时用来回终态卡） */
    this.settled = new Map()
    this.timeoutMs = clamp(Number(this.config.askTimeoutMs) || DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
  }

  /** 会话里正在等回答的问题；bridge 用它判断「这条文本是回答还是新消息」 */
  pendingFor(key) {
    return this.pending.get(key)
  }

  /**
   * 把提问发到飞书并等一个答案。
   * @param {{ questions: Array<object>, signal?: AbortSignal }} request
   * @param {{ key: string, chatId: string, openId?: string }} turn
   * @returns {Promise<{ answers: Array<{id: string, selected: string[], custom?: string}> }>}
   */
  async ask(request, turn) {
    const key = turn.key
    const questions = Array.isArray(request && request.questions) ? request.questions : []
    if (questions.length === 0) throw new Error('提问里没有任何问题')
    if (this.pending.has(key)) throw new Error('飞书里上一个问题还没有回答，请先回答它再继续')

    const pending = {
      requestId: randomUUID(),
      key,
      chatId: turn.chatId,
      asker: String(turn.openId || ''),
      reply: turn.reply,
      questions,
      answers: new Map(),
      messageId: '',
      settled: false,
    }
    pending.promise = new Promise((resolve, reject) => {
      pending.resolve = resolve
      pending.reject = reject
    })
    this.pending.set(key, pending)

    this.watchAbort(pending, request && request.signal)
    pending.timer = setTimeout(() => this.timeout(pending), this.timeoutMs)
    // 不吊住进程退出：插件停掉时由 cancelAll 兜底
    if (typeof pending.timer.unref === 'function') pending.timer.unref()

    try {
      const card = buildQuestionCard({ questions, requestId: pending.requestId, ns: this.config.cardNs })
      if (turn.reply?.mention) {
        card.elements.unshift({ tag: 'div', text: { tag: 'lark_md', content: '<at id=' + turn.reply.mention + '></at>' } })
      }
      pending.messageId = await this.api.sendInteractive(turn.chatId, card, { reply: turn.reply })
      this.log.info('提问已发到飞书', { key, count: questions.length, messageId: pending.messageId })
    } catch (error) {
      this.settleError(pending, new Error('把问题发到飞书失败：' + describeError(error)))
    }

    return pending.promise
  }

  /**
   * 用户直接回文字：当作「下一个还没答的问题」的答案。
   * @returns {boolean} 是否被当成答案消费掉了
   */
  answerByText(key, text) {
    const pending = this.pending.get(key)
    if (!pending) return false
    const raw = String(text || '').trim()
    if (!raw) return false
    const question = pending.questions.find((item) => !pending.answers.has(item.id))
    if (!question) return false
    const result = this.record(pending, question, parseTextAnswer(question, raw))
    if (result.accepted) void this.refreshCard(pending, result.allAnswered ? 'done' : 'pending')
    return result.accepted
  }

  /**
   * 卡片按钮 / 表单回调。
   *
   * 必须是同步返回：飞书长连接把回调返回值直接当作响应，
   * 返回 Promise 的话飞书那边看到的是空对象，点击就没有任何反馈。
   * 返回一张同 requestId 的新卡，飞书会原地刷新，不再另发「已记录」消息。
   *
   * @returns {{ toast?: { type: string, content: string }, card?: { type: 'raw', data: object } }}
   */
  onCardAction(raw) {
    const parsed = parseCardAction(raw)
    if (!parsed) return toast('这个按钮已失效')
    const pending = this.findByRequestId(parsed.requestId)
    if (!pending) {
      const settled = this.settled.get(parsed.requestId)
      if (settled) return { toast: { type: 'info', content: '这个问题已经结束了' } }
      return toast('这个问题已经回答过了')
    }
    if (pending.asker && parsed.operatorOpenId && parsed.operatorOpenId !== pending.asker) {
      // 群里任何人都能看到卡片，但只有发起这一轮的人能作答
      return toast('只有提问人本人可以回答这个问题')
    }
    const question = pending.questions.find((item) => item.id === parsed.questionId)
    if (!question) return toast('这个问题已失效')
    if (pending.answers.has(question.id)) return toast('你已经回答过这一题了')

    let payload
    if (parsed.fromForm) {
      const text = String(parsed.customText || '').trim().slice(0, CUSTOM_ANSWER_MAX)
      if (!text) return toast('请先输入内容，再点「提交输入」')
      payload = { picks: [], custom: text }
    } else {
      if (parsed.picks.length === 0) return toast('这个按钮没有携带可用的答案')
      payload = { picks: parsed.picks }
    }

    const result = this.record(pending, question, payload)
    if (!result.accepted) return toast('这一题已经回答过了')
    return { card: { type: 'raw', data: this.renderCard(pending, result.allAnswered ? 'done' : 'pending') } }
  }

  /** 取消某个会话的提问（/stop、/new、插件停止时） */
  cancel(key, reason) {
    const pending = this.pending.get(key)
    if (!pending) return false
    this.settleError(pending, new Error(reason || '提问已取消'), '这次提问已取消。', 'canceled')
    return true
  }

  /** 取消所有提问：插件卸载/重连时不留悬空 Promise */
  cancelAll(reason) {
    for (const key of [...this.pending.keys()]) this.cancel(key, reason || '插件已停止')
  }

  // ---- 内部 ----

  findByRequestId(requestId) {
    for (const pending of this.pending.values()) {
      if (pending.requestId === requestId) return pending
    }
    return undefined
  }

  renderCard(pending, status, note) {
    return buildQuestionCard({
      questions: pending.questions,
      requestId: pending.requestId,
      answers: pending.answers,
      status,
      note,
      ns: this.config.cardNs,
    })
  }

  /**
   * 把一次作答写入内存。
   * 不在答题过程中发额外文本：答案是否被记住由卡片原地刷新体现，避免多题时刷屏。
   */
  record(pending, question, payload) {
    if (pending.settled || pending.answers.has(question.id)) return { accepted: false, allAnswered: false }
    pending.answers.set(question.id, normalizeAnswer(question, payload))
    const left = pending.questions.filter((item) => !pending.answers.has(item.id))
    if (left.length === 0) {
      this.settle(pending, { answers: pending.questions.map((item) => pending.answers.get(item.id)) }, 'done')
      return { accepted: true, allAnswered: true }
    }
    this.log.debug('还有问题没回答', { key: pending.key, left: left.length })
    return { accepted: true, allAnswered: false }
  }

  /**
   * 原地刷新选择题消息。
   * 用 im/v1/messages PATCH 而不是 CardKit：选择题是普通 interactive 消息，
   * CardKit 的 updateCard 只服务于 CardKit 创建的卡片。
   */
  async refreshCard(pending, status, note) {
    if (!pending.messageId || typeof this.api.patchCardMessage !== 'function') return false
    try {
      await this.api.patchCardMessage(pending.messageId, this.renderCard(pending, status, note))
      return true
    } catch (error) {
      this.log.warn('刷新选择题卡片失败', { messageId: pending.messageId, error: describeError(error) })
      return false
    }
  }

  watchAbort(pending, signal) {
    if (!signal || typeof signal.addEventListener !== 'function') return
    const onAbort = () => this.settleError(pending, new Error('提问已被取消（dsh 侧中止了这次等待）'), '这次提问已取消。', 'canceled')
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pending.stopWatching = () => signal.removeEventListener('abort', onAbort)
  }

  timeout(pending) {
    const minutes = Math.round(this.timeoutMs / 60000)
    this.settleError(
      pending,
      new Error('飞书里 ' + minutes + ' 分钟没有回答这个问题，提问已取消'),
      '⏰ 没有等到你的回答，这次提问已取消（需要的话让 dsh 重新问一次）。',
      'timeout',
    )
  }

  settle(pending, answer, status) {
    if (pending.settled) return
    this.finish(pending, status || 'done')
    pending.resolve(answer)
  }

  settleError(pending, error, notice, status) {
    if (pending.settled) return
    this.finish(pending, status || 'canceled')
    // 卡片刷新成功就不再补一条纯文本；只有没有卡片或刷新失败时才退化为文字通知
    void this.refreshCard(pending, status || 'canceled', notice).then((updated) => {
      if (!updated && notice) void this.api.sendText(pending.chatId, notice, pending.reply).catch(() => {})
    })
    pending.reject(error)
  }

  finish(pending, status) {
    pending.settled = true
    this.pending.delete(pending.key)
    if (pending.timer) clearTimeout(pending.timer)
    if (typeof pending.stopWatching === 'function') pending.stopWatching()
    const snapshot = {
      requestId: pending.requestId,
      questions: pending.questions,
      answers: new Map(pending.answers),
      status,
    }
    this.settled.set(pending.requestId, snapshot)
    const timer = setTimeout(() => this.settled.delete(pending.requestId), SETTLED_TTL_MS)
    if (typeof timer.unref === 'function') timer.unref()
  }
}

function toast(content) {
  return { toast: { type: 'info', content } }
}

function describeError(error) {
  if (!error) return '未知错误'
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error.message || error)
}
