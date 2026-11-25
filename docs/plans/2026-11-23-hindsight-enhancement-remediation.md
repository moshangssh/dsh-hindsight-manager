# Hindsight 管理与增强整改方案及实施状态

日期：2026-11-23。当前交付方案为 **manager-only 0.7.0**，依赖未修改的官方
`@vectorize-io/hindsight-coding-agents@0.8.8`、DSH `0.2.2-rc.1` 和 Node.js ≥24.9.0。
P0 合同核对、P1/P2 管理器实现、P3 评测入口已完成开发；正式部署和真实模型 A/B 尚未执行。
P4 的预算裁剪和可见上下文去重未实施。

本文替代同日早期的“管理器 0.6.0 + 官方增强补丁集 3”方案。
用户明确要求只修改管理器；先前增加官方 `inspect/read*`、自定义观测事件及消息字段的路线不再采用。
历史 `runtime-patches/` 留在仓库供查阅，不进入当前发布包，开发和 CI 不向官方包应用补丁。

## 1. 定位与职责

Hindsight 服务继续承担事实存储、提取、归纳、知识页和检索。官方插件继续提供初始化、记忆工具、
原生自动正文、目录及会话回写。管理器处理官方设置、实际请求观测、按需详情和默认关闭的主动检索。
管理器不创建另一套记忆数据库，不增加记忆工具，不导入或替换官方运行时，也不替换 fetch 或 dispatcher。

原有增量保存、配置继承、工作区映射、DisclosureRow、聊天活动锚点及开发 profile 流程继续保留。
本次新增参数都在根 JSON 文件中，不增加环境变量配置入口、后台轮询、自动调参或任务自动重试。

## 2. 阶段产出与实际状态

| 阶段 | 当前实现 | 已明确的边界 |
| --- | --- | --- |
| P0 原生合同 | 已读取部署 OpenAPI 1.2.3，补充 retain、任务、事实、页面、文档夹具；事实详情空 schema 用对应发布源码核对 | 尚未用真实既有资源逐类执行 GET 验收 |
| P1 写入回执 | manager 观察实际 POST memories 响应，记录每批服务任务 ID、来源、回合及步骤；点击后 GET 单任务 | 任务完成不等于所有归纳/页面更新完成；无回执不生成替代 ID |
| P2 召回引用 | 从同次 recall/pages/reflect 响应取得实际稳定引用；按需 GET 当前资源及明确来源文档 | 返回引用、提交消息、模型采用分别表达；不重搜来源、不保存历史正文副本 |
| P3 效果评测入口 | 根参数文件、真实 DSH boot/AgentLoop、请求参数核对、任务验收、字符量与可取得的 usage 报告 | 独立环境、专用 bank、模型和任务集未准备，真实 A/B 未运行 |
| manager 主动检索 | 已迁移为独立 `auto-recall.js`，默认关闭，支持 recall/pages/reflect 与用户回合频率 | 官方正文必须显式关闭；不发送 retain，不复刻官方缓存或隐式降级 |
| P4 条件优化 | 未启动 | 没有真实效果证据，不实施额外裁剪、相关性重排或上下文去重 |

## 3. 观测协议与回合归属

`activity.js` 在公开 Cordis 生命周期中建立异步作用域，用 Undici 公开诊断事件观察实际 HTTP。
请求创建时固定会话、回合、步骤和来源；多批写入、并发会话和跨轮晚到响应不靠完成时的“当前回合”归属。
独立后台进程只能确认已提交启动，内部网络与处理进度不扩大追踪。

管理器新记录使用 `protocolVersion:2`，继续通过 DSH `appendPluginRecord()` 保存：

- `recall`：每次 HTTP 尝试独立 ID、实际目标、必要请求参数、耗时、结果数量与稳定引用。
- `writeback`：每批真实回执和全部返回的任务 ID。本地批次 ID 不冒充服务任务 ID；工具写入与会话回写区分。
- `submission`：按宿主消息 ID 独立记录实际提交与字符量。候选 HTTP ID 仅供关联观察，不证明具体返回项被采用。
- `activity`：保留工具和通用活动摘要，不重复增加工具内部的通用 HTTP 行。

请求/响应原文仅临时解析，不持久化 Token、查询或记忆全文。正文观测的大小与编码配置在根
`activity.config.json`。未知结构、超限、解码失败和请求错误保留明确状态，不变成空成功。
未使用受支持诊断事件的传输不可观察；没有记录不能证明没有请求。

提交消息和 HTTP 响应分开显示。HTTP 记录不宣称正文进入上下文；宿主实际消息只有完整匹配已知正文/目录标记时，
才确认相应内容与长度。未知格式保留消息已提交事实和总字符量，正文/目录分量为 null。
旧协议 1 的历史数据仍可展示，新记录不依赖官方 `source.hindsight`。

