/**
 * 飞书工具：只有「由本插件驱动的会话」才看得见。
 *
 * 三个前提，缺一个都不要把工具挂上去：
 * 1. 用 `register(definition, { when })` 按模型步求值 —— false 时工具对这一步不可见
 *    （不进工具描述、不进 PTC 绑定、不可执行），Web 直开的会话不会看到它；
 * 2. 执行时再核一次来源 —— when 只保证「会话是飞书的」，不保证「这一轮是飞书发起的」；
 * 3. 群历史还须绑定本轮实际认领的群内 @ 消息，不能从会话记录推断。
 */
import { HISTORY_NOTICE } from './group-history.js'

const HISTORY_TOOL = 'feishu_read_group_history'

/** @type {((definition: object) => object)|undefined} */
let defineTool
try {
  // 宿主工具包是可选依赖，原生群历史工具不依赖它。
  ;({ defineTool } = await import('@deepseek-ai/dsh-tools'))
} catch (error) {
  defineTool = undefined
}

const NOT_FEISHU = '当前会话不是由飞书驱动的，这个工具不可用'

/**
 * 构造工具定义（纯构造函数，便于单测直接检查 schema）。
 * defineTool 允许注入：单测不依赖宿主包的解析结果，避免「解析不到 -> 零工具」把测试也带绿。
 *
 * @param {{ registry: { ownerOf: (agent: any) => any }, defineTool?: Function }} options
 * @returns {object[]}
 */
export function buildFeishuTools(options) {
  const registry = options && options.registry
  const define = (options && options.defineTool) || defineTool
  if (!registry) return []
  if (typeof define !== 'function') return [groupHistoryTool(registry)]
  return [
    identityTool(registry, define),
    sendTool(registry, define),
    approvalSubmitTool(registry, define),
    approvalStatusTool(registry, define),
    groupHistoryTool(registry),
  ]
}

/** 宿主包是否可用（诊断用：插件页/日志里能看出工具面为什么没挂上） */
export function hasDefineTool() {
  return typeof defineTool === 'function'
}

/**
 * 把飞书工具注册到宿主。
 * @param {{ ctx: any, registry: object, log: object, defineTool?: Function }} options
 * @returns {number} 实际注册的工具数量
 */
export function registerFeishuTools(options) {
  const { ctx, registry, log } = options || {}
  const define = (options && options.defineTool) || defineTool
  if (typeof define !== 'function') {
    log?.warn?.('无法加载 @deepseek-ai/dsh-tools，仅注册原生群历史工具')
  }
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    log?.warn?.('宿主未提供 tools 服务，飞书工具未注册')
    return 0
  }

  const definitions = buildFeishuTools({ registry, log, defineTool: define })
  let registered = 0
  for (const definition of definitions) {
    const when = definition.name === HISTORY_TOOL
      ? context => Boolean(historyReader(registry, context?.agent))
      : context => registry.owns(context?.agent)
    // 单个工具注册失败不能拖垮整个插件：桥接、身份、选择题都还在跑，工具面少一个就少一个
    try {
      ctx.tools.register(definition, { when })
      registered += 1
    } catch (error) {
      log?.warn?.('注册飞书工具失败', {
        tool: definition.name,
        error: String((error && error.message) || error),
      })
    }
  }
  log?.info?.('飞书工具已注册', { tools: registered })
  return registered
}

function historyReader(registry, agent) {
  const owner = registry.ownerOf(agent)
  return owner?.bridge.groupHistoryFor?.(owner.key, agent)
}

