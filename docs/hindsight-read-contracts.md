# Hindsight 原生只读合同与管理器观测协议

核对日期：2026-11-23。本文对应管理器 **0.7.2**、未修改的官方
`@vectorize-io/hindsight-coding-agents@0.8.8`、DSH `0.2.2-rc.1`。
原生接口依据已读取的部署 `/openapi.json`（API `1.2.3`）及官方发布源码
`0a7ed29d705d967fe1f759c542842fa3709c3d43`。脱敏合同摘录与合成样本位于
`tests/fixtures/api-contract-1.2.3.json`；合成响应不是生产请求记录。

管理器不修改官方包，不导入官方私有运行时，不依赖官方新增的 `inspect`、`read*` 方法、
自定义观测事件或 `source.hindsight` 字段。旧协议 1 的历史记录仍可展示；本版本新记录使用协议 2。

## 原生接口与当前读取行为

被动观测沿用正在发生的请求，不补发 recall 或 retain。用户打开详情时，管理器直接调用下表的原生 GET，
路径相对于原记录的 `apiUrl`，保留反向代理前缀，bank 与资源 ID 分别 URL 编码。
管理器详情请求没有额外重试、鉴权重放或旧路径降级；它不调用官方客户端。

| 用途 | 方法与路径 | 已核对的合同与使用方式 |
| --- | --- | --- |
| 观察写入回执 | `POST /v1/default/banks/{bank_id}/memories` | `RetainResponse` 的异步回执可含 `operation_id` 或 `operation_ids`。仅记录同次响应实际返回的非空 ID，合并去重。管理器不发送此请求。 |
| 查看任务 | `GET /v1/default/banks/{bank_id}/operations/{operation_id}` | 响应中的 `operation_id` 必须等于原记录 ID，`status` 必须为字符串。已知状态包括 `pending/processing/completed/failed/cancelled/not_found`；未知状态字符串原样显示。 |
| 查看事实 | `GET /v1/default/banks/{bank_id}/memories/{memory_id}` | 响应为直接对象，`id` 必须匹配、`text` 必须为字符串。部署 OpenAPI 的 200 schema 为空对象；对应发布源码 `http.py` 的 `api_get_memory` 与 `engine/memories/pg/curation.py` 的 `get_memory_unit` 确认该结构，没有 `memory` 包装层。 |
| 查看页面 | `GET /v1/default/banks/{bank_id}/pages/{page_id}` | `PageResponse` 原生字段包括 `id/name/type/markdown`，可选 `body/timestamp/description`；管理器读取时验证 `id` 匹配和 `markdown` 为字符串。 |
| 查看来源文档 | `GET /v1/default/banks/{bank_id}/documents/{document_id}` | `DocumentResponse` 包含 `id/bank_id/original_text/created_at/updated_at/memory_unit_count`；管理器验证 `id` 匹配，`original_text` 为字符串或 null。 |

任务 `completed` 只说明该任务在读取时完成，不证明所有归纳、页面更新完成或之后必然召回。
HTTP 404 或任务状态 `not_found` 不覆盖原来的提交记录，不改查其他 bank，不重新检索。
缺字段、错误类型或不匹配的 ID 返回 `invalid_response`，不当作空成功。

详情路由为 `GET /plugins/dsh-hindsight-manager/detail`。浏览器只提交会话、记录及引用选择器；
后端通过活动会话公开的 `snapshotEvents()` 找到对应批次/阶段、真实资源 ID 和服务目标。
文档 ID 只能来自原引用的 `documentId`。浏览器传入的 URL、bank 不能替代原记录目标。

## 详情连接与生命周期

连接按以下证据确定：

1. 根 `manager.config.json` 的 `detailConnections` 中存在唯一且精确匹配 `apiUrl/bankId` 的连接时，直接使用该绑定。
2. 否则读取当前官方配置的顶层与 `harnesses.dsh`，按官方字典合并方式保留 `paths/banks`，仅处理明确的连接字段。
3. 已记录工作区时，先取 cwd 内最长匹配的路径；`resolveWorktrees` 启用且 cwd 没有匹配时，再查主仓库根目录。原始 bank 由路径映射、静态 `bankId` 或动态模板正向解析；先应用路径连接，再应用 `banks[originalId]` 覆盖并核对最终 bank。`paths.bank` 不改变路由。
4. 不从最终 bank 别名反向猜原始 bank。路径、worktree 映射或专属凭据来源无法确认时返回 `connection_unavailable`，通过显式 `detailConnections` 解决。

连接 URL 必须与原目标匹配。凭据仅用于宿主请求，不返回前端、不保存到会话日志。
这部分读取不宣称复现官方完整配置解析器或缓存；已保存配置可以与进程中官方实例的配置不同。
动态模板的显式上下文位于根 `manager.config.json` 的 `workspaceResolution.templateContext`。
`user/channel` 仅在模板引用时要求提供，其值须与官方运行上下文一致；管理器不读取环境变量补齐它们。

