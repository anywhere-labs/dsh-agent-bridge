# Agents Anywhere Agent Bridge for DSH

[English](README.md)

同时通过 [Agent Client Protocol](https://agentclientprotocol.com)（ACP）与原生 [Anywhere Agent Protocol](https://github.com/anywhere-labs/anywhere-agent-protocol)（AAP v0.1），让应用、脚本和自动化工具使用 DeepSeek Harness（DSH）的会话、模型与工具。

这是一个 DSH 插件，以 npm 包 `@agents-anywhere/dsh-agent-bridge` 发布。它运行在 DSH 进程里，和 DSH Desktop 使用同一套会话：在外部客户端开始的对话会出现在 DSH Desktop 的侧边栏，DSH 里已有的对话也可以从客户端继续。它复用 DSH 的运行环境和配置，不需要单独的 profile，也不需要登录 Agents Anywhere。DSH Desktop 没有运行时，启动脚本可以自动启动它。

提供两种接入方式：

- **本机 MeshCall Router（默认开启，供 Agents Anywhere Connector 与程序直连）**：插件随启动在 `127.0.0.1` 拉起一个内嵌 `meshcall-router`（默认随机端口 `routerPort: 0`，可通过 `routerPort` 或环境变量 `DSH_AGENT_BRIDGE_PORT` 指定），配合无 `anonymous` 权限的 `0600` 双 API Key 鉴权文件，在实例 UUID `instance_id` 下同时挂载 `aap.v1.Agents`、`aap.v1.Sessions` 与 `aa.dsh.bridge.v1.Acp`，并在 `~/.agents-anywhere/dsh-agent-bridge/endpoints/<instance_id>.json` 写入 `0600` 发现记录。AA Connector 等任意 MeshCall 客户端可直接通过 `Mesh.connect(new Router(record.router_url), { token: record.token })` 接入，也可使用 `@agents-anywhere/dsh-agent-bridge/client`，见[从其他程序连接](#从其他程序连接)。
- **ACP / AAP v0.1 stdio（默认自动识别）**：支持 ACP 或 AAP 的应用和脚本直接运行同一启动脚本（`dsh-agent-bridge`），默认以 `--protocol auto` 按首帧自动识别 ACP JSON-RPC 或多路复用 AAP v0.1 NDJSON，也支持显式指定 `--protocol acp` 或 `--protocol aap`。

## AA 工作台预览

启用本插件并等待 Connector 就绪。展开侧边栏，点击字标旁的双箭头按钮，即可在 DSH 和 Agents Anywhere 之间切换。两边保留各自的草稿。窄窗口下，打开 AA 导航抽屉，点击双箭头返回 DSH。

桌面宽度下，侧栏沿用 DSH 的布局、背景材质和宽度。新会话按钮和导航项在 AA 中打开对应的 AA 页面。设备、项目、会话列表、账号区和右侧内容均使用 AA 原有组件。AA 内的新建、发送和设备操作会真实生效。

安装包内含 AA Alpha 的 Cordis 工作台，复用插件当前管理或已接入的 Connector 和账号。已有登录状态由 Connector 提供。未登录时可以在 AA 内打开登录弹窗。外部 Connector 仍由原应用管理，账号切换、上下线等操作可能需要在原应用完成。自托管时，MeshCall Router 的公开地址须与控制服务使用相同主机名，HTTPS 部署须使用 WSS。

需要提供 `sidebar.brand.name`、`sidebar.session.action`、`sidebar.panellist`、`shell.overlay`、`webServer` 和 `connection` 的 DSH 环境。预览版在 DSH Desktop Beta 中验证。无需修改 DSH、单独安装 AA Alpha 或启用另一个插件。独立桌面端的系统钥匙串、应用升级、CLI 安装等功能不在预览范围内。AA 按浏览器的信任级别运行，临时密钥仅在内存中保存，重启后加密设备可能需要重新配对。

## 可以做什么

以下能力通过 ACP 提供。工具卡片、表单、计划和菜单等具体展示与交互取决于客户端的实现。

- 新建 DSH 会话，或打开 DSH 里已有的会话并显示历史；同一个会话可以同时在 DSH Desktop、Agents Anywhere 和多个客户端里使用，任何一边发的消息其他各边都会实时看到。
- 接收流式回复、思考过程和工具调用更新，包括文件差异、命令输出与退出码、读取的文件位置；客户端可以据此展示工具卡片。
- 选择模型、推理强度和权限；新会话在发送第一条消息前可以选择 Agent 模式；会话开始后可以开关计划模式。DSH 提供智能体团队时，模型菜单里的「启用智能体团队协作」也可以随时开关。
- DSH 请求批准操作时，客户端里出现「允许一次 / 拒绝」；Agent 用 `ask_user_question` 提问时，客户端里出现表单，不支持表单的客户端里出现选项列表。在 DSH Desktop 里也可以回答，先回答的生效。客户端打开会话时 DSH 已经在等的审批或提问，也会出现在客户端里。
- 接收 Agent 的待办清单和进度更新，用于展示计划或供脚本处理。
- 输入 `/` 使用 DSH 注册的命令和可直接调用的技能。
- 发送文字、图片（PNG、JPEG、WebP、GIF）、文件链接、客户端附带的选中内容和其他文件（和在 DSH Desktop 里添加的文件一样上传到 DSH）；随时取消正在执行的任务。
- 回复还没结束也可以继续发：和在 DSH Desktop 里回复期间按回车一样，后发的消息在 DSH 队列里等待，前一条结束后各自单独执行一轮。
- 支持插话扩展（`_session/steering`，Codex、Claude 的 ACP Agent 也用它）的客户端，可以在一轮进行中插话：和 DSH Desktop 的插话一样，内容在这一轮的下一步交给模型。没有在执行的一轮时，客户端会改为普通发送。
- 每一轮开始和结束时都会通知客户端，包括 DSH Desktop、其他客户端或子 Agent 的结果开启的轮次，客户端据此知道它们何时结束。
- Agent 把工作交给子 Agent 时，客户端里的这次请求会一直等到子 Agent 都完成、Agent 也回复了它们的结果才结束，和官方的 DSH ACP Agent 一样。
- 在客户端的历史里删除会话：DSH 会把它归档，之后可以在 DSH 里恢复。支持复制会话（fork）的客户端可以在会话的副本上继续，副本在 DSH 里是一个独立的会话。
- 客户端里配置的 MCP 服务器（stdio 和 HTTP）会挂到会话上，工具只属于这个会话，和官方的 DSH ACP Agent 一样；DSH 自己配置的 MCP 服务器在客户端的会话里同样能用。

## 安装

DSH 需要 `>=0.2.2-rc.1`（`engines.dsh`：`>=0.2.2-rc.1`，不设上限），自动化检查覆盖 0.2.3-alpha.4。

- **DeepSeek Harness Desktop（从 npm）**：在左侧边栏打开「插件」→「添加插件」，填入包名 `@agents-anywhere/dsh-agent-bridge` 并安装，启用后重启。
- **命令行安装的 DSH（从 npm）**：以 `desktop` profile 为例：

  ```bash
  dsh plugin --profile desktop add @agents-anywhere/dsh-agent-bridge
  ```

- **直接从 GitHub 安装**：在「插件」→「添加插件」中输入仓库地址，或使用 CLI：

  ```bash
  dsh plugin --profile desktop add https://github.com/anywhere-labs/dsh-agent-bridge
  ```

  从 Git 安装会在本机执行 `prepare` 构建脚本。pnpm ≥10 默认会先拦截 Git 依赖的构建脚本：在 DSH 界面点击 **允许这些脚本并重试**（或按 CLI 提示将其加入 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 后重试）即可完成编译安装。

- **本地目录调试**：先执行 `pnpm install && pnpm run build`，再在 DSH 中添加本地仓库绝对路径（或执行 `dsh plugin --profile desktop add "link:$PWD"`）。

DSH 加载插件后，会在本机写入一个启动脚本：

| 系统 | 启动脚本 |
| --- | --- |
| macOS、Linux | `~/.agents-anywhere/dsh-agent-bridge/bin/dsh-agent-bridge` |
| Windows | `%USERPROFILE%\.agents-anywhere\dsh-agent-bridge\bin\dsh-agent-bridge.cmd` |

启动脚本使用 DSH 自带的 Node.js 运行环境（DSH Desktop 也是），电脑上不需要另外安装 Node.js。DSH 每次加载插件都会重写它，DSH 升级或移动位置后不用手动修改。

## 原生 AAP v0.1 支持

在 100% 保留 ACP v1 兼容的基础上，插件直接在 DSH 官方 Session Controller 上原生实现 AAP v0.1（`aap.v1.Agents` 与 `aap.v1.Sessions`）：

- **统一快照与有界分页**：每条 `watch` 订阅首帧即返回完整 `Snapshot`，后续按主键整项幂等推送 `*_upsert`，并通过 `get_timeline` 配合 `max_turns` 上界与 `epoch` 连续性校验向上翻页。
- **级联选项与命令目录**：`inspect_context` 与 `set_selections` 暴露 DSH 的 `model`、`reasoning_effort`、`permission`、首轮前 `preset`、`plan_mode` 与 `agent_team` 选项以及斜杠命令和技能。
- **发送幂等与队列控制**：`sessions.send` 按 `client_msg_id` 对重试去重并统一广播单条 `UserItem`，同时返回真实 DSH 队列 ID，支持 `cancel_queued` 与 `promote_queued`（`steer` / `interrupt_and_send`）。
- **状态化交互与多态 Slots**：审批、`ask_user_question` 表单与 `plan_review` 统一投影到 `Snapshot.interactions`，任一在线客户端或 DSH Desktop 均可原子作答；子代理时间线（按需懒加载）、待办清单（`todos`）和计划文档（`plan`）以多态 Slot 暴露，子代理审批自动携带 `slot_id` 冒泡到主会话。
- **退订不中断与宿主路径附件**：取消订阅或断开 stdio / MeshCall 连接不会中断运行中的 DSH 轮次（需显式调用 `sessions.interrupt`）；本地图片与文件通过宿主路径引用，帧内零 Base64 膨胀。

## 接入 ACP 或 AAP 客户端

- **Agents Anywhere Connector**：读取 `~/.agents-anywhere/dsh-agent-bridge/endpoints/<instance_id>.json`，直接以 `Mesh.connect(new Router(record.router_url), { token: record.token })` + `connectMeshCall(mesh, { instance: record.instance_id })` 接入。
- **ACP 与 AAP stdio 客户端**：将上表中的启动脚本完整路径配置为客户端的 Agent 命令即可（默认按首帧自动识别 ACP / AAP v0.1）；如需显式锁定协议，可传入 `["--protocol", "aap"]` 或 `["--protocol", "acp"]`。
- **通过内置 Connector 在外部 ACP 客户端中使用本机其他 Agent（如 `pi`、`claude`、`codex`）**：插件内嵌了 Agents Anywhere Connector（桌面端运行时自动让渡），可将 Connector 托管的多 Agent 通过内置的 AAP v0.1 → ACP v1 反向适配层暴露为标准 ACP Agent：
  - 查看本机已发现的 Agent：`dsh-agent-bridge --list-agents`
  - 在外部 ACP 客户端中将该 Agent 配置为自定义 ACP Agent，命令保持启动脚本不变，参数填 `["--agent", "pi"]`（也可以在插件管理面板的「**Orches**」分页中一键展开并复制命令）。
  - 可选参数：`--no-enable`（连接已禁用的 Agent 时不自动启用）、`--connector-data-dir <目录>`（指定其他 Connector 数据目录）。如果 Connector 尚未运行，启动脚本会自动按配置拉起 DSH 并等待内置 Connector 就绪。
- **在 DSH 内以原生子 Agent 形态协同其他本机 Agent**：插件向 DSH 注册了虚拟模型提供方 `connector`（例如 `connector/pi`、`connector/claude`、`connector/codex`）以及 `connector_subagent`、`list_connector_agents`、`list_connector_sessions`、`read_connector_session` 工具：
  - DSH 主会话委派任务给其他本机 Agent 时，会在 UI 中创建标准的可继续子 Agent 会话，用户可直接点击进入子 Agent 查看实时流式输出或继续对话；
  - 外部 Agent 的工具调用自动映射为 DSH 原生工具卡片（终端输出、代码 Diff、文件读取、搜索与网页抓取）；
  - 外部子 Agent 运行中触发的权限审批与提问会自动冒泡到主会话展示原生审批/表单卡片，作答后原样回传给外部 Agent。

## 管理面板

在「插件 → Agent 接入」详情页的控制面板查看 ACP 与 AAP v0.1 就绪状态、复制 ACP 或 AAP stdio 连接命令、查看本机 MeshCall Router 地址（`routerUrl`、`httpUrl`）与 `instanceId`，设置自动启动和等待超时（1–600 秒，默认 90 秒），以及检查、修复启动脚本。复制的诊断信息含本机路径、客户端信息、AAP 传输状态和会话标题，不含端点令牌或对话正文。检查不会启动 App；修复会刷新共享连接脚本，不改变默认应用选择。

连接数和会话数会实时更新，也可以点击「刷新」手动读取；同一会话被多个客户端连接时只计一次。面板目前不列出连接的客户端，复制的诊断信息里有各个客户端和它们的会话。实时更新中断时会显示提示并自动重连，刷新不会覆盖未保存的设置。

支持 ACP 草案 `session/set_title` 的客户端可以通过插件重命名 DSH 会话，保存后的标题会同步给已关联客户端。客户端仅修改本地显示名称时，不会更改 DSH 标题。

设置写入插件目录（`~/.agents-anywhere/dsh-agent-bridge`）的 `startup.json`，退出 DSH 后仍生效，同一启动脚本的编辑器共享。显式 `--no-start` 禁止自动启动，`--start-timeout` 覆盖保存的超时。已有实例优先复用；多个编辑器请求启动时串行协调。最近一次启动结果保存在 `last-start.json`。

## 连接与自动启动

客户端连接的是 DSH 进程里的插件。DSH Desktop 没有运行时，启动脚本会按默认应用设置启动 DSH，等插件就绪后再连接。Next/Beta 使用后台启动参数，较早的版本会忽略它并打开窗口。官方应用没有后台启动：在 Windows 上由资源管理器隐藏窗口启动，在 macOS 上会打开窗口。默认最多等 90 秒，可以用 `--start-timeout <秒>` 调整；不想自动启动时加上 `--no-start`。把这些参数填入客户端的启动参数配置中。

启动脚本跟着插件走：退出 DSH 时它会保留，留给下次自动启动；在 DSH 里停用或卸载插件时，它会被删除，客户端随后会提示找不到这个命令。如果另一个正在运行的 DSH 也加载了插件，启动脚本改由那个 DSH 使用，不会删除。

下面几种情况，启动脚本会说明原因并退出：

- 等到超时插件还没有就绪：通常是 DSH 当前的 Profile 没有启用插件，或者 DSH 正在首次设置、恢复或升级；
- 插件是在 DSH 没有运行时被移除的，启动脚本没来得及删除：重新安装插件后，DSH 会重新生成启动脚本；
- DSH 已卸载或移动：打开 DSH 后会重新生成启动脚本。

用 npm 安装的 DSH 命令行和 AppImage 版的 DSH 不会被自动启动，要先打开 DSH。退出 DSH 或卸载插件后，客户端里的连接会断开，重新打开对话即可。

## 排查问题

启动脚本可以直接在终端运行：

```bash
~/.agents-anywhere/dsh-agent-bridge/bin/dsh-agent-bridge --check
```

`--check` 连接正在运行的 DSH（不会启动 DSH），打印 DSH 版本、插件版本、审批和提问是否已经接通，以及对外声明的 AAP 传输元数据（`protocolVersion`、`services`、`instanceId`、`routerUrl`、`httpUrl`）；`--protocol <auto|acp|aap>` 选择 stdio 协议模式（默认 `auto`，按首帧自动识别 ACP / AAP v0.1，也可显式锁定 `acp` 或 `aap`）；`--list` 列出可以连接的 DSH；同时运行多个 DSH 时，优先连接面板选择的默认应用，也可以用 `--instance <实例 ID>` 指定。`--version` 只显示插件版本。设置环境变量 `DSH_AGENT_BRIDGE_DEBUG=1` 后，连接过程的诊断信息会写到标准错误输出。

插件自身的日志在 DSH 的日志里，以 `agent-bridge` 开头。

## 使用说明与限制

- 新会话在发送第一条消息时才在 DSH 中创建，并归入工作目录对应的工作区；只建立 ACP 连接或请求新会话不会留下空会话。
- 客户端声明的 MCP 服务器在新会话发送第一条消息时、或打开已有会话时启动，客户端关闭会话或断开连接后停止；有服务器没能启动时，这条消息或打开会话的操作会报错并给出服务器名。stdio 服务器的命令必须写绝对路径，在会话的工作目录里运行；不支持已经弃用的 SSE 传输。
- 会话是共享的：客户端连着时，从 DSH Desktop 或其他客户端发给这个会话的消息也能用它声明的 MCP 工具。几个客户端声明同一个服务器（名称和配置都相同）时共用一个连接；一个会话里不能同时有两个同名但配置不同的服务器，后打开会话的客户端会收到错误。和 DSH 配置的服务器重名时，这个会话里用客户端声明的那个。挂上或卸下服务器会改变会话的工具列表，之后的第一轮不能复用之前的缓存。
- 不支持音频输入。客户端能否附带图片，在连接时按 DSH 的默认模型（新会话使用的模型）决定，之后不再变化：默认模型支持图片输入，才告诉客户端可以发图片；在会话里换成别的模型不影响这一点。修改默认模型后，要重新连接客户端。每条消息发送时，再按会话当前的模型检查：当前模型不支持图片输入时，带图片的消息直接报错，DSH 不会创建会话，也收不到这条消息；模型没有声明能接受哪些输入时交给 DSH 决定，和在 DSH Desktop 里一样会接收图片。
- 打开已有会话时只回放最近 1000 条消息，更早的历史请在 DSH 中查看。
- 客户端关闭会话或断开连接时，会取消由它发起、还没结束的任务，并撤回它排队的消息；DSH Desktop 或其他客户端发起的任务不受影响。
- 在客户端里删除会话时，先取消客户端自己在这个会话里的任务；DSH Desktop 或其他客户端还在运行的会话，不能在客户端里删除。
- 客户端的请求在等子 Agent 时，Agent 在这个会话里做的事都算这次请求的，包括回复从 DSH Desktop 发来的消息。在客户端里取消会立即返回，子 Agent 继续运行，和在 DSH Desktop 里点停止一样；关闭客户端也不会停止它们。
- 子 Agent 不会向人请求审批或提问：DSH 派出子 Agent 时把审批策略固定为 `never`，它需要审批的操作会被当场拒绝，在子 Agent 里调用 `ask_user_question` 也会报错，DSH Desktop 里同样看不到。只有会话权限是 `danger-full-access`（或实验性的 `auto`）时子 Agent 才会沿用，所以要在 Agent 派出子 Agent 之前选好权限。
- 回复进行中能不能继续发消息，取决于客户端；插件声明了客户端用来判断这一点的 `promptQueueing` 标记。前面的回复被取消或失败时，客户端排在后面的消息会被撤回，需要重新发送，因为这种情况下 DSH 不会接着处理队列。
- 客户端长时间不读取插件的输出（例如卡住）时，插件会断开这个连接，重新打开对话即可。
- 不支持表单的客户端把单选问题（包括计划评审）显示成选项列表；需要多选或填写文字的问题要到 DSH 中作答，对话里会提示。
- Windows 上的连接方式（命名管道）尚未经过实机验证。

## 数据与安全

- 本机 ACP 和 AAP 桥接无需 AA 账号。打开 AA 工作台后，云端功能会连接当前 Connector 对应的服务。只有通过 DSH 认证的所有者才能加载工作台和调用插件接口。
- 内嵌 `meshcall-router` 仅监听 `127.0.0.1`，配合无 `anonymous` 权限的 `0600` 鉴权文件与两套 256-bit 随机 API Key（`server` key 仅可注册绑定该 `instance_id` 的服务；`client` key 仅可调用桥接服务与 `meshcall.router.v1.Registry/*`）。
- 发现记录（`endpoints/<instance_id>.json`）以 `0600` 权限原子写入（仅当前用户可读），每次 DSH 启动都会重新生成。
- 能运行启动脚本或读取 `0600` 端点记录的本机用户，可以像在 DSH Desktop 里一样使用这台电脑上的所有 DSH 会话；这个用户通过客户端接口运行的程序也一样。
- 客户端声明的 stdio MCP 服务器由 DSH 以当前用户的身份启动，和 DSH 自己配置的 MCP 服务器一样不在 DSH 的沙箱里运行。

## 从其他程序连接

其他程序（包括 Agents Anywhere Connector）可以直接通过 `meshcall` 和 `@anywhere-labs/aap/meshcall` 连入内嵌的 `meshcall-router`，也可以使用 `@agents-anywhere/dsh-agent-bridge/client` 打开 ACP 连接（`openAcpStream()` / `openAcpCall()`）或原生 AAP v0.1 客户端（`openAapClient()`）。

```ts
// 方式一：直接通过 MeshCall Router 连接（AA Connector 接入方式）
import { connectMeshCall } from '@anywhere-labs/aap/meshcall'
import { Mesh, Router } from 'meshcall'
import { listInstances } from '@agents-anywhere/dsh-agent-bridge/client'

const [record] = await listInstances()
const mesh = await Mesh.connect(new Router(record.router_url), { token: record.token })
const aap = connectMeshCall(mesh, { instance: record.instance_id })
const { agents } = await aap.getAgents()
```

```ts
// 方式二：便捷客户端接口（ACP + AAP）
import { client } from '@agentclientprotocol/sdk'
import { connectDsh } from '@agents-anywhere/dsh-agent-bridge/client'

const dsh = await connectDsh()
const acp = client({ name: 'my-tool' }).connect(dsh.openAcpStream())
const aap = dsh.openAapClient()
```

此接口连接运行中的 DSH，不会自动启动 Desktop。契约内容、兼容约定和完整的客户端接口见[技术说明](TECHNICAL.zh.md#本机-rpc)。

需要自动启动、但运行不了启动脚本的程序（例如在 Windows 上不经 shell 启动进程、因而运行不了 `.cmd` 的程序），可以读取启动脚本旁边的 `dsh-agent-bridge.json`：它写明了启动脚本运行的程序、参数和环境变量，照它直接启动即可，效果和运行启动脚本相同。格式见[技术说明](TECHNICAL.zh.md#端点记录与启动脚本)。

## 开发与发布

需要 Node.js `^22.19.0 || >=24.0.0` 和 `pnpm`。

```bash
pnpm install
pnpm run build      # 构建 lib/*（内联 @anywhere-labs/aap）并校验面板外部依赖
pnpm run typecheck  # 宿主、面板与测试 TypeScript 类型检查
pnpm run test       # 单元测试与真实进程内 DSH Host 集成测试
pnpm run check      # 完整无头校验（typecheck + build + test）
```

发布到 npm（发布前 `prepublishOnly` 会自动运行 `pnpm run check`）：

```bash
pnpm publish --access public
```

架构细节、本地 RPC 契约和测试说明见[技术说明](TECHNICAL.zh.md)。

### 多应用与固定连接

Next、Beta 和官方桌面端共用 ACP 目录，但各自登记应用路径、版本、数据目录和 Profile。插件详情页的「首选项」和「启动配置」由整台机器共用；第一个登记的应用成为默认，之后打开其他应用不会改变选择。默认应用不可用时，优先选择仍可用的 Next/Beta。

连接顺序为默认应用、相同 Profile 目录的其他实例、其余运行实例。只有没有已知 DSH 在运行时才自动启动；应用已启动但插件未就绪时等待，不重复拉起。Next/Beta 使用后台启动参数（旧版仍需升级）。官方应用不传 Next 参数或强制新实例参数；在 Windows 上由资源管理器隐藏窗口启动，在 macOS 上会显示窗口。

固定某个编辑器时，保持 `command` 不变，在 `args` 填入 `["--app", "next"]`、`["--app", "beta"]`、`["--app", "official"]`，或从详情页复制应用 ID 参数。同类应用有多个安装或 Profile 时必须使用 ID。固定目标不会改连其他应用；其他 DSH 正在运行时也不会再开第二个，需要用户先退出或调整选择。

应用列表仅包含曾加载新版 ACP 插件且文件仍存在的登记。旧版插件未登记应用身份时，仍可作为运行实例连接；应先在各应用更新并加载一次插件，再配置默认应用。修复启动脚本不会改变默认选择。启动器原有 CLI 配置按应用保存数据目录和 Profile；无法确定归属的旧配置会要求重新保存，不猜测数据目录。