// Use a native DSH ToolDefinition with full JSON Schemas. The profile's
// optional defineTool helper need not be resolvable from a linked plugin.
function groupHistoryTool(registry) {
  return {
    name: HISTORY_TOOL,
    description: '读取当前群的主群消息和话题回复，可跨上次 @ 和 /new。默认跳过本次已附加的消息；指定 before 可按时间重新查。始终排除本机器人。'
      + '每批按时间正序返回。仅在 hasMore 为真且仍缺信息时继续调用，每轮最多 3 次。' + HISTORY_NOTICE + '。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        count: { type: 'integer', minimum: 1, maximum: 50, description: '本次最多读取的条数，默认 20' },
        before: { type: 'string', description: '可选，指定带时区的 ISO 8601 时间，重新查该时刻前的消息。省略则继续当前查询。' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          reason: { type: 'string' },
          messages: { type: 'array', items: {
            type: 'object', additionalProperties: false, required: ['sender', 'id', 'text'],
            properties: {
              sender: { type: 'string', enum: ['user', 'bot'] },
              id: { type: 'string', description: '发言人 ID 尾号' },
              text: { type: 'string' },
              time: { type: 'string', description: '消息时间，UTC' },
              topic: { type: 'boolean', description: '是否属于话题' },
            },
          } },
          hasMore: { type: 'boolean', description: '本轮能否继续向前查询' },
          callsLeft: { type: 'integer' },
        },
      },
      render: (_, value) => [{ type: 'text', text: value.ok ? HISTORY_NOTICE + '\n' + JSON.stringify(value) : value.reason }],
    },
    async execute(args, exec) {
      const read = historyReader(registry, exec?.agent)
      const denied = { ok: false, reason: '本轮无法读取群历史' }
      if (!read || exec.signal?.aborted) return denied
      const result = await read(args?.count, exec.signal, args?.before)
      return !exec.signal?.aborted && historyReader(registry, exec.agent) === read ? result : denied
    },
  }
}

function identityTool(registry, define) {
  return define({
    name: 'feishu_identity',
    description:
      '查询当前对话绑定的飞书身份：单聊还是群聊、对方 open_id、插件内的会话键与会话 ID。'
      + '只在本会话由飞书驱动时可用；提问人的姓名取决于插件配置是否开启姓名解析。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true, description: '是否查到身份' },
          reason: { type: 'string', description: '不可用的原因（ok=false 时）' },
          chatId: { type: 'string', description: '飞书会话（chat）ID' },
          chatType: { type: 'string', description: 'p2p 单聊 / group 群聊' },
          openId: { type: 'string', description: '最近一条消息的发送人 open_id' },
          senderName: { type: 'string', description: '发送人姓名；未开启解析时为空' },
          chatKey: { type: 'string', description: '插件内部的会话键（群话题会带 topic 后缀）' },
          sessionId: { type: 'string', description: 'dsh 会话 ID' },
        },
        additionalProperties: false,
      },
      render: (args, value) => [{ type: 'text', text: renderIdentity(value) }],
    },
    async execute(args, exec) {
      const owner = registry.ownerOf(exec && exec.agent)
      if (!owner) return { ok: false, reason: 'not-feishu-session' }
      const turn = owner.turn || {}
      return {
        ok: true,
        chatId: String(turn.chatId || ''),
        chatType: String(turn.chatType || ''),
        openId: String(turn.openId || ''),
        senderName: String(turn.senderName || ''),
        chatKey: String(owner.key || ''),
        sessionId: String(turn.sessionId || ''),
      }
    },
  })
}

function sendTool(registry, define) {
  return define({
    name: 'feishu_send',
    description:
      '往当前飞书会话里单独发一条文本消息（不会另开回复卡片）。'
      + '适合把结论、链接、提醒单独推给对方；正常回答直接写在正文里即可，不需要调用它。',
    parameters: {
      text: { type: 'string', required: true, description: '要发送的纯文本（飞书 text 消息）' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true, description: '是否发送成功' },
          messageId: { type: 'string', description: '发送成功后的 message_id' },
          reason: { type: 'string', description: '失败原因（ok=false 时）' },
        },
        additionalProperties: false,
      },
      render: (args, value) => [
        { type: 'text', text: value.ok ? '已发送到飞书（message_id ' + value.messageId + '）' : '未发送：' + value.reason },
      ],
    },
    async execute(args, exec) {
      const owner = registry.ownerOf(exec && exec.agent)
      if (!owner) return { ok: false, reason: 'not-feishu-session' }
      const text = String((args && args.text) || '').trim()
      if (!text) return { ok: false, reason: '文本为空' }
      const chatId = String((owner.turn && owner.turn.chatId) || '')
      if (!chatId) return { ok: false, reason: '找不到这个会话对应的飞书 chat' }
      try {
        const messageId = await owner.bridge.api.sendText(chatId, text)
        return { ok: true, messageId: String(messageId || '') }
      } catch (error) {
        return { ok: false, reason: describeError(error) }
      }
    },
  })
}

