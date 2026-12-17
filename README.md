# Team

一个独立的原生 Windows 桌面工作台，让你在一个界面里组织 Codex、Claude Desktop 和 DeepSeek Harness 这几个原客户端协作完成项目：建项目、登记成员、发消息、写任务，并在你明确批准后，让指定成员只读执行一个指定任务，最后看到执行回执。

原则：保留每个客户端的原有身份，不用通用模型 API 冒充；所有执行都要主人先批准，失败不自动重试；查看进度不会触发任何执行。

## 现在能用的

- **原生桌面应用**（WPF，不是浏览器壳）。三栏布局：左侧切换对话和任务，中间是项目列表（显示最近一条消息），右侧是对话或任务。
- 项目新建、改名；成员登记、编辑、停用，成员窗口显示每个成员的连接登记状态，可邀请、重新邀请或撤销连接，并核对本机固定安装。
- 公开或定向消息、历史分页、查找；还没发给 Agent 的消息会标「未投递」。
- 任务草稿：新建、编辑、归档和恢复，显示负责人；有过执行批准的任务会显示最近一次的回执（已批准等待执行、已完成及用量、状态未知等）。
- 在任务上打开「执行…」，依次点击「准备」「邀请连接」「批准并执行一次」。批准前可核对客户端版本、模型、路由和费用提示。关闭执行窗口后，可以继续准备另一项任务，也可以重新打开原任务查看进度。
- 版本冲突时不覆盖、保留输入；提交结果不确定时用同一操作重试，不会重复新增。

## 执行架构（W41）

Team 采用模块化单体架构。WPF 窗口通过本机 HTTP 调用 TypeScript 服务，服务负责执行队列和客户端生命周期，SQLite（schema 4）保存执行状态、授权和回执。桌面版默认同时运行 **1 项**，不同任务可以先后准备并独立批准。

```mermaid
flowchart LR
    UI[WPF 任务窗口] -->|按任务查进度，按实例操作| E[桌面执行服务]
    E -->|主人逐项批准| Q[后台队列]
    Q -->|调度前复核| C[Codex 适配器]
    Q -->|调度前复核| D[DSH 适配器]
    C --> G[单次任务读取入口]
    D --> G
    E <--> DB[(SQLite 执行记录与回执)]
```

- **任务与执行实例**　每次准备生成独立的 `runtime_id`、授权范围和临时连接。草稿归档、内容修改、负责人或成员版本变化，都会使旧准备失效。可以从原任务打开窗口释放旧实例，再按新版本准备。成员窗口手动发出的邀请单独管理。
- **后台执行**　批准请求返回排队或运行状态。队列按批准顺序选择成员空闲的任务，同一成员串行执行。受信服务构造参数 `concurrency` 支持 1–8 个执行位。单次批准有效期为 4 分钟，排队也计时。过期、撤销或任务变更后结束等待。
- **查看进度**　窗口按 `task_id` 查询，在排队或运行时用 `since=运行实例ID:阶段` 等待状态变化，每次最多等待 5 秒。项目列表按任务读取最新回执，历次批准与执行结果保留。完成需要同时核对回合、退出、一次任务读取和回复匹配。
- **释放与恢复**　排队时点击「释放」会取消这次批准。服务收回该实例的授权和临时登记，把脱敏报告写入数据库同目录下的 `execution/<runtime_id>/release-report.json`，未观测到的结果记为 `UNKNOWN`。服务重启会回收中断的授权。缺少退出证据的运行标记为未知，相关任务和成员需先核实，重启不会重放批准。

执行调度、持久化和窗口交互分别位于 [desktop-execution.ts](packages/service/src/desktop-execution.ts)、[desktop-attempt.ts](packages/service/src/desktop-attempt.ts) 和 [ExecutionWindow.cs](packages/desktop/ExecutionWindow.cs)。详见 [W41 设计](plan/W41-EXECUTION-ENGINE.md)。

## 已经验证的

| 类别 | 结果 |
| --- | --- |
| 自动测试 | 服务端 752/752、原生 18/18、界面静态检查 2/2 通过。编译后的桌面执行流程已用合成宿主走通 |
| Codex | W38 脚本曾在固定版本上完成一次真实任务（19,064 tokens）。W41 桌面执行路径使用合成宿主验证 |
| Claude Desktop | 一次真实只读任务往返通过 |
| DeepSeek Harness | 真实初始化和独立会话通过；从主人批准到任务读取和释放，已用合成 ACP 宿主验证 |

DSH 走查由测试代码提供合成 ACP 宿主。便携版连接真实 DSH 仍需配置受信宿主。原生窗口的真实 Codex 单次验收需要当次授权。

## 还需要做

- 原生窗口首次真实 Codex 验收，以及 DeepSeek Harness 的真实模型任务验收。
- 各客户端的长期连接管理，以及附着到已有桌面会话。
- Windows 强制隔离（暂缓）、正式签名安装与升级、离机灾备。
- 在运行中的应用里做实际点击验收；250 项产品验收用例尚未执行。
- 管家 Agent 方案已确认，暂不构建。

## 运行

本机已有 W41 便携包时，打开 `artifacts\Team-w41-engine-win-x64\Team.exe`。试用时用 `--data <新数据库的绝对路径>` 指定独立测试库。旧版 0.3.0 便携包使用 schema 2，请用匹配 schema 4 的版本打开当前数据库。

从源码验证（需要 Node 24.14.0、Git 和仓库固定的 .NET SDK）：

```powershell
$env:TEAM_TEST_NODE = (Get-Command node).Source
$env:BROKER_GIT = (Get-Command git).Source
npm ci --ignore-scripts
npm run bootstrap:native
npm run verify
npm run test:native
npm run test:codex:owner:walkthrough
node tests/codex-relay-preflight.mjs
```

## 文档

- [开发进度记录](docs/PROGRESS.md)：每个阶段做了什么、怎么验证、还缺什么。
- [设计与阶段计划](plan/README.md)：唯一的设计维护目录。
- [协作规则](AGENTS.md)、[接入教程](connect.md)、[交接手册](HANDOFF.md)。