该协议没有官方完整跳过原因、准备阶段状态或私有缓存。reflect 失败后出现 pages/recall 时显示实际请求序列，
不把顺序相邻当成已确认的内部降级计划。

## 4. P1/P2 按需原生详情

`index.js` 的详情路由从当前活动会话的公开 `snapshotEvents()` 取得原记录和资源 ID。
查看任务需要匹配原 `writebackId/batchId/serverOperationIds`；查看事实/页面需要匹配原 `recallId/stage/referenceId`；
查看文档仅使用该引用明确返回的 `documentId`。不接受浏览器提供的新目标替代历史目标。

详情直接调用 Hindsight 原生 GET：任务、事实、页面和文档，不调用官方新增方法。
响应资源 ID 必须匹配，正文与状态按各自原生类型验证；未知任务状态字符串保留，错误类型或缺字段明确失败。
当前内容标记读取时间，不冒充本轮历史快照。404、查询失败、缺目标和历史会话未激活分别显示。

凭据优先取根 `manager.config.json` 的精确 `detailConnections` 绑定；否则只使用可明确匹配目标的官方文件配置。
原始 bank 由工作区映射、静态 bankId 或动态模板正向解析，再应用对应 bank 覆盖。不从最终别名反查原始 bank。
工作区先匹配 cwd；启用 resolveWorktrees 且 cwd 没有匹配时，再查主仓库根目录，供路径、bank 路由及 opt-in 共用。
路径/worktree/凭据无法确认就说明缺少明确连接，不改查默认库。凭据不出宿主、不写日志。

打开或手动刷新才发 GET，关闭/切换取消，根 `requestTimeoutMs` 控制超时。
详情运行在 `runUnobserved` 中，不增加本轮召回、回写或模型消息，也不启动历史 agent、创建 bank 或后台轮询。
完整接口与状态定义见 [合同说明](../hindsight-read-contracts.md)。

## 5. 文件配置与可观察状态

面板继续编辑官方 `coding-agent.json` 的 DSH 默认设置，保留顶层继承与未展示字段。
`recallOptions` 在层间整组替换，保存一个子项时保留当前获胜对象中的其他字段。

原版不读取历史 `autoInjectEveryTurns`；面板将其标为旧字段，禁止设置新值，保留原值且允许显式删除 DSH 覆盖。
逐轮检索移到管理器自己的根 `autoRecall` 参数，不再把旧字段写给官方冒充生效。

会话状态接口分开返回：

- `configured`：文件里的 DSH 默认设置，不包含凭据。
- `observed`：最近一次实际 HTTP 请求的目标与可保留参数；没有请求时为 `unobserved`。
- `autoRecall`：管理器当前配置，不表示已执行。
- `officialPackage`：可选安装文件元数据，不证明当前进程加载的目录。

管理器不读取官方私有工作区缓存。保存文件后仍需重启 DSH；仅新建同工作区会话不能保证官方缓存刷新。

## 6. manager 可选主动检索

`auto-recall.js` 仅在根 `manager.config.json` 的 `autoRecall.enabled:true` 时挂载，默认值为 false。
启用前使当前工作区最终有效的官方配置明确为 `autoInject:none`，核对最长匹配路径和原始 bank 的正文策略并重启 DSH。
其他工作区的独立配置不应被当成本工作区冲突。管理器不会自动改官方配置。
解析缺省值和模板上下文位于根 `manager.config.json` 的 `workspaceResolution`。
模板引用 user/channel 时须显式配置相应上下文并与官方一致，未填写时保留未解析状态，不从环境变量补齐。
官方继续负责目录、工具与会话回写；管理器仅调用原生检索并追加自己来源的正文，不发送 retain。

频率按本次加载后符合条件的用户回合计数，第 1、1+N、1+2N 回合检索。
同回合的 steering 新消息可再次召回，但不推进回合计数；相同输入和工具续步不重复。
计数在当前进程的 agent 状态中，重新加载或重新创建 agent 后重置。

目标来自该会话已经观察到的真实 Hindsight 请求。子 agent、禁用/范围外工作区或没有观察目标时跳过，
不猜 bank，也不因没有目标使普通聊天失效。有目标但缺少明确连接，或官方同一步仍执行正文检索时报告配置冲突。
取消后不提交管理器正文。recall/pages/reflect 按所选模式运行，失败不自动改用另一模式。

这项增强未复制官方 RuntimeCore，不承诺与旧补丁所有行为等价。原版官方工具的取消、缓存和失败降级仍由原版承担。

## 7. P3 真实效果评测准备

