# Agent Weave 会话交接

更新：2026-12-01（Asia/Seoul）。实现基线：main，`7dc7a07`。上一份交接停在 `4630838`（W37）；本次会话新增 18 个提交，见 `git log --oneline 4630838..7dc7a07`。

**一句话现状：** 主人在原生界面里为一个任务「准备 → 邀请连接 → 批准并执行一次」的完整产品路径已经接通，用合成宿主验证通过；同一条后端路径在固定的新 Codex 上真实跑通过一次（W38）。**还没有通过原生界面对真实 Codex 运行过**，这是下一步，需要用户单独授权。

**接手先读：** 第 1 节边界、第 3 节下一步；第 5 节是可复制的命令和代码地图。用户要求用**中文**沟通，界面以**用户体验优先**、少文字。

## 1. 从哪里接手

Agent Weave（界面名 Team）是独立原生 Windows 多 Agent 协作工作台。保留 Codex、Claude Desktop、DeepSeek Harness 原客户端身份，不用浏览器壳、SDK 或通用模型 API 替代。范围到管家之前；[管家方案](plan/11-coordinator-agent.md)已确认，不实施。

- **交付工作区：D:\Users\1\Desktop\team**，分支 main，可普通推送到 Noe1120/agent-weave，不 force。先跑 `git status --short --branch` 和 `git log -1 --oneline`；有新提交以新为准。
- **阅读顺序：** [AGENTS.md](AGENTS.md) → [README](README.md)（已改为简洁概览）→ [plan/README.md](plan/README.md) → [W40 规格](plan/W40-CONNECTION-UI-SPEC.md)。逐阶段详细记录移到了 [docs/PROGRESS.md](docs/PROGRESS.md)。

### 本次会话用户给出的长期指示

- 用中文沟通；普通可逆开发直接推进，不要中途停下汇报，「你可以自行决定」。只有真实启动客户端、临时复用凭据、外发数据或计费时，才说明具体版本、路由、范围、软阈值和失败处理，取得这一次的新授权。
- 界面：用户体验优先，去掉标语和说明文字，靠布局表达；保留表单标签、可访问名称和不可逆操作的后果提示。参考过一张聊天客户端截图（三栏）和本机安装的 Orca 的样式（中性灰白、颜色只表达状态）。
- 上传 GitHub 时 README 保持简洁：目标、能用什么、验证了什么、正在做、还要做。
- 用户已选 W40 的 **方案 1**：桌面服务可以按主人点击为一个任务准备受信执行环境（这改变了旧交接里「日常服务不默认注册真实启动器」的边界，已获用户同意）。

## 2. 现在可以依赖什么

| 阶段 | 已交付及证据边界 |
| --- | --- |
| W03–W37 | 见旧版本交接（`git show 4630838:HANDOFF.md`）和 [docs/PROGRESS.md](docs/PROGRESS.md)。要点：W33 真实 Codex 验收（旧固定版本，许可已消耗）；W34–W36 主人单任务授权；W37 原生发布预检。 |
| W38 主人路径接通 | 批准后首次 approved-turn 才签发一次只读任务 grant，交给服务内回环入口，桥只持入口令牌。**真实运行一次通过**：用户授权固定新 Codex（`codex.exe` SHA-256 `6c5bb28f…835a7e`，版本号读不出，标签 `unlabeled-1cb21d4ee104a51c`）、CC Switch `custom` 路由、`gpt-6.1-sol`；11/11 检查，19,064 tokens，金额未知，无重试，许可已消耗（`.runtime/w38/authorization-used.json`）。[记录](plan/W38-OWNER-CODEX-TASK-PATH.md) · [脱敏报告](evidence/codex-relay-lifecycle/owner-path-real-task.json) |
| W39 DSH 单任务传输 | `runDshTask`：一个新会话挂平台只读桥、一次固定指令、只批准一次 `task_get`、先 cancel 再 close、不重试。只用合成 ACP 宿主验过；本机 DSH 与 W11/W12 固定值一致（`D:\deepseek`）。**未接入主人授权入口，未真实运行。** [记录](plan/W39-DSH-TASK-SESSION.md) |
| W40 原生界面 | 见下一小节。[规格与实施记录](plan/W40-CONNECTION-UI-SPEC.md) |

### W40：原生界面现状

