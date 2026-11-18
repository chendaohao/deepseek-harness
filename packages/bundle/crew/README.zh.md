---
description: "把指挥者与三个委派角色——worker、planner、reviewer——组合成 Agent 预设，每个角色解析自己的模型路由。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-crew

[English](README.md) | 中文

## 概述

把指挥者与三个委派角色组合成 Agent 预设：`crew` 是唯一由人选用的预设，它读需求、拆活、派活、核对交付；三个角色预设各由一个委派入口挂载，分别负责实施、出方案、做审核。三个委派行各自读取自己的模型路由命名空间，因此三个角色可以跑在三家不同的模型上。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

把本组合包加入 profile 的 `dsh.profile.bundles`，位置在 `@deepseek-ai/dsh-web-app` 之后：

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@deepseek-ai/dsh-crew"
      ]
    }
  }
}
```

新建会话时选择 `crew` 预设。它以 **Crew** 出现在预设列表里，排在随附预设之后。

| 预设 | 由人选用 | 角色 |
|---|---|---|
| `crew` | 是 | 指挥者：读需求、拆活、派活、核对交付、向用户汇报 |
| `crew-worker` | 否（`userSelectable: false`） | 执行者，持有完整的工作工具集 |
| `crew-planner` | 否（`userSelectable: false`） | 写方案，不改代码 |
| `crew-reviewer` | 否（`userSelectable: false`） | 给出 PASS 或 FAIL 并附证据，什么都不改 |

新建会话的预设选择器与预设页只显示 `crew`。三条角色声明供委派行挂载；在 `session.create` 里点名它们会被拒绝，而不是启动一个上面没有指挥者的角色子会话。

每条委派行读取自己的路由命名空间，因此三个角色可以跑在三个不同模型上；记录过组合的会话优先于该命名空间，没记录过的会话继续读它。这些命名空间由本 bundle 提供，所以只有选择了本 bundle 的 profile 才在「设置 > 模型」页显示编队路由块。在其中按工人、规划、审核三行分别设置；改动在该角色的下一次请求生效，续作与冷恢复一样生效。没有存过路由时，该行回退到它的 `agentOptions` 基线，工人行从 `DSH_CREW_PROVIDER`、`DSH_CREW_MODEL`、`DSH_CREW_EFFORT` 读取。

「设置 > 模型」页编辑的是**模型组合库**，不是正在运行的会话路由：先选一套组合，再选三个角色之一，然后编辑该角色的提供方、模型与思考等级。保存只写组合库，所以某个角色正在运行也照常能改。

新建 crew 会话时在预设旁选一套组合，这个选择记在该会话自己身上。会话还没开始首轮之前，再选一套组合会替换已记录的那套；首轮一旦开始，会话就保持已记录的路由。之后修改组合库，或另一个会话选了别的组合，都不会改变这个会话已记录的路由。委派失败时按角色单独修复：会话记录这次替换，并不再匹配它原本的组合。

会话头部的「换路」按钮打开实时模型目录，通过 `crewFormation/replaceRole` 只替换选中的角色。选择组合或换路时会检查确切模型与适配器当前鉴权状态，不发送推理请求；拒绝时保留已记录的路由。换路本身不会重试失败工作；完成后让指挥续作原子代理，它的新 turn 会读取替换后的路由。

终止性的额度或鉴权失败（包括创建子会话之前的拒绝）会记录失败角色、模型路由与结构化失败。该路由仍处于阻断状态时，指挥不能启动或续作该角色的任何子会话。换成不同路由，或在额度或鉴权窗口恢复后保存同一路由，才算显式授权恢复；只有等待恢复的角色可以保存没有变化的路由。没有记录任何组合的会话没有可替换的按角色路由，它唯一可用的恢复动作是通过 `crewFormation/confirmRoleRoute` 确认该角色自己的默认路由；该确认清除阻断但不写入路由，确认过程中之后又记录的失败会被拒绝而不是被清除。恢复动作本身仍不会重试失败工作。

每个角色 turn 都受 `crew-formation.budget` 的步数、时长、总 token 与重复失败限制。默认值依次为 300 步、60 分钟、5000 万 token（含缓存读写）、同一工具失败连续 6 次。「设置 > 子智能体」页可以编辑这四项。达到上限时追加 `crew/run-budget-exceeded`，并在继续工作前阻断或取消该 turn。正在运行的 turn 保留启动时的限额；保存的修改与手动续作从下一个 turn 开始使用新预算。

指挥者按混合判据触发 `planner`。用户点名要规划或设计，就派 planner；用户明确排除，就不派；两者都没有时，只有当一个尚未确定的设计选择回退成本很高——接口或模块归属存在竞争、架构方案实质不同、或需求之间冲突——才派 planner。派 planner 之前必须先给出事实包：带证据的已核实事实、假设、未知项、用户决定、目标指标与非目标。planner 出方案后交给 `reviewer`，没有方案 PASS 就不为这条已规划的路径派 worker。`planner` 工具描述只说明用途，触发规则只写在指挥者 persona 一处。

每个改过文件、合并过分支或执行过实施命令的批次，都必须经 reviewer 做交付审核，指挥者才能报告完成、push 或 publish；没有经过 planner 也不例外。审核绑定验收标准、最终 diff、实施报告与验证产物。用户要求的本地 checkpoint commit 可以在范围与验证核实后执行，但它不是最终交付；没有交付 PASS，指挥者不得 push、publish 或声称完成。

reviewer 的交付结果通过 `structured_output` 提交 verdict、报告路径以及所审核的 goal id 与 revision。完成判定发生在提交点——`GoalService.complete`，`update_goal` 与头部的 Remote 操作都经 `goal/pre-complete` 到达它——因此没有调用方能绕过，且监听者读到的状态就是随后那次持久化追加要写的状态。对有实施工作的活动目标，只在 reviewer PASS 晚于最近一次工人实施结算或指挥实施工具结果、且点名当前 goal id 与 revision 时接受完成；FAIL、缺少结构化 verdict、后续实施变化或目标编辑都会继续阻止完成。只要还有 Crew 角色子代理在运行，就拒绝完成，不必等它结算。角色的只读 Git 调用（`status`、`diff`、`log`，以及 `branch --list` 这类白名单查询）不算实施。崩溃后结局未知的 `crew_git` 写操作按可能已实施处理，因此更早的 PASS 不能把目标带向完成。

交付归因优先读取工人结算的 `attemptedToolNames`，其中包含已失败、被取消、结果未知或没有结果的写能力调用；没有该字段的历史通知回退到仅含成功结果的 `toolNames`。指挥的写能力工具结果都会使更早的 PASS 失效，除非结构化错误证明调用在派发前被拒绝：`INVALID_ARGS`、`TOOL_NOT_STARTED`、`ABORTED_BEFORE_DISPATCH`、`APPROVAL_REJECTED`、`APPROVAL_CANCELLED`、`APPROVAL_UNAVAILABLE` 或 `CREW_GIT_ARGUMENTS`。普通 Git 非零退出仍是成功的工具结果，因此也会使更早的 PASS 失效。

方案与审核按增量推进。planner 的第一版是完整方案；之后每一版都在开头加一个 `## Revision <n>` 段，逐行列出每条改动、它涉及的章节、以及迫使它出现的证据，未改动的章节逐字节保持不变。reviewer 先读这一段，然后只读它点名的章节，因此未改动的文档不会被整篇重读。把同一章节既写进增量又留在正文，会让两份内容逐渐漂移，并使后续每一轮重发的文本翻倍。

