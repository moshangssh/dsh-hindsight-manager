# dsh-hindsight-manager

**在 DeepSeek Harness（DSH）中管理 Hindsight 长期记忆：配置项目记忆库，看清每轮召回与回写。**

本插件为官方 `@vectorize-io/hindsight-coding-agents` 提供 Web 管理界面。你可以在设置页连接 Hindsight 服务、
为不同工作区指定记忆库（bank），并在聊天中查看记忆检索、来源引用和会话回写的实际记录。

记忆检索、上下文注入和会话回写由**官方插件**执行；本管理器负责**配置与观测**，通过官方配置文件协作，
保持官方运行时原样。另提供独立的逐轮记忆检索，可按需开启，默认关闭。

[安装](#安装) · [快速开始](#快速开始) · [聊天活动](#聊天中的调用提示) · [配置说明](#配置与继承) · [常见问题](#常见问题) · [开发](#开发与验证)

## 功能

| 功能 | 可以做什么 |
| --- | --- |
| 可视化设置 | 配置服务地址、测试连接、查看记忆库列表 |
| 工作区映射 | 为项目目录指定 bank，设置仅在哪些工作区启用记忆 |
| 召回与回写配置 | 选择 `recall / pages / reflect` 等自动召回方式，独立控制会话回写，调整召回预算与超时 |
| 每轮调用提示 | 在聊天中查看正在调用、已调用、调用异常或本轮未调用，展开查看请求与结果 |
| 来源与回执 | 查看召回引用、读取事实或页面及其来源文档，按需查询写入任务状态 |
| 当前会话状态 | 对照文件中保存的配置与最近一次实际观察到的请求 |
| 可选逐轮检索 | 按用户回合间隔执行 `recall / pages / reflect` 检索，默认关闭 |

## 使用要求

| 组件 | 当前适配与验证基线 |
| --- | --- |
| DSH | `0.2.2-rc.1`，使用 Web 界面 |
| Node.js | `≥ 24.9.0` |
| 官方 Hindsight 插件 | 未修改的 `@vectorize-io/hindsight-coding-agents@0.8.8` |
| Hindsight 服务 | 另行准备，DSH 所在机器可访问；当前接口契约核对版本为 API `1.2.3` |

本管理器与官方插件需安装在**同一个 DSH profile** 中，分别通过插件市场或插件管理命令更新。
本仓库分发管理器；官方插件和 Hindsight 服务分别安装、部署。

## 安装

### 安装两个插件

先安装并启用官方插件，再添加本管理器。两个安装目标分别为：

1. 官方插件：`@vectorize-io/hindsight-coding-agents`。
2. 本管理器：`github:moshangssh/dsh-hindsight-manager`。

在有网络和仓库访问权限的准备机器上，也可以使用命令行：

```bash
dsh plugin --profile web add @vectorize-io/hindsight-coding-agents
dsh plugin --profile web add github:moshangssh/dsh-hindsight-manager
```

将 `web` 换成实际使用的 profile。**重启 DSH 并刷新浏览器**后，设置页会出现 **Hindsight 记忆** 面板。

### 离线安装

部署机器不能连接外网时，先在开发机器进入本仓库打包：

```bash
npm pack
```

将生成的安装包传入部署机器，再执行：

```bash
dsh plugin --profile web add ./dsh-hindsight-manager-0.7.2.tgz --offline
```

这个安装包只包含管理器及测试、说明，不包含官方包或运行时补丁。Node.js、DSH、官方 Hindsight 插件和可访问的 Hindsight 服务
需要预先准备；官方插件按 DSH 提供的离线包或缓存安装方式部署。

## 快速开始

1. 打开 **设置 → Hindsight 记忆**。
2. 在**服务地址**中填写 Hindsight REST 根地址，例如 `http://127.0.0.1:8888`。填写部署环境中的实际地址，保留反向代理前缀，末尾不带 `/mcp`。
3. 在**工作区映射**中添加项目的绝对路径和对应 bank。路径按前缀匹配，最长匹配优先；需要限定使用范围时，开启**仅限已授权工作区**。
4. 选择**自动召回方式**，并按需开启或关闭**会话回写**。两项独立配置。
5. 点击**保存**，然后**重启 DSH**。回到面板，使用**测试连接**或**刷新库列表**核对已保存的连接。
6. 在项目中开始对话，查看本轮的 Hindsight 活动；点击会话标题处的 **Hindsight** 按钮，可查看保存的配置与最近观察到的请求。

服务需要认证时，在 `~/.hindsight/coding-agent.json` 的顶层或 `harnesses.dsh` 中设置 `apiToken`。
面板的连接测试和库列表请求会使用该 Token，页面只显示是否已配置。

<details>
<summary>直接编辑官方配置的示例</summary>

已有自建服务时，也可以将以下连接与 DSH 配置字段合并到 `~/.hindsight/coding-agent.json`，
将服务地址、项目路径与 bank 替换为实际值，保存后重启 DSH：

```json
{
  "serverMode": "self-hosted",
  "apiUrl": "http://127.0.0.1:8888",
  "harnesses": {
    "dsh": {
      "optInOnly": true,
      "mapPathToBank": {
        "/path/to/project": "project-memory"
      },
      "autoInject": "recall",
      "retainSessions": true
    }
  }
}
```

</details>

## 聊天中的调用提示

每轮回复的处理流程中保留一行 Hindsight 活动，使用与工具调用一致的折叠交互和运行状态；
默认收起，并随该轮回复流程一起折叠。
提示位于对应提问之后，状态更新和后台回写不改变它在该轮中的位置。展开后显示实际工具、HTTP 请求、回执与引用。

| 本轮状态 | 提示 |
| --- | --- |
| 有操作正在执行 | 🧠 Hindsight · 正在调用 |
| 操作已返回，且无失败 | 🧠 Hindsight · 已调用 |
| 操作已返回，其中有失败 | 🧠 Hindsight · 调用异常 |
| 回复结束，且未发生操作 | Hindsight · 本轮未调用（弱化） |

主动工具调用、自动读取、会话回写和项目同步任务提交均计入。工具内部 HTTP 不再添加一条通用工具活动；
其中的检索引用与写入回执仍保留各自的请求记录。异步写入和后台任务启动只显示「已提交」，不表示服务端已处理完成。
独立后台进程的内部处理进度不在此处追踪。

状态随会话保存，刷新后可恢复；晚到的后台结果仍属于触发它的那一轮。
安装前没有活动记录的历史轮次不显示「本轮未调用」。记录不包含工具参数、查询文本和记忆原文，
不进入模型上下文，也不增加 Hindsight 请求或轮询。路径识别与操作分类配置在根目录
`activity.config.json`，修改后重启 DSH。`requestPathPattern` 按请求路径识别 bank API，
默认支持 `/hindsight` 等反向代理前缀；识别不校验服务地址。

<details>
<summary>展开统计口径与请求记录说明</summary>

管理器的请求观测显示本次实际请求参数、HTTP 尝试、耗时和结果。recall 统计客户端收到的
可用记忆文本，pages 统计返回页面，reflect 显示合成文本字符数；这些数量不表示全库命中总量。
HTTP 404、真实空结果、请求失败和可观察到的请求取消分别展示。耗时对应单次 HTTP 尝试，
不代表官方内部完整检索、准备或降级流程。先失败再出现另一种检索时保留两次请求，
不将其拼成已确认的降级成功；没有请求证据的准备阶段取消或跳过原因无法判断。

宿主实际提交的消息单独显示；能按官方文本标记识别正文、目录时分别说明，
未知格式只确认消息已提交。提交消息不与某次 HTTP 响应强行配对，也不证明具体引用已被采用。
历史窗口缺少记录时保留未知。同一轮用户追加消息产生的多次检索各自保留，
鉴权重发等重复 HTTP 尝试也分别记录，不合并成未经观察的内部阶段。

</details>

## 请求观测、回写与召回来源

展开活动后，可以查看本轮召回返回的引用，以及会话回写或工具写入产生的回执。
点击引用读取当前事实、页面或来源文档；点击**查看处理状态**查询对应写入任务。
详情按需读取，关闭或切换时取消查询，无后台轮询。

**“已提交”只表示操作已提交；任务 `completed` 表示查询时该任务已完成。**
两者都不保证后续的归纳、页面更新已经完成，也不保证下一轮一定能召回。

<details>
<summary>展开观测方式、来源口径与详情连接配置</summary>

管理器通过 Cordis 生命周期和 Undici 公开诊断事件观察实际 HTTP 请求/响应，不修改官方插件、不替换 fetch。
每个请求在创建时固定会话、回合及步骤，后台晚到响应保持原归属。请求及响应正文仅临时解析，持久记录保存实际
目标、必要参数、结果量、任务 ID 与稳定引用，不保存 Token、用户查询或记忆全文。

回写响应的 operation_id/operation_ids 按实际 HTTP 批次记录。点击“查看处理状态”才查询对应任务，completed
只说明此任务在读取时完成，不保证所有归纳、页面更新完成或之后能召回。缺回执、失败及无效响应明确展示。
工具写入和会话回写按来源区分，工具内部请求不重复显示为普通工具活动。

recall 引用来自同次响应的有效非空结果；pages 来自实际页面搜索或读取，目录 tree 不算正文命中。
reflect 没有返回结构化来源时明确说明，不追加查询或修改原请求。点击稳定 ID 后，管理器直接 GET Hindsight
原生接口取得当前事实、页面或来源文档；当前内容不是本轮历史正文副本。

宿主实际提交的记忆消息单独记录，候选请求与提交消息分开显示，不宣称每条返回引用均进入上下文或被模型采用。
字符量来自实际提交消息，不是 HTTP 字节数或模型 token。已观察到请求但正文超出上限、解码失败或结构未知时，
记录相应错误；未知注入格式的正文/目录分量为 null。未经过受支持诊断事件的传输不在观测覆盖范围，
不能用没有活动记录证明没有网络请求。每次 HTTP 尝试独立展示，不猜测官方内部缓存或精确跳过原因。

详情只使用原记录的服务地址、bank 和 ID，从明确匹配的文件配置读取凭据。无法确定路径/bank 专属凭据时，
在根 manager.config.json 的 detailConnections 中显式绑定目标，例如
`{"apiUrl":"http://memory.internal:8888","bankId":"project-memory","apiToken":""}`。
凭据仅留在宿主。历史会话当前未加载时只展示已有记录，不为查详情启动 agent。关闭或切换详情取消查询，
没有后台轮询，不增加本轮自动检索计数，不向模型追加消息。

完整的原生接口、观测协议与验证边界见 [接口与观测说明](docs/hindsight-read-contracts.md)。

</details>

## 会话状态

会话标题的 Hindsight 按钮分别展示“文件中保存的配置”和“最近一次观察到的请求”。尚未观察到时明确说明。
原版官方没有公开完整的已加载配置缓存，管理器不会拿磁盘值冒充它。官方包路径只用于读取安装元数据，
不证明当前进程加载了该目录。页面打开、切换会话和手动刷新时读取一次，不轮询记忆服务。
官方包目录失效或 package.json 无法读取、解析时，接口在 `officialPackage` 中返回
`status: "unavailable"`、`packagePath` 和 `error`，会话状态面板显示原因；其他设置和观察信息仍正常返回，保存成功仍返回 `ok: true`。

## 配置与继承

| 配置文件 | 用途 |
| --- | --- |
| `~/.hindsight/coding-agent.json` | 官方配置；设置面板读写其中的 DSH 设置与工作区映射 |
| [`manager.config.json`](manager.config.json) | 管理器接口超时、详情连接、工作区解析与可选逐轮检索 |
| [`activity.config.json`](activity.config.json) | 活动路径识别、操作分类与正文观测上限 |

管理器参数集中在仓库根目录的 JSON 配置文件中；修改后重启 DSH，不通过环境变量注入。

面板读写 `~/.hindsight/coding-agent.json`。读取时由 `harnesses.dsh` 覆盖顶层同名字段，
保存时只提交实际修改项；没有修改的继承值不会被固定到 `harnesses.dsh`。
其他助手、`paths`、`banks`、Token 和未展示的字段保留。

| 区域 | 设置 |
| --- | --- |
| 连接与工作区 | 服务地址、工作区到 bank 的映射、启用范围 |
| 常用设置 | 官方自动召回方式、独立的自动会话回写；旧补丁频率字段只读展示 |
| 高级参数 | recall 检索预算、返回 token 预算、记忆类型、自动检索超时 |

<details>
<summary>展开继承、恢复与 recallOptions 的合并规则</summary>

每项显示配置来源；“恢复继承”在保存后删除相应 DSH 覆盖。
恢复连接会一起删除 DSH 的 `apiUrl / serverMode / apiPort`，保留 Token。
恢复召回方式会同时删除 `autoInject` 和旧别名 `autoReflect`。
清空工作区映射是显式的空映射；恢复映射继承才会重新采用顶层映射。
未填写完整或规范化后重复的映射会报告具体行，整次保存不写文件。

`recallOptions` 在官方配置层之间是**整组替换**。修改其中一个可见子项时，管理器保留当前
获胜原始对象中的 `tags`、`include` 等其他字段，再写入 DSH 层；“恢复召回选项继承”删除整个
DSH `recallOptions`。例如顶层是 `{"types":["world"],"budget":"high"}`，DSH 是
`{"max_tokens":1000}`，实际类型和预算来自客户端默认的 observation / low，而不是顶层。

</details>

已有 daemon 配置时，保存其他设置会保留 daemon 模式；将服务地址改为另一地址并保存时，
DSH 配置切换为 `self-hosted`，重启后使用新地址。
连接测试使用第一个已保存的工作区映射。库列表展示服务返回的一页，并说明已显示数量与总数。
这两个操作使用已保存的 DSH 默认连接，不应用具体工作区的 `paths`、`banks` 覆盖。
页面中的目录状态表示目录是否存在；记忆库的最终解析由官方插件负责。

## 自动召回与可选增强

### 官方自动召回

在设置面板中选择自动召回方式，交由原版官方插件执行：

| 方式 | 面板名称 | 作用 |
| --- | --- | --- |
| `none` | 关闭 | 关闭自动记忆正文检索与注入 |
| `recall` | 检索事实 | 检索已有记忆事实 |
| `pages` | 查找页面 | 检索记忆页面 |
| `reflect` | 推理合成 | 基于记忆生成综合回答 |

`none` 仅关闭自动正文，目录、工具和独立会话回写继续遵循官方设置。
`recallOptions` 作用于 recall 请求，预算不代表完整模型上下文上限。
旧 autoInjectEveryTurns 是历史补丁字段，原版不识别；面板只读展示旧值，允许显式恢复继承删除覆盖。

### 管理器逐轮检索（默认关闭）

如需按用户回合间隔检索记忆，在根目录 `manager.config.json` 中将 `autoRecall` 设置为：

```json
{
  "enabled": true,
  "mode": "recall",
  "everyTurns": 1,
  "timeoutMs": 7000,
  "recallOptions": { "types": ["observation", "world", "experience"], "budget": "low", "max_tokens": 2000 },
  "pageSearchLimit": 3,
  "reflectBudget": "low"
}
```

同时让当前工作区最终有效的官方 autoInject 显式为 none，核对该工作区匹配的路径与原始 bank 覆盖，再重启 DSH。
其他工作区的独立配置不影响此要求。

按本次加载后符合条件的用户回合计数，在第 1、1+N、1+2N 个回合检索，N 为 `everyTurns`。
同一回合的新追加消息（steering）可以再次召回，但不推进回合计数；相同输入和工具续步不重复检索。
计数保存在当前进程，重新加载管理器或重新创建 agent 后重新开始。模式支持 recall/pages/reflect，失败不自动切换模式。
目标来自该会话已经发生的真实 Hindsight 请求，不猜 bank；禁用或未启用范围的工作区、没有已观察目标时跳过。

<details>
<summary>展开工作区解析与逐轮检索的运行说明</summary>

工作区解析先使用 cwd；`resolveWorktrees` 默认启用，cwd 没有路径匹配时再检查主仓库根目录。
因此主仓库的 optInPaths、mapPathToBank 和 paths 可用于外置 worktree。原始 bank 按路径映射、
静态 bank 或动态模板正向解析，先应用 paths 覆盖，再应用 banks[原始 bank] 覆盖，最后取得 bank 别名。
根 manager.config.json 的 workspaceResolution 保存解析缺省值和模板上下文。
模板中的 `{project}`、`{gitProject}` 根据工作区取得；`{harness}` 使用已配置的 DSH 标识。
引用 `{user}` 或 `{channel}` 时，须明确填写 templateContext 中对应值并使其与官方运行上下文一致；
这两个字段初始为 null，管理器不从环境变量读取或自动同步它们。
官方继续提供工具、初始化、目录与回写；manager 仅检索和提交自身来源的正文，不发送 retain。
有目标但缺少明确连接、官方同一步仍在检索时，报告配置问题，不重复请求。取消后不提交 manager 正文。

这不复刻旧补丁的所有行为：没有官方私有缓存读取、官方工具取消改造或隐式 reflect 降级。
根 manager.config.json 管理接口超时、连接、自动增强等参数；activity.config.json 管理路径、分类和正文观测上限。
不增加环境变量入口。官方配置保存后请重启 DSH；同工作区新会话不一定重建官方缓存。

</details>

## 常见问题

| 问题 | 说明与处理方式 |
| --- | --- |
| 设置中没有 Hindsight 记忆面板 | 核对管理器已在当前使用的 profile 中安装并启用，重启 DSH 后刷新浏览器。 |
| 保存后，聊天仍在使用原来的配置 | 官方插件在运行时保留配置；保存后重启 DSH，同工作区仅新建会话不一定生效。 |
| 测试连接失败，或库列表不符合预期 | 确认 DSH 所在机器能访问 REST 根地址，地址不带 `/mcp`；需要认证时，核对官方配置中的 Token。两项操作使用已保存的 DSH 默认连接；连接测试使用第一个已保存映射，不应用工作区专属覆盖。 |
| 关闭自动召回后，仍看到 Hindsight 活动 | `autoInject: none` 关闭自动正文；目录、模型调用记忆工具和会话回写仍由各自配置控制。管理器逐轮检索也独立配置，默认关闭。 |
| 回写显示已提交，下一轮却没有召回 | 异步提交、服务端处理和后续召回是不同阶段。可通过回执查看任务状态；处理完成也不表示下一次检索一定命中。 |
| 引用详情提示连接不可用 | 在根目录 `manager.config.json` 的 `detailConnections` 中显式绑定原记录的服务地址、bank 与凭据，配置后重启 DSH。 |
| 当前会话状态尚未观察到请求 | 面板分别展示保存的配置与实际请求。开始对话并发生可观测的 Hindsight 请求后，才会显示请求记录。 |

## 升级与卸载

**当前版本为 0.7.2，只更新管理器，官方包保持原样。** 本版调整聊天活动行的标题字重、分隔点与状态文本布局。

### 从旧增强方案迁移

0.7.2 面向未修改的官方 0.8.8。若已经使用原版，仅更新管理器；若已安装本地增强包，需在实际部署时用原版包替换，
保留原有 coding-agent.json。当前代码修改不会替换任何正式安装。
仓库历史 runtime-patches 仅保留先前资料，不再随管理器分发，CI 不再给官方包打补丁。
此前 0.6.0 + 第 3 版增强包已撤回，以 manager-only 交付为准。

### 从 0.1.0 迁移

0.1.0 内置了修改过的 Hindsight 运行时；0.2.0 将记忆运行交回官方插件：

1. 在同一个 profile 安装并启用官方 `@vectorize-io/hindsight-coding-agents`。
2. 将管理器更新到当前 0.7.2。
3. 如果先前按旧版说明在 `cordis.patch.yml` 中设置了 `id: hindsight` 的 `disabled: true`，
   移除该禁用设置，或将其改为 `false`。
4. 重启 DSH 并刷新浏览器。

原有 `coding-agent.json` 和 Hindsight 服务端记忆库继续使用。管理器不修改官方运行时。

### 卸载

卸载管理器会移除设置面板与调用提示，官方记忆插件仍可独立使用：

```bash
dsh plugin --profile web remove dsh-hindsight-manager
```

## 开发与验证

本地开发使用独立的 `web-dev` profile，由 DSH 通过本地包链接直接加载本仓库。
先在 `development.config.json` 中设置开发 profile 名、已有官方插件的来源 profile 和模板。
默认分别为 `web-dev`、`web` 和 `web`；来源 profile 需要已经安装官方 Hindsight 插件。

首次准备时，在本仓库目录执行一次：

```bash
npm run dev:prepare
```

该命令创建新的开发 profile，将已有官方包复制到该 profile 的 `vendor`，保留其原始文件；来源 profile 应先准备未修改的官方包，
再离线链接官方副本和本仓库，并为管理器设置官方副本的元数据读取路径。开发 profile 名必须尚未使用。
`dsh-session` 声明为 peer/dev 依赖，开发运行时由 DSH 提供。

准备完成后，停止占用默认 Web 端口的实例，然后启动开发 profile 并刷新浏览器：

```bash
dsh --profile web-dev
```

修改 `client.js` 后由 Web 客户端热更新加载；修改 `index.js`、`activity.js`、`auto-recall.js`、`workspace-config.js` 或根目录 JSON 配置后，
重启开发实例即可。源码变更不需要重新安装插件或推送 Git。
`web-dev` 隔离插件安装和启用配置；Hindsight 服务、记忆库和 `coding-agent.json` 仍沿用当前配置。
原有安装版继续通过 `dsh --profile web` 启动。

安装 `package.json` 声明的 DSH 版本，并让 `dsh` 位于 PATH，然后执行：

```bash
npm run check
npm test
```

常规测试覆盖当前面板、增量保存、继承恢复、服务响应、Cordis 生命周期及独立安装包加载，
以及活动状态、并发会话、跨轮回写和历史重放，无需官方插件。
活动测试使用进程内 HTTP 传输，不监听端口。组合验收另行执行，必须提供未修改的官方 0.8.8 包：

```bash
npm run test:runtime -- /absolute/path/to/unmodified/hindsight-coding-agents
```

组合测试使用真实 DSH、原版官方插件、模拟模型及真实 Undici 字节传输；覆盖原生模式、请求引用、消息提交、
并发/跨轮回写、详情读取和被动观察前后行为对照，可选 manager 主动检索验证不双写。
回归还覆盖动态 bank 覆盖、主仓库 opt-in 对外置 worktree 的继承，以及 worker 强制超时后的证据保留。
临时测试副本不含会写用户目录的技能安装资产，不修改官方代码。缺少原版包路径时明确失败。
测试不向真实 Hindsight 写入内容，不构成真实模型效果对照。

## 开发端效果评测

根目录 `hindsight-evaluation.config.json` 定义评测运行环境、专用 bank、模型、固定任务和对照组。
先填写已有独立开发环境的实际路径和参数，再执行：

```bash
npm run eval:plan
npm run eval:run
```

`eval:plan` 只读取准备信息并列出缺项；不会访问模型或记忆服务。`eval:run` 使用实际安装的 DSH、原版官方插件
和模型服务，逐组启动独立进程并核对实际请求参数，保留每个任务的验收结果、耗时、召回记录和可获得的 usage。
当前评测执行器使用 Linux/Unix 进程组管理任务超时。
字符量与模型 token 分别报告，无法取得的指标留空。`autoInject:none` 组称为“关闭自动正文”，目录和工具的
实际行为仍需一起观察。

DSH profile 共用官方用户配置，不能仅靠另建 profile 隔离实验。评测应在预先准备的独立开发账户或等价环境中
使用其原生配置文件、专用 bank 和工作区副本；正常部署不执行评测命令。仓库配置中的环境、模型和任务尚待填写，
功能回归通过不代表已经完成真实模型效果对照。准备方法和结果含义见 [评测说明](docs/hindsight-evaluation.md)。

## 插件目录收录

插件类别为 `memory`，收录条目保存在
[moshangssh__dsh-hindsight-manager.yml](docs/awesome-dsh-plugin/moshangssh__dsh-hindsight-manager.yml)。
此文件是待提交条目，不代表已经提交或收录。

<details>
<summary>展开目录提交与打包说明</summary>

按 [awesome-dsh-plugin 贡献指南](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md)，
提交收录时，将条目文件复制到 **awesome-dsh-plugin 仓库**的 `data/plugins/`，PR 只添加这一份文件；
目录仓库的两个 README 由脚本生成。

本仓库的 `package.json` 已声明 `dsh.bundle` 和 Web 客户端，`cordis.patch.yml` 注册管理器；
宿主包 `@deepseek-ai/dsh-session` 使用与目标 DSH 版本一致的 peer 依赖，支持声明的预发布版本。
GitHub 仓库需设置 `dsh-plugin` topic，`package.json` 中的同名关键词不能替代它。

当前通过 GitHub 源码或本地打包安装，npm 发布不影响收录，`private: true` 不影响这两种安装方式。
条目未声明可选的 `tarball`、图标和截图。以后提供预构建下载时，使用对应版本的 GitHub Release `.tgz` 地址；
提供真实界面截图时，在根目录 `screenshots.json` 中按展示顺序列出 1–8 张仓库内图片的相对路径。

</details>

## 许可证

[MIT](LICENSE)。
