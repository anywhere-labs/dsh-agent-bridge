# Phase 3 演进规划：`src/aap-acp` 插件内组件化、AAP 协议下沉与 `src/acp` 收敛

> 关联跟踪 Issue：[#16](https://github.com/anywhere-labs/dsh-agent-bridge/issues/16)

---

## 一、核心结论：现阶段留在插件内作为独立组件，暂不拆包

综合当前依赖演进节奏与消费方现状，`src/aap-acp/` **现阶段不拆分为独立 npm 包，留在插件内作为边界清晰的独立子模块维护是更优选择**：

1. **避免多仓联动成本**：当前 `package.json` 中的 `@anywhere-labs/aap`（`v0.1.0`）和 `@anywhere-labs/aa-connector-v3`（`alpha`）仍处于 `vendor/*.tgz` 本地快照快速演进期。若此时将 `src/aap-acp/` 拆成独立包，每次协议调整或兼容修复都要额外经历一轮发包 / 打 tarball / 同步依赖的联动成本。
2. **当前只有单一消费方**：目前仅 `src/stdio.ts` 消费 `AapAcpConnection` 与 `createStdioAcpStream`。另一处引用点 `src/proxy/tools.ts` 只是顺手借用了 `aapPartsToText`，待 Phase 2B 抽完公共 `src/shared/aap-codecs.ts` 后即可彻底解耦。
3. **不妨碍后续同仓联调**：未来推进以 `DSH → AAP → aap-acp` 收敛旧 `src/acp/`（约 2,397 行）时，模块留在同一仓库内更方便统一联调与端到端对照测试。

---

## 二、插件内“组件化”物理边界规范（已在 v1.1 落地）

在插件内严格守住以下物理边界，即可获得拆包约 90% 的架构收益，并保留后续零成本外迁的退路：

- **严格零 DSH 依赖**：
  `src/aap-acp/`（当前包含 `index.ts`、`connection.ts`、`convert.ts`、`session.ts`、`title.ts`）只允许依赖：
  - `@anywhere-labs/aap`
  - `@agentclientprotocol/sdk`
  - `src/shared/`（Phase 2A 的语义规则表与 Phase 2B 的纯函数 Codec）
  - 纯 `Log` 接口（`src/host/log.ts`）
  - Node.js 内置模块

  **禁止引入任何 `@deepseek-ai/*` 模块**（已纳入 [aap-acp-connection.test.ts](../tests/unit/aap-acp-connection.test.ts) 边界测试守卫）。

- **已切断对 `src/acp/` 的唯一耦合**：
  `src/aap-acp/title.ts` 已独立承载 `SET_SESSION_TITLE` 与 `parseSessionTitle`，`src/acp/title.ts` 改为反向 re-export，实现 `src/aap-acp/` 与 `src/acp/` 零耦合。

- **已收口单一导出入口**：
  已新增 [src/aap-acp/index.ts](../src/aap-acp/index.ts) 作为统一门面，对外暴露 `AapAcpConnection`、`createStdioAcpStream`、`AapAcpSession`、`SET_SESSION_TITLE`、`parseSessionTitle` 及纯转换函数；`src/stdio.ts` 仅从 `./aap-acp/index.js` 导入，并由单元测试校验不跨越内部文件。

---

## 三、拆包为独立包 `@anywhere-labs/aap-acp` 的触发条件

仅当**同时满足**以下两个条件时，再启动独立拆包：

1. 出现**第二个独立项目**需要复用 AAP ⇄ ACP 反向桥接能力；
2. `@anywhere-labs/aap` 协议进入稳定期，并脱离 `vendor/*.tgz` 本地快照。

届时只需将保持零 DSH 依赖的 `src/aap-acp/` 与 `src/shared/` 整体平移出去，即可零阻力形成独立包。

---

## 四、配套长期事项：AAP 协议语义下沉与 `src/acp/` 收敛门槛

### 1. `@anywhere-labs/aap` 协议语义下沉

将当前插件侧依赖正则启发式识别的语义逐步下沉到协议层，由 Connector 侧各 Agent 适配器直接声明：
- **配置选择（`Selection`）**：收敛标准 `Selection.role` 值集合（如 `model` / `effort` / `permission` / `plan` / `mode` / `toolset`），并在 `SelectionOption` 增加可选 `semantic?: 'full_access' | 'auto' | 'read_only' | 'default' | 'plan'`。
- **审批交互（`InteractionAction`）**：在 `button` 类型动作上增加可选 `semantic?: 'approve_once' | 'approve_always' | 'reject'`。
- **平滑过渡**：v0.1 过渡期可先通过 `ext` 扩展字段承载；Phase 2A 的 `src/shared/aap-semantics.ts` 已设计为“显式协议字段优先 + 声明式规则表兜底”，待适配器逐步声明后，规则表自动退化为旧版兼容兜底。

### 2. `src/acp/`（2,397 行）收敛门槛

在下线直连桥接 `src/acp/`、全面转向 `DSH → AAP → aap-acp` 之前，必须完整跑通并核对以下集成测试所覆盖的能力矩阵，确认全部无回归后方可切换：
- `tests/integration/acp.test.ts`（基础会话与工具流）
- `tests/integration/features.test.ts`（能力开关、配置选择与命令）
- `tests/integration/images.test.ts`（图片与附件上传链路）
- `tests/integration/steering.test.ts`（流式打断与引导）
- `tests/integration/title.test.ts`（会话标题设置）

重点对比：首字与流式延迟、历史记录回放完整性、计划模式 / 智能体团队模式切换状态同步，以及自定义 `_meta` 字段透传。