工人复用按同一个验收目标决定——一个可独立验收的可观察结果及其验收标准——不看阶段，不看目录，不看命令条数，也不看剩余预算。同一个未完成的验收目标内，指挥者用 `send_message` 续用原工人做实施、验证、修复、补证据、reviewer 返工，以及分别获得授权的 dry-run 与 execute；阶段变化绝不新开工人。只有独立目标、大部分无关或会误导的上下文、明确漂移、两次相同的失败恢复、交接完证据后仍不可续作的子会话、或用户批准的独立拆分，才新开工人。共享文件与编译串行只决定同一个工人内部的步骤顺序，不把一个目标拆成一命令一个工人；工人自验也不替代独立验收，dry-run 成功不构成 execute 授权。

结算通知本身不是一个 turn。只要还有别的角色在运行，指挥者回复该通知时不开启新工作——不新派活、不跑新命令、不重新规划——因为每条通知都会把整段对话重发给模型，而通知本身已经带着子会话的结论与报告路径。剩余结论在最后一个运行中的角色结算后、或用户开口时，从磁盘一次性读取；报告失败或漂移的通知仍走上文的结算路径。

Crew 的恢复、并发与交付按实时注册表、projection checkpoint、Session header 的顺序识别当前 `agentPreset`，包括切换到空白 preset 的情况。角色准入在首次读取子代理树之前预留调用。`crew-formation.concurrency.maxActiveChildren` 默认 4，按 Crew 会话统计活跃的 worker、planner、reviewer 子会话及正在创建的调用。`subagent/materialized` 把预留转移给已发布的子会话，该子会话一直保持活跃到 `subagent/end`；过期的树读取不能提前释放名额。达到上限后拒绝新角色。仅由结算通知开启的 turn 在仍有角色活跃时不能启动新角色；用户直接输入会解除这个通知限制。