每次打开或手动刷新详情才读取一次。会话当前未加载时返回 `session_not_active`，不创建或恢复 agent。
缺少记录、引用、目标或来源关系时分别说明。返回结果带 `checkedAt`；内容是读取时的当前版本，
不是召回时的历史快照。

切换或关闭面板通过 AbortSignal 取消；宿主请求还受根 `requestTimeoutMs` 限制。超时、服务错误与 404 分开处理。
详情请求在管理器 `runUnobserved` 作用域中执行，不新增原轮活动、召回或回写记录，不向模型追加消息。
没有后台轮询或自动重试。

## 协议 2：直接观察实际请求

管理器用 Cordis 生命周期建立异步会话作用域，通过 Undici 的公开 request/body/response 诊断事件读取实际字节。
请求创建时固定会话、`ownerTurn`、步骤和来源；响应晚到后仍使用原归属。源码不替换 `fetch`、dispatcher 或官方函数。

请求/响应正文只在内存中暂存和解析。根 `activity.config.json` 指定观测字节上限、支持编码和保留的参数名。
持久记录不包含认证头、用户查询或记忆全文。未经过受支持诊断事件的传输不在覆盖范围。
无活动记录不能证明没有发生网络请求；已观察到的解码、JSON 或响应结构错误明确记录，不转换为零条结果。

会话记录使用以下 manager 自有事件：

| 事件 | 证据与字段 |
| --- | --- |
| `plugin:dsh-hindsight-manager/recall` | 每次实际 HTTP 尝试独立 `recallId`，含 `protocolVersion:2/ownerTurn/step/source/target/requestedMode/status/stages/inspection`。`target` 为实际 `apiUrl/bankId`，宿主提供 cwd 时增加 `workspaceRoot`。 |
| `plugin:dsh-hindsight-manager/writeback` | 每次 POST memories 独立本地 `writebackId/batchId`，与 `serverOperationIds` 分开。包含原目标、来源、HTTP 状态与错误分类。只有会话停止的回写作用域显示“回写会话”；工具等其他写入显示“写入记忆”。 |
| `plugin:dsh-hindsight-manager/submission` | 对已提交的宿主消息记录独立 `messageId` 和 `recallId:message:<id>`、回合/步骤、正文存在状态、字符量。`candidateRecallIds` 仅说明同一步的候选请求，不证明响应内容已被采用。 |
| `plugin:dsh-hindsight-manager/activity` | 原有工具、通用 HTTP 与后台任务提交摘要，继续用于折叠活动行。工具内部不重复添加通用 HTTP 行；检索引用与写入回执仍可单独保存。 |

记录通过 `appendPluginRecord()` 持久化，是可忽略的会话事件，不进入模型上下文。
官方原始消息的 source 不增加字段。旧协议 1 的历史证据继续按其原记录展示，新记录不依赖旧补丁。

recall 只把正文为非空字符串的结果计入可用记忆数量，稳定 ID 缺失时仍计数并增加 `missingIds`。
保存引用形状为 `references:{status:'recorded'|'unavailable',items,missingIds}`；item 为
`{kind:'memory'|'page',id,documentId?,chunkId?,type?,updatedAt?}`。
pages 使用同次搜索/读取的引用，目录 tree 不计为正文命中。
reflect 统计实际文本字符数；同次响应提供 `based_on.memories` 时保留其中引用，否则标记不可得，
不补 include 参数、不另外检索。

每条 HTTP 请求保留独立耗时和结果，不合成为官方内部的重试或降级流程。
请求取消只能依据实际传输/宿主取消证据判断；未发生 HTTP 的跳过、准备阶段取消和私有缓存值不在此协议中。

## 提交量与状态查询

HTTP 记录的 `bodyPresent` 为 null；收到响应不证明其正文被提交。
独立 submission 事件检查宿主实际消息中的已知 `<hindsight_memory>`、页面目录标记，
能够完整识别时记录 `injectionMeasurement:{bodyChars,directoryChars,totalChars}`。
未知格式仍保留总字符量，正文/目录分量为 null。口径为 JavaScript 字符串长度（UTF-16 code units），不等于 token。

`GET /plugins/dsh-hindsight-manager/runtime?sessionId=...` 返回协议 2：
`configured` 是文件中的 DSH 默认设置，`observed` 是最近一次实际请求；两者分开。
`autoRecall` 是管理器配置，`officialPackage` 是可选安装文件元数据，都不是运行成功证据。
没有观测时显示 `unobserved`，没有活动会话时明确说明，不读取官方私有缓存或激活历史会话。

## 版本与验证边界

本交付仅发布管理器 0.7.2。仓库 `runtime-patches/` 留作历史资料，不进入 npm 包、不应用于官方包。
旧 0.6.0 + patch3 交付方案已被替代。

验证使用原生合同夹具、真实 Cordis/DSH 会话、未修改的官方 0.8.8、模拟模型及真实 Undici 字节传输，
覆盖请求归属、并发/晚到响应、独立提交、详情、取消、未知响应和原版行为对照。
这些测试不向生产 bank 写入数据。真实资源逐项 GET 验收、正式部署和真实模型 A/B 尚未完成，
不能把模拟组合结果解释为检索质量或模型效果提升。