- **布局：** 三栏（窄栏切换对话/任务；项目列表带彩色首字方块、最后一条消息和时间；右侧对话或任务）。中性灰白配色，橙色=需要主人处理，绿色=完成/已连接，蓝色=收件人。
- **对话：** 右对齐气泡，定向消息白底描边并标「仅 某成员」；超过 30 分钟才显示一次时间；一串未投递消息末尾标「未投递」。Enter 保存，Shift+Enter 换行（输入法选字时 Enter 只上屏）。Ctrl+F 展开查找，Esc 收起。
- **项目：** 新建、改名和改描述（后端新增 `update_project`，带版本检查）；缺成员或缺任务时标题下出现一行提示和一个直达按钮。
- **成员窗口：** 每个成员显示真实连接登记状态（未邀请、已邀请待兑换、已登记未在线、已过期、已撤销、需重新邀请；「已登记」从不显示成在线）；底部列出本机已固定客户端及其哈希核对结果。
- **任务：** 「进行中 / 已归档」切换；显示负责人和最近一次执行回执（已批准等待执行、已完成及用量、用量未记录、状态未知等）。
- **执行（方案 1）：** 任务工具栏「执行…」打开执行窗口，三步都要主人点击：
  1. **准备**：检查负责人是启用中的 Codex 成员、本机 Codex 已固定且一致；在服务自己的库里登记只覆盖该任务的控制身份；打开受信装配（回环读取入口）。**不启动客户端。**
  2. **邀请连接**：用装配的配置指纹邀请并由平台为自有实例兑换；凭据不离开服务进程。
  3. **批准并执行一次**：写入主人批准，受控启动并发一次固定只读回合。启动前先标记已用，失败不重试。按钮上方常驻费用与不重试提示。
  「释放」关闭装配并撤销本次身份；服务关闭时先关客户端再关库。

### 新增的服务接口（都需主人会话；写操作还要 Origin + CSRF）

| 接口 | 作用 |
| --- | --- |
| `GET /v1/console/projects` | 新增 `last_message`、`last_activity_at`，按最近活动排序 |
| `update_project` 命令 | 改名/描述，`expected_revision` 冲突零写入 |
| `GET /v1/console/clients` | 读数据库同目录 `clients.json`，逐个核对安装哈希；只返回哈希前 8 位，零写入 |
| `GET /v1/console/projects/{p}/task-authorizations` | 该项目全部批准及回执，倒序，零写入 |
| `GET /v1/console/execution`，`POST …/execution/{prepare,invite,run,release}` | 方案 1 执行通道（[desktop-execution.ts](packages/service/src/desktop-execution.ts)） |

`clients.json` 只允许身份信息：`target`、`client_version`、`installation_root`、`files[{path,sha256}]`，可选 `route`（仅回环）、`model`、`provider_id`。出现令牌、凭据路径、命令行等任何其他字段，整份文件被拒。

### 测试基线（本次交接已实跑）

- `npm run verify`：**740/740**，0 失败、0 跳过。原生：**18/18**。设计校验、P0 13 项通过。
- 编译走查（第 5 节 A 的四条）全部通过，见下文输出摘要。
- **正式产品验收：190 AT＋60 CA 全部 NOT_RUN。** 真实窗口点击验收未做（一次全屏截图曾带进用户浏览器内容，已删除；之后只用离屏渲染核对界面）。

## 3. 下一会话先做什么

### 首选：通过原生界面对真实 Codex 运行一次

代码已就绪，缺两样只有用户能给的东西：

1. **`clients.json`**：放在要用的数据库同目录。默认库在 `%LOCALAPPDATA%\Team\core.sqlite`（已存在，schema 4，用户在用）；也可以用新的测试库 `Team.exe --data <绝对路径>`。内容示例（值需当次只读核实，不要照抄）：

   ~~~json
   { "version": 1, "clients": [ {
     "target": "codex",
     "client_version": "unlabeled-1cb21d4ee104a51c",
     "installation_root": "C:\\Users\\1\\AppData\\Local\\OpenAI\\Codex\\bin\\1cb21d4ee104a51c",
     "files": [ { "path": "codex.exe", "sha256": "<当次 Get-FileHash 结果>" } ],
     "route": "http://127.0.0.1:15721/v1",
     "model": "gpt-6.1-sol",
     "provider_id": "custom"
   } ] }
   ~~~