function approvalSubmitTool(registry, define) {
  return define({
    name: 'feishu_learn_approval_submit',
    description:
      '调用飞书审批应用，为当前飞书会话发起一条审批（例如 /learn 进化前的授权）。'
      + '只建单并立即返回审批实例号，不等待审批结果；随后必须用 feishu_learn_approval_status 查状态，'
      + '拿到 APPROVED 之前不要执行被授权的操作，也不要重复提交。',
    parameters: {
      body: {
        type: 'string',
        required: true,
        description: '填进审批表单正文的文字：要做什么、为什么、影响哪些文件；写给审批人看',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true, description: '是否成功创建审批实例' },
          instanceCode: { type: 'string', description: '审批实例号，查状态时原样传回' },
          message: { type: 'string', description: '给模型看的下一步说明' },
          reason: { type: 'string', description: '失败原因（ok=false 时）' },
        },
        additionalProperties: false,
      },
      render: (args, value) => [
        { type: 'text', text: value && value.message ? value.message : (value && value.reason ? '提交审批失败：' + value.reason : '提交审批失败') },
      ],
    },
    async execute(args, exec) {
      const owner = registry.ownerOf(exec && exec.agent)
      if (!owner) return { ok: false, instanceCode: '', reason: 'not-feishu-session', message: '当前会话不是由飞书驱动的，不能发起飞书审批' }
      const client = owner.bridge && owner.bridge.approval
      if (!client) return { ok: false, instanceCode: '', reason: 'approval-unavailable', message: '飞书审批客户端不可用' }
      const body = String((args && args.body) || '').trim()
      if (!body) return { ok: false, instanceCode: '', reason: '审批正文为空', message: '提交审批失败：审批正文为空。不要执行被授权的操作。' }
      const applicantOpenId = String((owner.turn && owner.turn.openId) || '')
      try {
        const result = await client.create({ body, applicantOpenId })
        return {
          ok: result.ok === true,
          instanceCode: String(result.instanceCode || ''),
          message: String(result.message || ''),
          reason: result.ok === true ? '' : String(result.detail || ''),
        }
      } catch (error) {
        return { ok: false, instanceCode: '', reason: describeError(error), message: '提交审批失败：' + describeError(error) }
      }
    },
  })
}

function approvalStatusTool(registry, define) {
  return define({
    name: 'feishu_learn_approval_status',
    description:
      '查询一条飞书审批实例的当前状态（只查一次，不轮询）。'
      + '返回 APPROVED 才能继续执行被授权的操作；PENDING / 查询失败都不等于通过，'
      + '隔一会儿用同一个实例号再查，不要重复提交审批。',
    parameters: {
      instanceCode: {
        type: 'string',
        required: true,
        description: 'feishu_learn_approval_submit 返回的审批实例号',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true, description: '这次查询是否成功（PENDING 也算成功）' },
          status: { type: 'string', description: 'PENDING / APPROVED / REJECTED / CANCELED' },
          instanceCode: { type: 'string', description: '审批实例号' },
          message: { type: 'string', description: '给模型看的下一步说明' },
          reason: { type: 'string', description: '查询失败原因（ok=false 时）' },
        },
        additionalProperties: false,
      },
      render: (args, value) => [
        { type: 'text', text: value && value.message ? value.message : '审批状态：' + String((value && value.status) || 'PENDING') },
      ],
    },
    async execute(args, exec) {
      const owner = registry.ownerOf(exec && exec.agent)
      if (!owner) return { ok: false, status: 'PENDING', instanceCode: '', reason: 'not-feishu-session', message: '当前会话不是由飞书驱动的，查不到飞书审批' }
      const client = owner.bridge && owner.bridge.approval
      if (!client) return { ok: false, status: 'PENDING', instanceCode: '', reason: 'approval-unavailable', message: '飞书审批客户端不可用' }
      const instanceCode = String((args && args.instanceCode) || '').trim()
      try {
        const result = await client.query(instanceCode)
        return {
          ok: result.ok === true,
          status: String(result.status || 'PENDING'),
          instanceCode: String(result.instanceCode || ''),
          message: String(result.message || ''),
          reason: result.ok === true ? '' : String(result.detail || ''),
        }
      } catch (error) {
        return { ok: false, status: 'PENDING', instanceCode, reason: describeError(error), message: '查询审批状态失败：' + describeError(error) + '。不要执行被授权的操作。' }
      }
    },
  })
}

function renderIdentity(value) {
  if (!value || value.ok !== true) return NOT_FEISHU
  const kind = value.chatType === 'group' ? '群聊' : '单聊'
  const who = value.senderName ? value.senderName + '（' + value.openId + '）' : value.openId
  return '飞书' + kind + '：' + who + '\n会话键 ' + value.chatKey + '，dsh 会话 ' + value.sessionId
}

function describeError(error) {
  if (!error) return '未知错误'
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error.message || error)
}