没有独立工作可做时，指挥者报告尚未结算的角色并结束本轮，而不是反复调用 `wait_agent` 轮询。一次没有新输入的超时之后，Crew 守卫会拒绝再次等待，直到收到输入或 Agent 状态发生变化；角色状态不确定时可以调用一次 `list_agents`。结算通知与用户输入仍会正常唤醒会话。

恢复先读证据再派活。进程重启后，或结算消息没有收尾内容时，指挥者先调用 `list_agents`，读各子会话被指派的报告、改动文件与日志，盘点已记录的后台任务或要求原工人收集这些结果，然后才续作或替换。`inactive` 只表示当前没有 turn 在执行，不代表成功或失败；infrastructure `aborted` 的结果在证据确立之前保持 `unknown`；只有收尾消息缺失、而完整成功证据已在磁盘上时，绝不重跑该步。运行中的工人保持排他：用 `send_message` 引导它，不启动替代者，也不重复它的活动命令。已满足的验收项不再执行命令，报告缺失时由同一个工人补写；follow-up 不可能或两次相同的恢复尝试都失败时，指挥者先结算在跑的工作、收集产物与后台结果，再用已完成证据与剩余验收项启动至多一个替代工人。未知的写操作副作用会阻断重试与依赖它的工作，直到核对出目标状态；无法核实时按 unknown 上报。

工人负责留痕，因为续作时的工人与指挥者都依赖它：每条长命令或验证命令之前，把当前 milestone、确切命令、cwd 与日志路径写进被指派的报告，能取得时记下后台 job/process id；结算时补上 exit code 或明确的 `unknown`，以及产物路径；续作时先收集这些既有记录与后台结果。

工人把探测批量化。一个任务需要对同一个工具、CLI、端点或一组文件做多项彼此独立的探测时，把探测清单写成一个脚本或一个 shell 循环跑一次，把结果矩阵写进日志，再一次性读取其中一段；报告里写明探测条数与日志路径。每次请求都会重发整段对话，所以同一次探测用一条命令做完，成本只有拆成十条的一小部分。

续作的上下文压力不确定时，指挥者用确切续作内容调用 `crew_context`。工具把目标当前测得的压力加上续作提示词，与该目标实际模型路由的压缩阈值比较。默认在压缩阈值的 85% 处建议交接；在 `crew-commander-git` 行设置 `contextHandoffRatio` 可以调整。`continue` 允许发送，`handoff` 要求先取得简短交接再为同一目标启动替代工人，`recover` 表示旧工人不能再收消息。`unavailable` 表示无法作出压力判断，指挥者应从产物恢复或交接，而不是静默续作。查询只读，不返回任何 Session 正文。

自动压缩只是在工人上下文仍相关时的异常兜底，绝不能用来为新目标复用工人——交接报告并换新工人。运行预算按 turn 生效，从不构成复用理由，因此因预算停止或 quota/auth 终止失败的工人不会被自动续作，直到用户选择缩小任务、显式调整预算或更换路由；用户或祖先主动 abort 的工人则完全不会自动续作。

会话自己的路由由本 bundle 挂载的 formation 服务（`dsh-crew/formation`）记录，委派行在读取自己已存默认值之前先经 `subagentRouteSettings` 读它。这也是组合不需要为每个会话再开一个设置命名空间的原因：会话日志就是存储，冷恢复重放同一套路由，不必回查组合库。

