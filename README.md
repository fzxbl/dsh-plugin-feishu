# dsh-plugin-feishu

**DeepSeek Harness（DSH）的飞书插件** —— 把 DSH 会话接进飞书 / Lark 长连接，回复以流式卡片回写。

- 这是 **DSH 插件**（cordis 插件包），装进 DSH 的 profile 后由 DSH 进程加载，**不需要**另起守护进程、不需要公网回调地址。
- 收发都走飞书**长连接（WebSocket）**，只要求本机出网；也没有 ngrok / 反向代理这些事。
- 与 [pi-feishu-bridge](https://github.com/suveng/pi-feishu-bridge) 的关系：那个是给 pi 用的独立桥接进程，本插件是它的 DSH 版思路 —— 直接嵌进宿主进程，用 DSH 自己的 Agent API 驱动会话。

## 能力

| 能力 | 说明 |
| --- | --- |
| 单聊 / 群聊 / 话题 | 主群与话题可独立或合并；群成员可整群共享或按人隔离，两个维度独立配置 |
| 群聊上下文 | 可在群内 @ 本机器人时，补入提问前的群消息，支持过滤机器人 |
| 群回复 | 默认引用原消息，结束后才在回复卡上 @ 提问人。可切换为在原消息下开启话题 |
| 回复卡片 | 默认在同一张卡上更新耗时、思考轮数和工具调用统计，结束时显示答案、Token 用量、上下文和模型 |
| 会话保持 | 飞书会话 ↔ DSH 会话映射落盘，DSH 重启后接着聊；网页端正开着的同一条会话会被直接复用（真恢复不了才新建） |
| 消息串行 | 同一会话连发多条按顺序处理，不会两条消息抢同一个轮次 |
| 权限白名单 | 只认指定 open_id；留空则谁都能用（建议自用场景也配一下） |
| 斜杠命令 | `/new` `/stop` `/status` `/cwd` `/whoami` `/help`，不进模型上下文 |
| 提问人身份 | 每条消息首行带 `【飞书 · 群聊|单聊 · 张三(90abcdef)】`，模型一眼看到是谁、从哪来；详细字段走 `feishu_identity` 工具 |
| 飞书工具 | 只在飞书发起的轮次里可见：`feishu_identity`（查提问人）、`feishu_send`（主动补发一条文本）、`feishu_learn_approval_submit` / `feishu_learn_approval_status`（建审批单 / 查审批状态） |
| 选择题 | 模型用 `ask_user_question` 提问时，问题以卡片发到飞书：点按钮即答，也可以在卡片输入框自由输入（最多 200 字），或直接回文字 |
| 飞书审批 | 模型调用飞书审批应用建单、用实例号查状态：典型用法是 `/learn` 进化前拿到 `APPROVED` 再动文件；审批定义号在插件页「审批」分组配置 |
| 执行过程 | 设置 `finalOnly=false` 可在卡片顶部展开「执行过程」查看每一步的工具、状态和耗时 |
| 子agent 唤醒轮 | 子agent 异步跑完把主 agent 叫醒时，这一轮的回复同样回传飞书：新开一张「子agent 回来了 · <id 前 6 位>」卡，执行过程面板照常；网页端轮次不受影响 |
| 流式正文模式 | 开启流式后，默认把中间步骤的旁白收进执行过程面板，正文只保留最后一步。 |
| 停止按钮 | 回复中的卡片末尾有「停止」，点一下中断本轮（等价于 `/stop`），卡片转「已停止」 |
| 表情回执 | 收到消息先挂「收到」表情；跑完换成 `DONE`，失败换成 `CRY`（可关，可换收到时的表情） |
| 引用展开 | 回复某条消息时，插件会读出被引用内容并以 `[Quoted message]` 前缀附在正文前，模型知道「这个」指的是什么 |
| 内容去重 | 群内 @ 按消息 ID 去重。其他消息在同一会话 5 秒内文字相同时只处理一次 |

### 群聊会话维度

`groupSessionScope` 控制群成员是否隔离，`separateThreadSessions` 控制主群与话题是否拆分，默认分别为 `chat` 和 `true`，保留旧部署行为：

| `groupSessionScope` | `separateThreadSessions` | 行为 | 会话键 |
| --- | --- | --- | --- |
| `chat` | `true` | 每个主群/话题一个共享会话 | `chatId[:threadId]` |
| `user` | `true` | 每人在每个主群/话题独立会话 | `chatId[:threadId]:u:openId` |
| `chat` | `false` | 整个群一个共享会话 | `chat:v2:chatId` |
| `user` | `false` | 每人在整个群共用自己的会话 | `chat:v2:chatId:u:openId` |

共享会话的 MCP 身份固定为会话主人；按人隔离时为发言人本人。跨插件身份另带 `speakerUserId` / `speakerOpenId`：开出本轮的那条飞书消息的发送人，与会话主人无关；定时任务轮、子agent 唤醒轮没有发言人。需要按人授权的操作（如控制面管理员工具）只看发言人。合并模式使用 `chat:v2:` 新键，不迁移或删除旧映射，也不会恢复旧主群会话。私聊不受这两个配置影响。

## 工作原理

```text
飞书客户端
   │  长连接（WSClient，事件 im.message.receive_v1）
   ▼
FeishuBridge ── 归一化/去重/白名单 ── 每会话串行队列
   │
   ├─ 斜杠命令 ──► 插件内部处理（直接回文本）
   │
   └─ 普通消息 ──► AgentPool（飞书会话键 → DSH Agent）
                        │  agent.followup(用户消息)
                        ▼
                   DSH Agent 跑一轮
                        │  agent/assistant-stream（text-delta）
                        ▼
                   ReplyCard ── CardKit 局部更新 ──► 飞书卡片
                        ▲
   DSH session/event ───┘（tool/call、tool/result → 卡片里的「执行过程」面板）
```

## 环境要求

- Node.js >= 22
- DSH（DeepSeek Harness）>= 0.2.1-rc.2，< 0.3.0
- 一个飞书**自建应用**（企业自建应用），并开启下面的权限与事件

## 一、飞书开发者后台配置

1. 在 [飞书开放平台](https://open.feishu.cn/app) 创建**企业自建应用**，拿到 `App ID` / `App Secret`。
2. **权限管理**里开通：

   | 权限 | 用途 |
   | --- | --- |
   | `im:message`（获取与发送单聊、群组消息） | 收消息、发消息 |
   | `im:message:send_as_bot`（以应用身份发消息） | 发卡片与文本回复 |
   | `cardkit:card:write` | 创建并更新回复卡片，缺少该权限时只能在结束后发送结果 |
   | `im:chat:readonly`（获取群组信息） | 读取群 / 话题会话信息 |
   | `im:message.p2p_msg:readonly` | 接收单聊消息 |
   | `contact:contact.base:readonly`（应用身份，建议开） | 把提问人姓名显示在消息首行；没开也能用，只是首行显示 open_id 尾号 |

   群里**不 @ 机器人也要响应**时，额外开「获取群组中所有消息」（`im:message.group_msg`），
   并把插件配置 `requireMentionInGroup` 设为 `false`。

3. **事件与回调 → 事件配置**：订阅方式选**使用长连接接收事件**，添加事件 `im.message.receive_v1`（接收消息 v2.0）。
4. **事件与回调 → 回调配置**：订阅方式同样选**使用长连接**，添加回调 `card.action.trigger`（卡片回传交互）。
   不开这一步，飞书里的选择题卡片点了没反应，只能靠直接回文字。
5. **应用功能 → 机器人**：启用机器人。
6. 版本管理与发布 → 创建版本并发布（企业内自建应用一般需要管理员审核）。

> 长连接是**集群模式、不广播**：同一个 `appId` 开了多条连接，事件会随机落到其中一条。
> 所以一个飞书应用只能配一个 DSH 实例；要接多个工作区，请为每个工作区建一个独立应用。

## 二、安装插件

```bash
# 从本地目录安装（开发 / 自用）
dsh plugin --profile web add /absolute/path/to/dsh-plugin-feishu

# 发布到 npm 之后
dsh plugin --profile web add dsh-plugin-feishu
```

插件包自带 `cordis.patch.yml`（`dsh.bundle.patch`），安装后会在基础 bundle 之上插入一个 id 为 `feishu` 的插件行，
默认是**休眠状态**（没有凭证只打一条 warn，不影响 `dsh --dump-config` 和别的插件）。

## 插件市场（可选）

本仓自带一份格式 1 的插件索引，可直接添加为 dsh 的索引源（插件页 → 实验性插件 → 打开「自定义插件索引」→ 发现 → 添加索引源）：

~~~text
https://raw.githubusercontent.com/suveng/dsh-plugin-feishu/main/market/index.json
~~~

> DSH 不内置任何索引源，也不做集中收录：索引由发布者自己托管，谁信任谁添加。
> 索引里的 Git 版本按提交号钉死（git+https://…git#<commit>），装到的就是那一版。

## 三、配置

三种方式，任选其一（优先级：界面 / 配置文件 > 环境变量）。

> 执行过程、表情回执、引用展开这四项在侧边栏 **飞书 → 「消息交互」** 分组里（默认就展开，不在「高级设置」里）：
> 执行过程是下拉（完整清单 / 只显示当前一步 / 不显示），表情回执是下拉（含「自定义…」可填任意飞书 emoji key），
> 引用展开是开关 + 字数上限。改完保存，下一轮消息生效，不用手改 yaml。

> 界面配色全部取 dsh 主题 token（`--dsw-alias-*`），浅色/深色主题自动跟随。
> 主按钮用的是 `--dsw-alias-button-primary-fill` + `--dsw-alias-label-primary-foreground` 这一对 ——
> 不能拿 `--dsw-alias-brand-primary` 当按钮底色：它在深色主题里是近白色，配白字会看不见。

**A0. 扫码添加机器人（最省事，推荐）**

侧边栏 **飞书** → 「扫码创建应用」→ 用飞书 / Lark 扫码确认 → 应用自动创建好、作为**一台机器人**加进列表，插件立刻用它连上。

**一个工作区可以绑多台飞书机器人**（多个应用，每台一条长连接、互不影响）：

- 再扫一次二维码，或在「已绑定的机器人」里点**手动添加**填 App ID / App Secret，就多一台；
- 每台可以改展示名、随时移除（移除即断开那条连接），它们共用工作目录与卡片设置；
- 多台时每台各自落一份会话映射（`state-<appId>.json`），不会串会话；
- 配置形状是 `bots: { "cli_xxx": { name, appSecret } }` —— 键就是 App ID，删除/改名都落在稳定的键路径上。

- 底层是飞书 Node SDK 的 `registerApp`（OAuth 2.0 Device Authorization Grant / RFC 8628）：
  宿主调 SDK 拿到验证链接、渲染成二维码，浏览器轮询 `/api/feishu.register` 取状态。
- 创建时会在平台默认模板上**增量预填**收消息、发消息、更新卡片所需的最小权限，
  以及 `im.message.receive_v1` 事件；用户确认页里仍可自己增删。
- 不需要开发者后台点一圈，也不需要公网回调地址（长连接模式）。
- 二维码与凭证都只在本机同源、已登录的浏览器里流转；凭证同样经 `configForms` 写入 profile。

**A. 旧版单机器人写法（仍在用，兼容）**

两个入口，同一张表单：

- **侧边栏（推荐）**：左侧图标栏的**飞书**图标 → 主区域打开「飞书 / Lark」→ 填 `appId` / `appSecret` 等字段 → 保存。
  和记忆系统（dsh-mnemon）一样走 `sidebar.panellist` + `main` 槽位，不用每次钻到插件详情页。
- **插件页**：侧栏 **插件** → 选中 **dsh-plugin-feishu** → 「飞书 / Lark 连接」卡片。

- dsh 0.2 起，插件页的配置区不会自动渲染，必须由插件自己的**浏览器半侧**注册到 keyed slot
  `plugins.bundle.config`（键 = 包名）。本插件从 0.1.2 起自带 `lib/client.js` 提供这张卡片；
  只有宿主半侧、没有客户端半侧的插件，即使字段是 volatile 也不会出现配置界面。
- 所有字段都声明为 volatile，Host 才会为这个条目开配置命名空间（`feishu`），表单写入才允许；
  保存后插件**自动断开重连**，不用重启 dsh。
- 卡片里的「恢复继承值」会清掉当前条目的用户覆盖层，重新继承 profile / 包内默认值。
- `appSecret` 带 role('secret')：保存后不会被回显，只能覆盖。
- **连接状态是真的，不是「配置存在就点亮」**：宿主把每台机器人的长连接状态经
  `GET /api/feishu.status` 报给界面（`missing / connecting / online / reconnecting / error / stopped`）。
  侧栏图标右下角：绿=已连接、黄=连接中/重连中、红=连接失败；机器人列表里每行也有状态点，
  鼠标悬停能看到失败原因（比如 App Secret 不对）。
- 表单里没有的项（比如想用环境变量）保持默认即可。

**B. 环境变量（密钥不落地）**

```bash
export DSH_FEISHU_APP_ID=cli_xxxxxxxxxxxx
export DSH_FEISHU_APP_SECRET=xxxxxxxxxxxxxxxxxxxx
```

**C. 写进配置文件**（profile 的 cordis 配置文件里 `feishu` 这一行的 `config`，改完要重启 dsh）：

```yaml
- id: feishu
  name: dsh-plugin-feishu
  config:
    appId: cli_xxxxxxxxxxxx
    appSecret: xxxxxxxxxxxxxxxxxxxx
    workdir: /home/me/work/my-repo
    allowedOpenIds:
      - ou_xxxxxxxxxxxxxxxx
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `appId` / `appSecret` | 空 | 飞书自建应用凭证；为空时读环境变量，仍为空则插件休眠 |
| `domain` | `https://open.feishu.cn` | 国际版 Lark 用 `https://open.larksuite.com` |
| `workdir` | 自动（最近一次 dsh 会话的工作区） | 飞书会话建在哪个工作区：留空 = 跟随你最近干活的目录；显式填写则固定用它。**不回落进程 cwd** —— 那样飞书会话会归到桌面壳的安装目录 |
| `agentPreset` | dsh 默认预设（本机为 `ptc`） | 飞书会话用哪个 agent 预设。预设决定挂哪些工具（standard / ptc / minimal / cordis）——不挂预设就只有基础工具，没有 read/write/bash/web |
| `permissionPreset` | 空（跟随 dsh 默认 = `workspace-write` + 逐次审批） | 飞书会话的权限预设：填 `danger-full-access` 关闭沙箱与审批，其它内置预设 `workspace-write` / `read-only` 同理。只改本插件建的会话，不动全局默认；建会话和恢复会话时各切一次，所以**改了配置下一轮对话就生效** |
| `allowedOpenIds` | `[]` | 允许使用的 open_id 列表；空表示不限制 |
| `requireMentionInGroup` | `true` | 群聊是否必须 @ 机器人才响应 |
| `streamIntervalMs` | `700` | 卡片流式刷新间隔（毫秒），飞书侧限频，不建议低于 200 |
| `maxReplyChars` | `8000` | 单张卡片正文上限，超出截断并在文末提示 |
| `groupHistoryCount` | `0` | 群内 @ 时自动附加的新增消息上限，范围 0 至 10。0 表示不预加载 |
| `allowGroupHistoryTool` | `false` | 允许模型使用 `feishu_read_group_history` 读取更早的群消息。可独立于默认条数开启 |
| `includeBotMessages` | `true` | 默认加载和按需读取都排除本机器人，计入其他机器人发送的文字、富文本和卡片正文。关闭后只计入用户发言 |
| `groupReplyMode` | `quote` | `quote` 引用原消息，结束后才 @ 提问人。`thread` 以话题回复原消息。私聊与定时推送不引用群消息 |
| `finalOnly` | `true` | 隐藏执行细节。运行中只更新统计和耗时，答案在结束时填入原卡。保留停止按钮、提问、确认和错误提示。关闭后使用下方的过程和正文选项 |
| `conversationUrl` | 空 | 控制面下发的当前 Agent 会话页地址，例如 `https://agents.example/conversations/<agent-id>`。留空时隐藏会话链接 |
| `progressMode` | `steps` | 执行过程清单的显示方式：`steps` 完整清单、`action` 只显示当前正在跑的一步、`off` 关闭（卡片上不再出现折叠面板） |
| `replyBodyMode` | `final` | 卡片正文写什么：`final` 只写本轮最后一步的文本（中间旁白进过程面板）；`live` 把全过程的文本按顺序拼进正文（旧行为） |
| `showReasoning` | `false` | 是否把模型的思考（`reasoning-delta`）也记进「执行过程」面板，每条前加 🧠。默认关：思考量大，开着面板会很长 |
| `reactEmoji` | `Get` | 收到消息时挂的表情（飞书 emoji key）；留空 = 关闭表情回执。结束 / 失败固定用 `DONE` / `CRY` |
| `includeQuotedMessage` | `true` | 回复某条消息时是否展开被引用内容 |
| `quotedMessageMaxChars` | `8000` | 引用内容最多展开多少字符（100 ~ 50000），超出截断并注明 |
| `statePath` | `~/.dsh/feishu/state.json` | 会话映射落盘位置 |
| `resolveSenderName` | `true` | 是否调通讯录接口把提问人姓名放进消息首行（需要 `contact:contact.base:readonly` 权限；没权限时自动退化成 open_id 尾号）。每个提问人的查询结果（含失败）缓存 10 分钟；关掉可省这次请求 |
| `askTimeoutMs` | `600000` | 选择题在飞书里等多久（毫秒，10 秒 ~ 24 小时）；超时按「没回答」结束这次提问 |
| `approvalCode` | 空（未配置） | 飞书审批定义号（`approval_code`）：模型调用提交工具时用它建单。留空 = 未配置，工具明确返回失败，不发空请求 |
| `approvalWidgetId` | 空（自动） | 审批表单里接收正文的控件 id；留空 = 自动挑（多行文本优先，其次单行文本）。审批定义有多个控件、自动挑错时才填 |
| `debug` | `false` | 输出调试日志（含去重、忽略原因）；同时决定 debug 级是否落盘 |
| `logDir` | `~/.dsh/logs` | 日志文件目录。按天分文件（`feishu-2026-11-05.log`），单文件超限滚动保留 3 份；info/warn/error 无条件落盘 |
| `logMaxBytes` | `0` | 单个日志文件上限（字节），超出滚动；`0` = 用默认 10MB |
| `cardNs` | 空 | 卡片回调命名空间：非空时写进停止按钮与选择题按钮的 `value.ns`，供统一接收 HTTP 卡片回调的服务按 ns 转发；留空 = 不写，卡片与旧版一致 |
| `callbackListen` | 空（关闭） | 明文卡片回调入口的监听地址，形如 `0.0.0.0:3090`；非空时监听 `POST /feishu/card-callback` |

**卡片回调走 HTTP 时**：飞书每个应用的卡片回调只能选一种接收方式。若回调地址配给了另一个服务
（例如持有 encrypt_key 做人工确认的 MCP 服务），停止按钮和选择题就不会再从长连接收到点击。
这时设 `cardNs`，并让那个服务把 `value.ns` 等于它的回调解密后明文 POST 到 `callbackListen`。
入口收到明文后按 `header.app_id` 找到对应机器人，交给与长连接相同的处理函数，返回的 toast / 卡片原样回写。
入口**只分发 `card.action.trigger`**，其他事件类型（包括消息事件）一律忽略，避免冒充用户给 agent 发消息。
入口**不做签名校验**（插件不持有 encrypt_key），只应暴露给可信的内部转发方；消息事件仍走长连接。

飞书里新建的会话用的是 **profile 的默认模型**（`agent-default-model` 条目的 `provider`/`model`，
DSH 里选过一次模型就会记在这里）。dsh 0.2 起新 agent 必须带模型选择，插件在 `create` / `resume`
时都会把它作为 `agentOptions` 传进去；没有默认模型时会话仍然建得起来，但第一次发言会报
`has no provider/model` —— 那种情况先在 dsh 界面里选一次模型即可。

飞书会话默认挂在 **dsh 的默认 agent 预设**上（与网页端新建会话一致）。插件建会话时会自己
`presets.resolve()` 并在 setup 回调里 `presets.mount()`，否则会话只有基础工具、连读文件都做不到；
恢复老会话时沿用日志里记录的预设，不会悄悄换一套工具。

飞书会话在 dsh 侧栏的位置：按工作目录归组。dsh 网页端新建会话时会显式把会话挂到工作区
（`workspace.attachSession`），插件建的会话也要补这一步，否则会一直挂在「未分组」。
插件按 cwd 找**同路径**的已有工作区补挂；没有同路径工作区就维持未分组（不会给任意目录新建工作区）。

## 四、启动与验证

```bash
dsh --profile web          # 启动后日志里应看到：feishu: 飞书长连接已启动
```

验证顺序：

1. 日志出现 `飞书机器人信息已获取` + `飞书长连接已启动`。
2. 飞书里私聊机器人发一句「你好」，应先看到进度统计，结束后原卡显示回答及用量。
3. 发 `/status`，应回一条文本消息，含会话 ID、工作目录、模型。
4. 发 `/new` 后再问「刚才我说了什么」，应该不知道上一轮内容（会话已重建）。
5. 重启 DSH 后直接发消息，应当接着原会话（日志 `已恢复 dsh 会话`，网页端正开着这条会话时是 `会话已在宿主中运行，直接复用`）。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/help` | 命令说明 |
| `/new` | 结束当前会话，下一条消息在新上下文里执行 |
| `/stop` | 中断当前这一轮（等价于 `agent.cancel`） |
| `/status` | 会话 ID、工作目录、运行状态、模型 |
| `/cwd <目录>` | 记录本会话的工作目录，对下一次 `/new` 生效 |
| `/whoami` | 回显你的 `open_id` / `chat_id`（配白名单用） |

插件启动时会把这 6 条同步到**飞书输入框的「/」指令面板**（`application/v7/app_slash_commands`，
幂等：缺的建、描述变了才改、其余跳过）。这一步需要应用有 `application:app_slash_command:write` 权限
（扫码建的应用已自动预填）；没有权限或版本没发布时只记一条警告，命令仍可手打，不影响收发消息。

## 行为说明

群消息会尝试读取当前群名。应用有 `im:chat:read`、`im:chat:readonly` 或 `im:chat` 时，飞书返回的群名会单独标在来源下方。查不到、无权或超时就省略。

在话题中 @ 时，插件合并当前话题回复和主群消息，按消息 ID 去重。同一会话首次 @ 会取提问前最近的消息，后续只附加两次 @ 之间尚未传递的消息，最多 10 条。没有新消息时不补旧消息。相同文字但消息 ID 不同的 @ 会分别处理。会话映射只额外记录上次 @ 时间、消息 ID 和最近 256 个已投递的 ID，重启后沿用，换会话重置。预加载和按需查询都排除本机器人的发言。

群历史需要 `im:message.group_msg` 和消息读取权限（如 `im:message:readonly`）。仅接收包含机器人在内的群消息事件的权限无法替代它。其他成员的发言会作为上下文进入会话，不能用作本轮授权。每批最多查询 5 页、等待 3 秒，每条最多 2,000 字符，每批最多 20,000 字符。预加载失败时仍投递原问题。

例如，设置 `groupHistoryCount: 5` 和 `allowGroupHistoryTool: true` 后，群内 @ 时先加载最近 5 条。若讨论的开头仍不清楚，模型可直接调用 Runtime 内置的 `feishu_read_group_history` 继续往前查，包括上次 @ 之前的消息，无需配置 MCP。默认加载 0 条时，第一次调用从提问前开始。主动查询会展开同一群内发现的其他话题，能跨越上次 @ 和 `/new`，不受之前轮次的自动去重限制。工具接受可选的 `count`（默认 20，范围 1 至 50）和 `before`（带时区的 ISO 8601 时间，重新查询该时刻之前的记录，最晚到本次提问）。每轮最多调用 3 次。每批结果按时间正序排列，`hasMore` 表示本轮能否继续读取。插件在内存中维护分页位置，模型不能选择群或指定分页令牌。私聊、未 @、网页续聊和定时任务均不提供该工具。

默认开启「隐藏执行过程」。收到消息后会发一张回复卡，随模型步骤和工具事件更新。状态行示例为 `💭 2 · 🔧 8 · ✅ 7 · ❌ 1 · 8m 3s`，依次表示思考轮数、工具调用总数、成功数、失败数和耗时。没有新事件时，每 15 秒刷新耗时。思考轮数按模型步骤计算，同一步重试只算一轮。每个工具调用（含 PTC 子调用）按调用 ID 计一次，收到结果后再计入成功或失败。卡片不显示思考内容、中间旁白和工具详情。点击分隔线上方的「停止」或发送 `/stop` 可中断。需要用户选择时，另发选择题卡，答完继续更新原回复卡。

控制面配置会话页后，私聊和按成员隔离的群聊会在卡片底部显示「Web 端查看」和「仅提问人可查看」。运行时链接和统计同在分隔线下方，完成后链接保留在用量旁。即使隐藏执行过程，提问人也可以随时点链接，通过 SSO 登录后在控制面查看本次会话的进展。卡片空白区域和用量信息不会触发跳转。共享群聊、定时推送或无法核对提问人身份时不显示链接。转发链接不会授予访问权限。

完成后，分隔线下依次显示统计、Token 用量、上下文占用和模型名。Token 数量和窗口大小用 `k` 表示千、`M` 表示百万，最多保留一位小数。输入包含缓存读写。上下文优先采用 DSH 对话页的预计占用，没有投影时使用最近一次请求的输入量。占比按原始数值计算。缺失的数据以「—」表示，部分请求缺少用量时标注「部分」。

- **只推自己发起的轮次**：插件只对经飞书投递的轮次建卡片；你在 DSH Web GUI 里手动对话时不会突然多出一张飞书卡片。
- **子agent 唤醒轮也回传**：主 agent 起了长活子agent 后先结束本轮，子agent 跑完时 DSH 用 `followup` 把主 agent
  叫醒，这一段回复会以新卡发到飞书（标题 `子agent 回来了 · <子agent 会话 id 前 6 位>`），执行过程面板、停止按钮、
  终态都与入站卡一致。判据是 `agent/inbox/claimed` 的 `message.source.kind` 白名单（`subagent-settled` /
  `agent-message`），并按该轮的 `turn` 号放行——同一会话里网页端发起的轮次不会被带出来。子agent 回来的那一刻
  若入站轮还在跑，就并进那张仍开着的卡，不会同时挂两张。注意判据只看「谁叫醒了主 agent」，所以网页端起的长活
  子agent 结束时同样会收到一张飞书卡。
- **会话延续**：宿主重启后，网页端可能已经把同一条会话恢复成活的。这时飞书直接复用那条会话（两边共享同一个
  agent），不会再 resume 一次吃 `already registered` 而新建；日志是 `会话已在宿主中运行，直接复用`。网页端关掉
  这条会话后，下一条飞书消息会自动按映射重新恢复。`/new` 对借用的会话只解除绑定，不中断网页端正在跑的那一轮。
- **一卡一轮**：隐藏模式下，建卡失败会在结束时尝试发送静态结果卡。卡片无法送达时改发文本。
- **显示执行过程时的正文**（`finalOnly=false`）：DSH 的一个 turn 里有多个 step（模型思考 → 调工具 → 再说话），每个 step 都会吐文本。
  插件按 `assistant-stream` 的 `turn` / `step` / `attemptId` 分段：**只有最后一个 step 的文本进正文**，
  前面 step 的文本以 `💬 旁白` 记进「执行过程」面板；同一步重试（`attemptId` 变了）会把上一版的文本清掉重来，
  `abandoned` 的 attempt 直接丢弃，不会把废稿留在卡片上。想恢复「全过程拼在一起」就用 `replyBodyMode=live`。
- **执行过程**（`finalOnly=false`）：插件订阅 DSH 的 `session/event`，把工具调用记进卡片顶部的折叠面板
  （工具名、参数摘要、耗时、成功/失败）。除了 `tool/call` / `tool/result`，也接 `tool/ptc-dispatch-start` /
  `tool/ptc-dispatch` —— ptc 预设下模型写的 `run_code` 里再调 `read` / `bash`，这些子调用同样会逐条出现，
  不会只剩一行 `run_code`。旁白与（可选的）思考也在同一面板里，标题带「第 N 步」；
  `progressMode=action` 只看当前一步，`off` 关闭。用户中断时，仍在跑的步骤会标成 ⛔，不会留一行停在「进行中」。
- **超长收尾**：正文超过 `maxReplyChars` 会截断，并在卡片顶部补一句「本轮输出达到长度上限，已被截断」。
- **显示执行过程时的提问顺序**（`finalOnly=false`）：模型提问前，当前回复卡先定格成橙色「等你选择」并关流；选择题以新消息发一张「请选择」卡。
  回答（或超时 / 取消）后，选择题卡原地刷新成绿色「已选择」/ 灰色「选择超时」「已结束」，回复卡也翻成灰色「已选择」，
  再新开一张「回复（接上条）」承接后续输出。选择题卡片本身是新消息，只在原位刷新，不会另发一条把顺序打乱。
- **表情回执**：消息一落地先挂「收到」表情（比卡片更早给出反馈）；本轮结束撤掉并换成 `DONE`，
  失败换 `CRY`；命令、未授权、重复消息这类「没真正干活」的情况只撤不补，免得让人以为任务跑了。
- **引用展开**：回复某条消息时按 `parent_id` 读出被引用内容，按 `[Quoted message]` + `[User]` 两段拼进提示；
  查不到（消息被撤回 / 无权限）就按原消息投递，不会因为引用失败丢消息。
- **重投与内容去重**：按 `message_id` 挡住重复事件（保留最近 1000 条），群内 @ 保留每条不同 ID 的提问。对其他消息另有 5 秒内容去重挡住
  「换个 message_id 再投一次」与连发重复句。
- **卡片收尾**：插件停止 / 宿主重启时，把在册的「回复中」卡片统一翻成「已停止」并注明「服务重启中，本轮回复已中断」，
  单卡最多等 2.5 秒 —— 否则卡片会永久停在「回复中」，用户以为还在跑。
- **去重**：飞书会重投事件，插件按 `message_id` 去重（保留最近 1000 条）。
- **文本与富文本都收**：飞书会把带格式的内容发成 `post` 富文本（例如输入框里敲出来的有序列表），插件先把标题
  与各段文字抽成纯文本再投递；富文本里夹的图片不下载。富文本里只有图片 / 附件，以及图片 / 文件 / 语音等其它类型，
  会给一次提示（同一会话 60 秒内不重复提示）。
- **飞书审批**：模型通过 `feishu_learn_approval_submit` 调飞书审批应用建单（正文写进审批表单的文本控件），
  立即拿到实例号，不在这里等审批；之后用 `feishu_learn_approval_status` 查一次。只有 `APPROVED` 才能继续执行
  被授权的操作；`PENDING` / 查询失败都按未通过处理，必须用同一实例号续查，不能重复建单。
  插件不接管 DSH 自己的工具执行审批，那部分仍由网页端处理。
  同时把「当前 agent 是不是飞书会话」注册成进程级判据 `dsh.feishu.isFeishuAgent`（值为 `registry.owns`），
  供 knowledge-flow 的 `/learn 应用` 按会话识别审批通道；本地会话仍走降级分支。
- **身份**：每条消息的第一行是来源标记（`【飞书 · 群聊 · 张三(90abcdef)】`），与正文在同一个文本块里 ——
  模型读到正文时就看到了「谁、从哪来」，不需要额外调用；要精确字段（完整 open_id / chat_id）用 `feishu_identity`。
- **飞书工具按会话可见**：`feishu_identity` / `feishu_send` / `feishu_learn_approval_submit` /
  `feishu_learn_approval_status` 只在**当前轮由飞书投递**的会话里出现在工具表里，
  Web GUI 的会话看不到、也调不了（强行调用返回 `not-feishu-session`）。
- **选择题**：模型调 `ask_user_question` 时，插件抢先接管（在 DSH 的提问瀑布里用 `prepend`），把题目发成卡片，
  等按钮点击 / 卡片输入框 / 文字回复 / 超时；卡片输入框可自由作答（最多 200 字），适合选项都不合适的情况。
  每题答完卡片原地刷新，全部答完标题变绿「已选择」，超时变灰「选择超时」；同一会话同时只允许一个待答问题，
  等答期间用户发的文字会被当成答案，不会再开新一轮。Web GUI 的会话不受影响，仍走原生问答。

## 定时任务结果推送

定时任务（dsh-schedule）到点时，这一轮的回复以新卡发回建任务时绑定的飞书 chat，标题是 `定时任务：<任务标题>`，
查不到标题时是 `定时任务`。执行过程面板、停止按钮和终态都与入站卡一致。

- **怎么发现**：dsh-schedule 投递前先经 `schedule/resolve-agent` 瀑布取目标会话的 agent。宿主里活着就复用，
  不活就由 sessionController resume。插件用 `prepend` 排在最外层旁听，调 `next()` 拿到同一个 agent，
  不自己 resume，也不会多出第二份。随后 dsh `followup` 一条 `source.kind === 'schedule'` 的消息，
  插件按 `agent/inbox/claimed` 的 `turn` 号认领这一轮，同一会话里别的轮次不会被带出来。
- **往哪发**：按 dsh 会话 id 反查 chat（`store.findChatBySession`）。当前绑定优先；chat 用 `/new` 换了会话之后，
  旧会话记在退役表里仍能反查到。文件版写在同一个 JSON 的 `retired` 字段；PG 版写在同一张 `feishu_sessions`
  表里，会话键是 `retired|<session_id>|<原会话键>`，启动时不当映射载入。退役记录每个机器人最多 500 条。
- **不改绑定**：目标会话正好是 chat 当前绑定且在 live 池里，就走池里的监听；否则用独立卡片键 `schedule:<会话 id>`
  挂监听，这一轮收尾后摘掉。chat 的当前会话与 live 池都不变，用户在群里接着发消息仍进当前会话。
- **标题**：dsh 的提醒正文只带 `schedule_id_json`（批量提醒是 `reminders_json[].schedule_id`），插件按 id 调
  `schedule.view` 取标题。正文里若带 `schedule_title_json` 则直接用它。
- **不推的情况**：反查不到 chat 的会话（网页端建的、映射已被淘汰的）不推；`[SCHEDULE CHANGE]` 开头的变更通知不推，
  它只是 inject 进会话的说明，不是任务投递。
- **不带发言人身份**：定时任务轮不是哪位飞书用户发起的，所以不论会话在不在 live 池，跨插件身份
  （`identityOf` / dsh-feishu-identity）都为空。这一轮的 MCP 调用不带用户 `_meta`，只限管理员的工具会拒绝。
  不在 live 池的会话还有两点：飞书工具不可见，模型提问走网页端。
- **反查不阻塞投递**：瀑布监听拿到 agent 立刻交回，反查放在后台跑，最多等 2 秒。反查期间收到的事件先排队，
  查到 chat 后按顺序补放；超时、出错或查不到时就不推。
- **回滚到旧版 fork 之前**：旧版会把退役行当成普通映射载入，所以先删掉这些行：

  ```sql
  DELETE FROM feishu_sessions WHERE left(conv_key, 8) = 'retired|';
  ```

## 开发

```bash
npm install          # 只有桥接层需要 @larksuiteoapi/node-sdk；单测不需要外部依赖
npm test             # node --test，纯函数单测（归一化 / 卡片 / 队列 / 会话映射 / 命令 / 流式卡片 / 执行过程 / 表情回执）
```

目录：

```text
lib/index.js          插件入口：name / inject / Config / apply
lib/config.js         配置归一化与校验（无凭证时休眠）
lib/bridge.js         飞书事件入口、串行队列、卡片生命周期、命令宿主
lib/agents.js         飞书会话键 → DSH Agent（恢复 / 新建 / 事件监听 / 回收）
lib/inbound.js        飞书事件归一化（纯函数）
lib/card.js           卡片 JSON 构造与截断（纯函数）
lib/reply-card.js     一轮回复对应的一张流式卡片（正文 + 执行过程 + 定格/收尾）
lib/progress.js       执行过程清单：工具调用摘要、耗时、折叠、字节裁剪（纯函数）
lib/reaction.js       消息表情回执：收到 / 完成 / 失败
lib/feishu-api.js     飞书 HTTP 接口（token 缓存、重试、错误包装）
lib/session-store.js  会话映射落盘（原子写）
lib/commands.js       斜杠命令
lib/identity.js       来源前缀（纯函数：单聊/群聊、姓名、open_id 尾号）
lib/questions.js      选择题：发卡片、收按钮/文字/超时、组装 answer
lib/question-card.js  选择题卡片 JSON 与回调解析（纯函数）
lib/approval.js       飞书审批应用：建单 / 查单、状态映射、表单控件解析
lib/tools.js          飞书工具（身份 / 发消息 / 审批提交与查询）定义与注册
lib/queue.js          每会话串行队列
lib/log.js            统一日志（宿主 + 按天落盘 / 滚动）
lib/card-registry.js  在册卡片（崩溃后启动清扫残留的「回复中」卡片）
```

## 限制

- 每个飞书应用只能接一个 DSH 实例（长连接不广播）。
- 不支持多模态输入（图片 / 文件 / 语音；富文本里夹的图片同样只按纯文字处理）—— 需要的话建议先落到工作目录再让模型读文件。
- 卡片正文上限受飞书接口限制，超长内容会截断（可调 `maxReplyChars`）；`replyBodyMode=final` 下只截最终回复。
- 正文模式按 step 切分，**假定最后一个 step 才是答案**：模型如果习惯在中间步骤写完答案、最后一步只补一句「完成」，卡片正文就只有那句。此时把 `replyBodyMode` 设成 `live`。
- 同一会话内严格串行：连发多条消息时，后一条要等前一轮跑完。
- 与网页端共用一条会话时（重启后复用），两个人同时说话会像「两个人在同一个聊天框里发言」，回复都落进这条会话。
- 选择题卡片的按钮点击依赖应用开通 `card.action.trigger` 回调（长连接模式）；没开通时卡片照样发得出，但点按钮没反应，只能直接回文字。
- 飞书审批的通过 / 拒绝由审批人在飞书审批应用里完成；插件只负责建单与查一次状态，不轮询、不代为审批，也不会把结果主动推回会话。

## License

MIT
