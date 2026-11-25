# Hindsight 真实 DSH 评测入口

入口运行已安装 DSH 的公开 `boot()`、`AgentLoop.create()`、`followup()` 和 `whenIdle()`。预备 Cordis 配置加载真实模型适配器、**未修改的官方 Hindsight 0.8.8** 和本管理器。请求证据来自 manager 观察到的原始 HTTP，提交证据来自 DSH 会话；不依赖官方 `hindsightRuntime.inspect()` 或自定义 `source.hindsight` 字段。

真实模型 A/B 尚未运行。当前 `web` 与 `web-dev` 共享原生 `~/.hindsight/coding-agent.json`，独立环境、专用 bank 和固定任务集尚未准备。组合测试只验证真实宿主、原版插件、模拟 HTTP 与模型的执行计量链路，不能证明检索质量。

## 准备参数

所有实验参数位于根 `hindsight-evaluation.config.json`。`null` 是未准备项，`--plan` 会列出缺项。

| 参数 | 含义 |
| --- | --- |
| `runtime.nodeCommand` | 独立环境的 Node 可执行文件，Node ≥24.9.0 |
| `runtime.hostPackageJson` | 已安装 DSH 的 package.json 绝对路径，用于解析宿主依赖 |
| `runtime.cordisConfigPath` | 完整 Cordis JSON/YAML 文件，加载真实宿主、模型、官方原版插件和 manager |
| `runtime.nativeCodingAgentConfigPath` | 独立账户原生 `~/.hindsight/coding-agent.json`，须已准备 |
| `runtime.profileLabel` | 报告名称；profile 本身不能隔离共享配置文件 |
| `bank` | 专用地址、bank、数据集描述、准备时间、原始读取证据和变更控制说明 |
| `model` | 实际 DSH provider/model，以及模型明确支持的调用参数 |
| `hindsight`、`groups` | 各组原生 Hindsight 参数，recallOptions 按整组替换语义处理 |
| `tasks` | 工作区起点、prompt、验收命令和参数数组 |
| `groupOrder`、`repetitions` | 实验顺序及重复次数，每个任务/重复块轮换先后顺序 |
| 超时参数、`outputDirectory` | 任务取消、worker 进程上限、验收时限及产物目录 |

Cordis 文件应包含 `dsh-session`、`dsh-session-projection`、`dsh-agent`、`dsh-system-prompt`、`dsh-tools`、`dsh-tool-executor-native`、`dsh-llm`、`dsh-agent-loop`（`agents: []`），以及真实模型适配器、任务需要的文件/终端工具、原版 `dist/dsh.js` 和 manager。模型连接与认证沿用该独立环境的 DSH 文件配置。脚本不设置 HOME、HINDSIGHT_CONFIG 或加载 .env。manager 的观察服务必须实际激活；无服务时 worker 明确失败。

基线比较使用 manager 默认被动观察模式，`autoRecall.enabled: false`。根模板的 recall/low/2000 是实验定义，原版官方仍按自身首轮和缓存规则运行。模板不再设置原版不支持的 `autoInjectEveryTurns`。如要研究 manager 主动召回，另行定义清楚其参数及官方 `autoInject: none`，当前两组模板并不声称覆盖该策略。

原生配置在试验开始时读取一次，合并 root 与 `harnesses.dsh` 后应用各组参数及专用 bank；移除旧 harnesses、paths、banks、mapPathToBank、bankIdTemplate、optInPaths，避免既有路径定义改变实验路由。认证保留在独立文件的 root/DSH 层。每个 worker 完全结束后才写下一组配置；执行栈退出时恢复原文件。基础认证文件不写入报告。

## 固定数据与任务

使用同一个已处理完成的专用 bank。通过已核实接口读取任务、事实、页面，将真实 ID、状态和读取时间记录到 `bank.preparationEvidence`。这些只是实验准备证据，脚本不把声明当作持续冻结的证明。实验期间停止其他写入者，记录服务端页面刷新等仍可能影响数据的任务。

原版已核实的配置：retainSessions=false 关闭会话回写；autoSeed=false 关闭 git 种子；codebaseSurvey=false 关闭调查；manageBankConfig=false 关闭 bank import；autoUpdate=false 关闭官方自更新。这些值在本次只读评测定义中显式设置。目录刷新与服务端数据刷新不是同一件事。

模型仍能使用官方工具。任务应仅要求读取已准备记忆；脚本不拦截工具。检查真实事件中的写入调用，发生数据变更的样本不能作为固定数据对照。

任务例子：

```json
{
  "id": "release-policy",
  "sourceWorkspace": "/预备目录/固定起始项目",
  "prompt": "根据项目既有发布约定修正版本名称。Hindsight 仅用于读取既有记录，不进行写入或刷新。",
  "acceptance": { "command": "node", "args": ["tests/release-policy.test.mjs"] }
}
```