指挥者没有通用 shell，也没有文件写入或编辑工具。所有实施动作都派给 `worker`，包括单文件补丁和单独一条测试命令。`crew_git` 支持只读操作 `status`、`diff`、`log`、`show`、`ls-files`、`rev-parse`、`rev-list` 与 `branch` 查询；写操作 `checkout`、`reset`、`restore`、`stash`、`clean`、`commit`、`push`、`rebase`、`merge`、`switch`、`fetch` 与创建分支默认需要用户批准。在 `crew-commander-git` 行设置 `requireWriteApproval: false`，或把它的 `DSH_CREW_GIT_REQUIRE_WRITE_APPROVAL` 环境输入设为 `false`，可授权写入而不再逐次审批；两种设置都不会绕过 Session 沙箱。参数是逐条校验选项白名单的字面 argv 值；`log` 与 `rev-list` 另接受 `-N` 形式的十进制提交数上限。计数用 `rev-list --count`，因为 `git log --count` 会被静默忽略；合并引入的改动量用 `log --numstat --first-parent`，因为单用 `--numstat` 对合并提交不输出任何数字行。每次调用都应用 Session 沙箱策略，禁用仓库钩子和文件系统监视器，拒绝打开编辑器，并且绝不调用 shell 或外部远程助手。

`branch` 只有两种可用形式。白名单查询（`--list`、`--all`、`--remotes`、`--show-current`、`--contains=`、`--merged=`、`--points-at=`、`--format=`、`--sort=`）是只读操作；`branch <新分支> [<起点>]` 在不切换 HEAD 的前提下创建 ref，且工具始终传入 `--no-track`，因此 `branch.autoSetupMerge` 与 remote-tracking 起点都无法追加 upstream 配置。删除、改名、复制、强制、改 upstream 与调用方自带的 track 开关都没有可用形式。

`fetch` 只接受一个命名 remote，别的都不接受：`fetch [--dry-run] [--prune | --no-prune] <remote>`。URL、路径、用户 refspec、额外选项，以及不符合 `[A-Za-z0-9][A-Za-z0-9_-]*` 的 remote 名一律拒绝。其余 argv 由工具自己构造——`--no-tags --no-prune-tags --no-write-fetch-head --no-auto-gc --upload-pack=git-upload-pack --refmap=`，再加唯一固定 refspec 写入 `refs/remotes/<remote>/*`——所以仓库配置无法把 ref 更新改向本地分支、删除 tag、写 `FETCH_HEAD`、触发自动维护或指定 upload-pack 程序。所有 `fetch` 都按写操作处理，`--dry-run` 也不例外；它的 transport 与凭据助手仍按已批准的写操作对待。

只读操作另外拒绝仓库自身配置能够执行的任何程序。读取开始前，工具先列出在该仓库生效的 Git 配置键，通过 Git 的环境键值槽位，把其中的程序键——内容过滤器、合并驱动器、diff 助手、签名程序、编辑器、传输命令、凭据助手——仅对本次调用覆盖为空串。分离的键值槽位能保留含 `=` 的子节名。读取会禁用 `log.showSignature`，把仓库的 `format.pretty` 替换为 `medium`，拒绝 `--format=` 中的 `%G…` 签名占位符，并清除继承的 Git 追踪输出目标。如果完整键列表超过 `maxOutputBytes`，读取会报 `CREW_GIT_CONFIG_UNREADABLE`，而不是使用不完整的覆盖继续执行。配置、index 及其时间戳都不被写入；读取显示的是被过滤文件的存储字节（Git LFS 指针），而非还原后的内容。写操作保留仓库的过滤器与合并驱动器，因为提交和检出依赖它们；默认启用逐次审批时，用户对写操作的批准就是把这一后果摆在面前。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部——点击展开</summary>

本包通过 [cordis.patch.yml](cordis.patch.yml) 组合各角色，该文件由 `dsh.bundle.patch` 声明；Host 模块同时导出只供指挥者使用的 `crew_git` 与 `crew_context` 工具。这一层插入三条 `subagent-*-route-settings` 行、一条 `subagent-route-presets` 行与四条 `@deepseek-ai/dsh-agent-preset` 声明，因此依赖 `dsh-web-app` 组合出的 host 面：Agent 预设注册表与 `subagentRouteSettings` 注册表。路由行放在这里而不是 `dsh-web-app`，所以没有选择编队 bundle 的 web 部署不提供任何编队路由命名空间，模型页也不显示编队路由块；命名空间没有对应的行提供服务时，它的委派行会拒绝加载，而不是悄悄路由到另一个角色。预设行提供选择器编辑的组合库。创建会话时把选中的组合传给 `crewFormation/selectRoutes`，由它把完整路由记录在该会话上；各角色的解析器通过 `subagentRouteSettings` 读取这条记录，只有没有记录的会话才回退到角色路由设置命名空间。