参数位于根 `hindsight-evaluation.config.json`，说明见 [评测文档](../hindsight-evaluation.md)。
`eval:plan` 只读准备信息；`eval:run` 使用已准备的独立环境、真实 DSH、原版官方插件、模型和专用 bank。
不同 DSH profile 仍共享官方配置文件，不能只靠另建 profile 隔离真实试验。

执行器逐组启动进程，按实际请求核对 endpoint、bank、自动模式及 recall 参数。
磁盘配置不代表缓存生效；没有应发生的自动请求时不能宣称已经完成对应模式的比较。
真实任务结果、验收日志、错误、超时、耗时和实际模型 usage 分别保留。
worker 在启动前、真实事件提交和生命周期阶段变更时原子保存 runtime.json；强制终止后读取最后完整快照。
phase 区分 booting、running、finalizing 与 finished，只有 finished/completed 且进程及验收成功才算通过。
未完成的快照保留已取得的事件和逐步 usage，全任务 usageTotals 为 null。

字符量来自宿主实际提交，正文/目录不可区分时相应分量为 null；不从字符换算 token。
usage 只有来源与请求范围完整时才汇总，缺失值留空。
HTTP 返回正文与官方准备阶段长度当前不可得，不以猜测补齐。

真实试验还需要固定任务集和起始代码、已处理完成的数据、明确的写入停用范围及组间顺序。
当前测试使用模拟模型与记忆服务，证明执行与计量链路，不能证明记忆质量或成功率提升。
预算裁剪与上下文去重继续等待这项实测的结论。

## 8. 参数与验证归属

| 归属 | 内容 |
| --- | --- |
| 官方 `coding-agent.json` | 原生服务与工作区配置、原生 autoInject、retainSessions、recallOptions 等 |
| 根 `manager.config.json` | 请求超时、明确详情连接、工作区解析上下文、可选主动检索、安装元数据读取路径 |
| 根 `activity.config.json` | 请求分类、工具/后台任务名称、诊断正文大小与编码范围 |
| 根 `hindsight-evaluation.config.json` | 独立开发环境、数据集、任务、模型、组配置和评测超时 |
| 根 `development.config.json` | 保留的本地开发 profile 与来源 profile 流程 |

验证命令：

```bash
npm run check
npm test
npm run test:runtime -- /absolute/path/to/unmodified/hindsight-coding-agents
```

常规测试覆盖配置与界面、协议重放、并发/晚到归属、缺回执/无效响应、详情与取消、包加载和评测计量。
组合测试加载真实 DSH 与原版官方 0.8.8，用内存 HTTP 字节传输和模拟模型验证原生模式、被动观察前后行为、
manager 主动频率、取消和不双写。测试副本不复制会写用户目录的技能安装资产，不修改官方源码或导出。

当前验证不再要求构建官方源码、应用 source/delivery 补丁或运行增强包 `test:dsh`。
早期方案的官方源码测试数量和增强包验证结果只属于已替代路线，不作为 0.7.0 的通过证据。
最终检查结果由本次交付记录统一报告。

## 9. 开发、离线交付与剩余工作

继续使用 README 中的 `npm run dev:prepare`：创建独立开发 profile，将预先准备的原版官方包复制到 vendor，
离线链接该副本和本仓库；源码修改后刷新或重启开发实例，不需要推送仓库或反复安装。
开发 profile 隔离插件配置，官方用户配置和服务仍共享，不能直接当作真实 A/B 独立环境。

交付包只包含 manager 0.7.0 及其说明和验证材料，不携带官方运行时或补丁。
离线环境需提前准备 Node、DSH、未修改的官方 0.8.8 和可访问的内网 Hindsight 服务。
如果正式安装曾用本地增强包，需要部署时显式换回原版；当前工作未替换任何正式安装目录。

尚未完成的外部工作：真实资源逐类详情验收、独立评测环境与任务集准备、真实模型 A/B 和正式部署。
生产 bank 未写入本轮测试数据。P4 不在当前交付中。

## 10. 调研参考

- [Mnemon 可见快照实现](https://github.com/omdsh-dev/dsh-mnemon/blob/4f5ede9a93055d3948a9fdd3b7d62675f820a0b2/src/host/memory-snapshot.ts#L127)：局部上下文机制参考，未引入其记忆框架。
- [Tuner 预算实现](https://github.com/JameryW/dsh-hindsight-tuner/blob/778d54cf543248f505d780804421f1bfc1b8ce5b/lib/view.js)：后续有证据时才考虑预算优化，未安装或复用其自动配置体系。
- 本仓库 [README](../../README.md)、[原生合同](../hindsight-read-contracts.md)与[评测说明](../hindsight-evaluation.md)记录实际支持范围。

竞品特性与调研测试不构成本项目实际记忆效果更好的证据。本次完成的是依托原版 Hindsight 的管理器实现和验证入口。