2. **这一次运行的授权**：一个实例、一个回合、固定版本与路由、`gpt-6.1-sol`、软阈值 30,000 tokens、金额未知、失败不重试、不碰原实例和历史。授权前先只读核对：`codex.exe` 哈希、`%USERPROFILE%\.codex\config.toml` 中的 provider/model/base_url（不打印令牌）。二进制或路由若已变，报告差异，不替用户换配置。

运行时由用户（或获窗口授权后的开发者）在界面上依次点：执行… → 准备 → 邀请连接 → 批准并执行一次。通过标准与 W38 相同：消费一次批准、桥只读任务一次、原生回复匹配、进度查询零写入、第二次执行被拒、回执记录正常退出、临时凭据清除、原实例和源配置不变。**不能把 W38 的脚本结果当成界面运行的结果。**

注意：界面运行的报告目前只有界面回执（不含 W38 脚本那样的进程清单和凭据扫描）。若要同等证据，需要在运行前后另做只读核对，或给执行通道补一份脱敏报告输出。

### 其次（都可直接开发，无需授权）

- **DSH 接入主人授权入口**：把 W39 的 `runDshTask` 接成与 Codex 同形的受信装配和执行通道。DSH 的指纹只由固定安装决定，可从清单重算。真实运行需要先决定 DeepSeek API key 来源（用户环境未设 `DEEPSEEK_API_KEY`，不要读取 `C:\Users\1\.dsh\.credentials.yaml`）。
- **执行通道的脱敏报告**：仿 `tests/owner-codex-task-live.mjs`，在 release 时写一份只含计数、布尔和摘要的报告。
- **界面小项**：成员窗口里「邀请连接 / 撤销连接」按钮（目前邀请只在执行窗口内由平台自有实例完成）；任务回执点开看详情。

## 4. 其余工作与边界

- Claude Desktop / DSH 长期连接管理、附着已有桌面会话（新建独立 thread 不等于附着；断开附着不杀用户进程）。
- Windows 强制隔离暂缓；进程退出、Job 清空、临时 home 都不是隔离证明。
- 正式签名安装与升级、离机灾备仍未做。源码 schema 4；**旧 0.3.0 包是 schema 2，不要用它打开已升级的库**（默认库已是 schema 4）。新包在 `artifacts/Team-0.3.1-ui-win-x64`，与源码一致（schema 4），不覆盖旧包。
- 真实窗口点击验收：需要用户允许「只截取 Team 窗口、只在其中点击」。**不要再用全屏截图**——会带进用户其他窗口的内容。
- 管家不构建；250 项产品验收逐项据实登记。

## 5. 给下一位开发者：第一天的操作手册

### A. 环境与可复现的基线

本机：Node 24.14.0（`D:/新建文件夹`）、Git 2.55.0、.NET SDK 10.0.404（仓库 `.tools/dotnet`，系统未装 .NET 10，必须用这个）、Python `D:/UAV/conda/python.exe`。

~~~powershell
Set-Location -LiteralPath 'D:/Users/1/Desktop/team'
$env:PATH = 'D:/新建文件夹;D:/PiData/apps/Git/cmd;' + $env:PATH
$env:TEAM_TEST_NODE = (Get-Command node.exe).Source
$env:BROKER_GIT = (Get-Command git.exe).Source
git status --short --branch; git log -1 --oneline
npm.cmd run build
node tests/runtime-walkthrough.mjs --owner-task      # 主人授权 HTTP 走查
node tests/owner-codex-task-walkthrough.mjs          # W38 主人路径（relay 夹具）
node tests/desktop-execution-walkthrough.mjs         # 方案 1 桌面执行通道
node tests/codex-relay-preflight.mjs                 # 禁止启动预检
~~~

**本次交接已实跑上面四条**：`owner_single_task=true`、`read_mutations=0`、`native_clients_started=0`；W38 走查 `task_reads=1`、`exit_observed=true`；桌面执行 `launches_after_prepare=0`、`launches=1`、`task_reads=1`、`read_mutations=0`；预检 `compiled_launcher_preflight=PASS`、`client_processes_started=0`。

全量与原生：`npm.cmd run verify`；`npm.cmd run test:native`；`npm.cmd run test:codex:owner:walkthrough`（单独命令：其中两个脚本测试各起完整服务，放进并行的 `npm test` 曾挤超时一个 runner 测试）。

### B. 代码地图（本次新增或改动的重点）