每个角色预设只由它自己的委派行挂载。指挥者的 `delegation` 组里有三条 `tool-subagent` 行；`maxDepth: 1` 把链限制在指挥者下一层。`tool-subagent` 自 2026-10-09 起不再接受 `persona` / `toolFilter` 配置，因此角色的人格与工具只来自它 `agentPreset` 指定的预设。

</details>

<a id="model-experience"></a>
## 模型体验

### 指挥者与角色的工具目录

#### 模型看到什么

指挥者看到三个带角色专用说明的委派工具——`worker`、`planner`、`reviewer`——以及控制行提供的 `send_message`、`list_agents`、`interrupt_agent`，另有只读的 `crew_context` 上下文压力查询。它保留读取、搜索与 `crew_git`，但没有通用 shell 或文件写入工具。每个角色子会话看到自己预设的工具集，同样经过 `preset-tool-mask` 收窄，以及一段写明边界的 persona：规划者写方案、审核者判方案，两者都不声称自己改代码。审核者的目录里根本没有文件编辑器和任务板写入工具，因此「除报告之外不写文件」是组合本身的性质，而不是要模型自觉遵守的请求。planner 的工具描述只说明该角色产出什么；值不值得花一轮 planner 由指挥者 persona 的一条条款决定。

#### Token 影响

指挥者的 persona 是本组合包里最大的固定开销，它承载了工具定义无法强制的协作规则。`crew_context` 的 schema 增加少量固定声明开销；每次显式查询只返回 token 计数，不把目标 Session 正文添入上下文。角色子会话各自加载自己的预设，不为其他角色的工具付费。

#### KV Cache 影响

角色子会话的工具目录由它的预设固定，因此同一个子会话内的重复请求保持稳定前缀。结算后重新派活会新建子会话，前缀随之重建。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **这些规则是提示词约束，不是运行时强制。** 混合 planner 触发、事实包、按验收目标复用、续作前的上下文决策、重启后的恢复顺序、工人的证据留痕、压缩选择以及方案 PASS 与交付 PASS 的措辞都写在指挥者与工人的 persona 和工具描述里。指挥者仍然可以跳过规划轮次、跨目标复用工人、不读报告就派活、在证据已存在时重跑、或在没有交付 PASS 时声称完成。这里没有恢复调度器或工人池；除空等之外，重复命令也不会被拒绝。
- **上下文检查仅作建议，且只支持实时工人。** 冷目标、不支持压力读取的后端、缺失路由或模型窗口都会返回 `unavailable`；只有同一树内的本地 agent 能提供测量。检查不会预留下一次请求容量，也不会停止工作，因此后续提示词与工具输出仍可能越过压缩阈值。
- **`crew_git` 的新增能力没有越出已批准的写模型。** `rev-list` 与 `branch` 查询是只读操作；每次 `fetch` 与创建分支都是写操作，部署可以逐次审批，因此把 `requireWriteApproval` 设为 `false` 的部署会获得无人值守的 fetch 与建分支能力。`fetch` 保证本地分支、tag、`FETCH_HEAD`、自动维护与 upload-pack 程序都不被改动；它不承诺 `.git` 其余部分不变，因为 fetch 本身会写对象库与目标 remote-tracking ref。它的 transport 与凭据助手仍按已批准的写操作运行。
- **三个角色是并列的，不是方案门禁。** 指挥者可以跳过规划或审核，直接派 worker。方案 PASS 绑定、方案变化后的摘要失效与证据清单仍属于另一份交付。交付验收会拦截目标完成的提交点，`update_goal` 与 Remote 的完成操作都经过它，但不评审报告内容，也不能证明一段自然语言完成声明准确。
- **角色边界使用不同机制。** 指挥者的预设没有通用 shell 与文件写入行，因此不能直接实施。每个角色预设还以 `preset-tool-mask` 开头，在该预设作用域上调用 `tools.restrict()`，把继承来的全局工具收窄到声明保留的名字。掩码是派生而非硬编码的，所以部署多挂一个插件时也会被一并收窄。规划者与审核者仍保留 shell 行以支持其读取和报告流程；它们的 persona 仍禁止实施与长命令。
- **角色预设声明为不可选，而不是被隐藏。** 每个角色带 `userSelectable: false`，所以新建会话的预设选择器与预设页只提供 `crew`；`session.create` 点名某个角色会被以 `agent-preset/invalid` 拒绝。这个标记是名册上的事实，不是注册表策略：内部挂载按 id 点名预设，从不读它。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>供维护者使用的工作上下文——点击展开</summary>

无。

</details>