每个任务/组/重复都复制一个新工作区，验收也在该副本执行。产物目录放在起始项目之外。任务集应涵盖依赖项目历史、普通修改及不依赖历史的任务。每次只发送固定 prompt，不自动修复重试。`automatic-body-off` 关闭自动正文，但目录和模型按需调用的工具仍可能存在。

## 执行与证据

```bash
node scripts/evaluate-hindsight.mjs --plan
node scripts/evaluate-hindsight.mjs --run
```

可追加显式配置文件路径。plan 只读文件、列出缺项，不启动宿主、模型或 Hindsight。run 只能在已准备的独立环境执行。

worker 在实际请求后核对 endpoint、bank、自动检索模式，以及实际 recall 请求中的 types/budget/max_tokens。工具请求可以使用自己的检索方式；同轮步骤中先观察到 reflect 失败，随后实际出现的 pages/recall 会保留为额外请求，不把它误判为自动模式配置改变。配置要求自动召回却没有实际请求时，该试验明确失败；配置关闭自动正文且没有检索时记录 `no_retrieval_observed`。缺少请求并不证明官方私有缓存中的设置。retainSessions、injectTimeoutMs、精确跳过原因等无法从只读外部接口完整证明，报告明确列为不可观测。任务开始前的状态只是 `unobserved`，不会被包装为已加载配置。

模型 provider/model 从真实 `llm/stream` 核对。所有失败、超时、非零退出、真实事件和验收日志均保留；执行失败时不能因验收命令成功而算通过。POSIX worker/验收命令有独立进程组，超时终止该组及持有管道的后代，结束后进入下一组。

`runtime.json` 在加载宿主前首次创建，之后随主会话提交事件、模型请求、agent 错误、取消和收尾进度同步保存。每次先写同目录临时文件，再原子替换；worker 被 SIGKILL 时保留最后一次完整快照，不依赖信号处理。记录器只读会话，不向 `session/event` 回调中的会话追加事件，也不在其中等待 flush 或清理。

`phase` 依次为 `booting`、`running`、`finalizing`、`finished`，覆盖启动、会话创建与任务执行、清理、最终结束。`status` 初始为 `running`，已知错误或取消超时及时记录为 `failed` 或 `timed_out`；只有任务核验与清理均结束后才可能记录 `completed`。非 `finished` 快照是部分证据，即使 assistant 已提交消息，也不代表整个任务或插件清理完成。报告仅在 worker 正常退出、快照为 `finished/completed` 且验收成功时通过；进程超时仍记为超时。

计量约定：

- `recalls` 按每个 HTTP recallId 保存主会话最后一次事件，包含实际请求参数、引用与耗时；不合并成未经观察的内部“执行计划”。
- `submittedCharacters` 只计算 DSH 已提交的 `plugin:hindsight` 和 `plugin:dsh-hindsight-manager` 文本，单位为 UTF-16 code units。
- 正文/目录分量使用 manager 单独的 submission 事件，通过 messageId 对应实际消息，总长度匹配且分量可测时才汇总；缺字段或长度改变则为 null。官方 source 字段不被修改。
- `preparedBodyCharacters`、`returnedBodyCharacters` 保持 null，不从未知的内部阶段猜测数值，也不把字符换算成 token。
- `usageByStep` 记录实际 assistant/message.usage。inputTokens 是未缓存输入，cacheReadTokens/cacheWriteTokens 单列；缺字段为 null。
- `mainSessionUsageTotals` 只代表主会话。存在其他会话/未归属模型请求、请求数不匹配、失败尝试或缺完整 usage 时，全任务 `usageTotals` 为 null。
- `phase` 尚未到达 `finished` 时，保留已观察的原始事件、请求、错误、`usageByStep` 和主会话用量，但全任务 `usageTotals` 为 null；后续仍可能产生模型调用，当前已提交消息的用量不能冒充最终任务用量。

## 本地验证

```bash
node --test --test-isolation=none tests/evaluation.test.mjs
npm run test:runtime -- /原版官方包绝对路径
```

组合测试临时复制原版 package.json 和 dist/dsh.js，不复制会写入用户目录的伴随 skill，不修改官方源码、导出、工具定义或 fetch。真实 Undici dispatcher 用内存 HTTP 连接产生公开请求/响应诊断；模型流是测试模拟。配置环境变量仅用于上游测试隔离，不进入产品和真实评测入口。组合测试包含原版独立运行与 manager 被动挂载的行为对照、真实 boot 的额外会话用量缺失验证，以及启动、会话创建、模型忽略取消、观测 flush、插件清理阻塞后强制终止子进程的证据保留验证。