| 文件 | 作用 |
| --- | --- |
| [desktop-execution.ts](packages/service/src/desktop-execution.ts) | 方案 1 执行通道：准备/邀请/执行/释放，一次只一个任务 |
| [owner-codex-task.ts](packages/service/src/owner-codex-task.ts)、[owner-task-read.ts](packages/service/src/owner-task-read.ts)、[task-read-gate.ts](packages/service/src/task-read-gate.ts) | W38 受信装配、只读 grant 签发、回环读取入口 |
| [pinned-clients.ts](packages/service/src/pinned-clients.ts) | `clients.json` 白名单解析与安装哈希核对 |
| [dsh-task-session.ts](packages/service/src/dsh-task-session.ts) | W39 DSH 单任务会话传输 |
| [desktop-entry.ts](packages/service/src/desktop-entry.ts) | 桌面服务入口：注册清单与执行通道，关闭时先关客户端 |
| [ExecutionWindow.cs](packages/desktop/ExecutionWindow.cs)、[MainWindow](packages/desktop/MainWindow.xaml)、[MembersWindow](packages/desktop/MembersWindow.xaml) | 原生界面 |
| [Models.cs](packages/desktop/Core/Models.cs) | 回执、连接状态、执行步骤的显示逻辑（原生测试覆盖） |
| [tests/owner-codex-task-live.mjs](tests/owner-codex-task-live.mjs) | W38 单次真实验收脚本（已用过一次；同一输出目录拒绝复用） |

### C. 容易踩的坑

- **Codex 指纹不能预先算。** relay 启动器指纹包含桥配置，桥配置里有每次装配随机生成的端口和入口令牌。邀请和批准必须用已打开装配报告的指纹（这正是方案 1 的原因）。不要在界面或清单里另算指纹，也不要让用户手填。
- **界面预览只能离屏渲染。** 工具在 `D:\claude-home\outputs\cli-workspace\team-ui-preview`（未提交），用 `.tools/dotnet/dotnet.exe bin/Preview.dll <输出目录>` 运行，用示例数据渲染真实 XAML。它不是运行中的应用，不能当点击验收。
- **写死数量的测试。** `tests/artifacts.test.ts` 断言 OpenAPI 路径数（现为 31）和命令种数（10）。新增接口或命令时要同步，并顺手断言新接口的鉴权。
- **改 plan/contracts 后**要跑 `npm.cmd run generate` 和设计工具 `--refresh-combined --write-report --refresh-manifest`，否则设计校验报清单不符。
- **README 有两份。** 根 README 是简洁概览；详细阶段记录在 `docs/PROGRESS.md`（相对链接已加 `../`）。`packages/desktop/README.md` 会作为《使用说明》打进包里。
- **打包。** 本机 Node 目录没有 LICENSE，构建脚本会去 GitHub 下载。用 `D:/claude-home/temp/node-24.14.0-licensed/node.exe`（与原 node.exe 哈希相同，旁边放了从旧包复制的 LICENSE）：`powershell -NoProfile -File scripts/build-native.ps1 -Node <该路径> -Output artifacts/Team-0.3.1-ui-win-x64`。该临时目录可能被清理，必要时按同样方法重建。

### D. 哪些事直接做，哪些必须停

- **直接做：** 读代码、在 D 盘开发、合成测试、编译走查、离屏渲染、更新 README 与 plan、扫描后普通推送、打新便携包到新目录。
- **必须先取得用户的这一次授权：** 真实启动任何原客户端、临时复用凭据、通过路由外发、计费回合、截取或点击用户桌面窗口。用户授权和产品内的主人批准是两道门，缺一不可。
- **不要：** 读原客户端历史或私有凭据文件；动用户已有实例；用旧 0.3.0 包打开默认库；覆盖旧包；force push。

### E. 交付格式

- 代码变更后：`npm.cmd run verify`、原生改动再跑 `npm.cmd run test:native`、改动执行路径再跑 `npm.cmd run test:codex:owner:walkthrough`。
- 暂存后跑 `node scripts/scan-staged.mjs` 与 `git diff --cached --check`；推送后 `git ls-remote origin refs/heads/main` 对照。
- 提交信息结尾：`Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。
- 汇报用中文，先说结果；工程测试、合成走查、真实客户端证据、产品验收分开写；金额无可靠来源写 UNKNOWN。
