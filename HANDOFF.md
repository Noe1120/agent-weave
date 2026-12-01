# Agent Weave 会话交接

更新：2026-12-01（Asia/Seoul）。实现基线：main，f71db9e。**最新完成 W37；下一项是验证真实 Codex 能否从新的主人授权入口完成一次只读任务。** 正式签名不阻塞开发，现在不需要用户提供姓名、证件或密钥。

**Claude 首次接手：** 先读第 1–3 节了解边界；第 5 节是可执行的 PowerShell 起步命令、代码地图、授权模板和交付检查表。

## 1. 从哪里接手

Agent Weave 是独立原生 Windows 多 Agent 协作工作台。保留 Codex、Claude Desktop、DeepSeek Harness 原客户端身份，不用浏览器壳、SDK 或通用模型 API 替代。后端先行，原生 WPF 界面最后设计。范围到管家之前；[管家方案](plan/11-coordinator-agent.md)已确认，不实施模型编排或自动派工。

- **交付工作区：D:\Users\1\Desktop\team**，分支 main。聊天默认 cwd 可能仍指向 C 盘旧 linked worktree。先在 D 盘运行 `git status --short --branch` 和 `git log -1 --oneline`；如有新提交，以新证据为准，不重置或覆盖。可向 Noe1120/agent-weave 普通推送，不 force。
- **阅读顺序：** [持续工作规则](AGENTS.md) → [项目交接背景](plan/项目交接说明.md) → [设计索引](plan/README.md) → [近期进度](README.md)顶部及下列阶段记录。plan/ 是唯一设计维护目录；[Prompt.md](Prompt.md)是最初要求，[connect.md](connect.md)是接入教程。旧文档里“下一步做 W16”是历史记录。

## 2. 现在可以依赖什么

| 阶段 | 已交付及证据边界 |
| --- | --- |
| W03–W10 | 协议、本地工作区、WPF 开发包、受控文件操作、开发运行器、适配层、依赖与授权资料、本机离线备份恢复。[底座记录](plan/PRE-COORDINATOR-FOUNDATIONS.md)。不等于生产隔离或异机灾备。 |
| W11–W14：原客户端 | DSH 真实初始化、独立空会话和关闭已验，没有真实模型任务；Claude Desktop 经 CC Switch **me 分组＋路由**完成一次真实合成任务读取。Codex 旧版本完成固定配置下的真实只读往返。不要要求 Claude 官方登录，也不要读取已有聊天。 |
| W15–W19：连接后端 | 运行网关、主人邀请、兑换、单任务只读 grant、撤销、重新邀请及控制器状态观测。登记成功不代表在线，连接凭据不代表可读任务或启动客户端。 |
| W20–W33：Codex 生命周期 | W20 严格退出验收曾失败；W30 旧安装指纹缺失，未自动换版。之后分别验证新指纹无模型启动、离线任务链，再做 [W33 真实验收](plan/W33-CODEX-TRUSTED-READ-ONLY.md)。官方 0.169.0-alpha.11.1、既有 CC Switch 路由、gpt-6.1-sol：一个回合、一次 task_get、原生回复匹配、同会话撤权并正常退出。18,158 tokens，金额未知。[脱敏报告](evidence/codex-relay-lifecycle/real-task-new-pin.json)。这不是新产品入口的证据，许可已消耗。 |
| W34–W36：主人单任务授权 | [接口与复验](plan/W34-OWNER-TASK-AUTHORIZATION.md)。主人批准一个指定任务，绑定 runtime、连接、客户端配置指纹、路由、模型、软阈值和到期时间。批准不启动；控制器在同一事务中校验并消费许可，再启动所属实例。失败不恢复已消费许可，不自动重试。回执区分“许可已消费”和“已观察到退出”。**新入口只用自有测试进程验过**。本机备份恢复到新目录后旧许可失效。 |
| W37：原生发布预检 | [发布预检](plan/W37-NATIVE-RELEASE-PREFLIGHT.md)：先核对整个包的路径清单，再检查大小和哈希；拒绝越界条目、硬链接和大小不符。旧包 989 文件通过完整性检查，但 Team.exe 仍为 NotSigned，没有重发或覆盖安装。 |

最近工程回归记录：**721/721**，零失败、零跳过；原生 14 项＋1 项 WPF 静态检查，P0 13 项通过。**正式产品验收：190 AT＋60 CA 全部 NOT_RUN。** 这是实现基线的历史结果，不是本次文档更新重新运行的测试，也不是项目完成百分比。

## 3. 下一会话先做什么，怎样算完成

先离线准备，不要重跑 W33 的付费脚本或删除旧尝试标记。新入口沿用[主人授权](packages/service/src/owner-task-authorizations.ts)、[运行控制器](packages/service/src/codex-runtime.ts)、[受信启动器](packages/service/src/codex-relay-launcher.ts)及 [HTTP 走查](tests/runtime-walkthrough.mjs)，不增加绕过批准的启动路径。

1. 在 D 盘用合成任务和测试库复现当前路径：`npm.cmd run build` 后执行 `node tests/runtime-walkthrough.mjs --owner-task`。核对“主人批准 → 受控启动 → 单次 approved-turn → 只读查询 → 退出回执 → 第二次执行被拒”。代码变更后运行 `npm.cmd run verify`。保持日常服务不默认注册真实启动器。
2. 真实验收前只读核对当前安装版本、文件指纹及路由元数据，不能把 W33 的配置当作今天的安装事实。**这次交接不是运行许可**：真实启动、临时复用必要凭据、通过既有路由发送合成任务及计费，需要覆盖这些操作的新授权。明确仅一个实例、一个回合、token 软停止阈值、金额未知、失败不重试，不索取明文密钥。
3. 只有在**同一次新入口运行**中证明以下各项才登记通过：准确消费一次批准，后端只读获准任务一次，原生回复匹配 ID 和状态，进度查询零写入且不产生新回合，第二次执行被拒，主人回执记录匹配实例的退出，临时凭据清除，原实例和源配置不变。未能观察到退出只能记 unknown；不能把旧 W33 证据与新夹具结果拼成通过。

## 4. 其余工作与边界

- 再补 DSH 真实模型任务、DSH/Claude 长期连接管理及已有桌面会话附着。新建独立 thread 不等于附着；断开附着不杀用户进程。
- Windows 强制隔离部署、实测按用户要求暂缓。普通进程退出、Job 清空和临时 home 都不是系统隔离证明；不据此开放真实写入或私密执行。
- 生产在线/离机灾备仍需独立存放位置、加密密钥保管和异机恢复演练。正式签名安装、升级仍需指定发布者、签名设施及迁移/回滚预演。源码 schema 4，旧 0.3.0 便携包 schema 2；勿用旧包打开升级库，不动用户实际数据库。
- 最后做简洁的原生 UI 和真实窗口点击验收；L1–L3、AT/CA 逐项据实登记。遇错先复现、写回归、修根因。工程测试、合成流程、真实客户端和产品资格分别记录。日常进度继续更新根 README，本次按用户要求单独刷新交接。

## 5. 给下一位开发者 Claude：第一天的操作手册

这里的 **Claude 是接班开发者**，不是平台中等待被启动的 Claude Desktop 成员。接手代码不需要先登录、打开或重启任何原客户端，不需要知道用户的聊天记录。先证明自己能在正确的仓库复现离线基线，再改代码。

### A. 环境和可安全复现的第一条用户路径

以下是这台 Windows 机器的 PowerShell 命令，只改变当前 shell 的 PATH。其他机器先查找同版本工具，不照搬盘符。仓库的 Node 范围是 24.14.0 至 25 之前；原生工程的 global.json 固定 .NET SDK 10.0.404。2026-12-01 本机核到 Node 24.14.0、Git 2.55.0.windows.5、.NET 10.0.404、Python 3.9.13。已有依赖可用，不要因为 npm 提示新版就更新全局工具。

~~~powershell
Set-Location -LiteralPath 'D:/Users/1/Desktop/team'
$env:PATH = 'D:/新建文件夹;D:/PiData/apps/Git/cmd;' + $env:PATH
git rev-parse --show-toplevel
git status --short --branch
git log -3 --oneline
Get-Command node.exe,npm.cmd,git.exe | Select-Object Name,Source
$env:TEAM_TEST_NODE = (Get-Command node.exe).Source
$env:BROKER_GIT = (Get-Command git.exe).Source
npm.cmd run build
if ($LASTEXITCODE) { throw '构建失败，不用已有 dist 继续验收' }
node tests/runtime-walkthrough.mjs --owner-task
if ($LASTEXITCODE) { throw '主人授权走查失败' }
node tests/codex-relay-preflight.mjs
if ($LASTEXITCODE) { throw '禁止启动预检失败' }
~~~

**本次交接已实跑上面三项，而不是只检查文件存在。** 编译成功；第一条走查输出 `owner_single_task=true`、一个 Node 测试子进程、100 次进度查询、`read_mutations=0`、`native_clients_started=0`、`model_calls=0`。第二条输出 `compiled_launcher_preflight=PASS`、`client_processes_started=0`、`capability_copy_removed=true`。这里的 PASS 只说明测试路径和禁止启动预检可复现。上文 721/721 仍是上一轮全量结果。

### B. 最容易误接的地方：两条流程各缺哪一半

| 先看这里 | 已经证明什么 | 接班时不要怎样用 |
| --- | --- | --- |
| [W33 真实验收脚本](tests/codex-joint-live.mjs)和[该次结果](evidence/codex-relay-lifecycle/real-task-new-pin.json) | 历史固定版本经受信 relay 和真实模型读过一次任务；脚本用进程内 controller.start、manager.issue、controller.turn 编排 | 只读参考。它不是新的主人 HTTP 批准入口；不要清空旧 attempt 目录、替换旧 pin 或复用旧计费许可。 |
| [W34–W36 编译后走查](tests/runtime-walkthrough.mjs) | 通过 HTTP 验了批准前拒绝、幂等启动、只读进度、一次 approved-turn、主人回执和重复执行被拒 | 即使夹具选择 official-source 权限分支，真正启动的也是仓库内 Node 协议夹具；不能据此声称模型选择了工具。 |
| [受信启动器专项](tests/codex-relay-launcher.test.ts)、[连接任务授权专项](tests/connection-task-access.test.ts) | 分别覆盖所属 relay、单任务工具链、撤权，以及读凭据与任务/资源权限的绑定 | 不要把两份独立结果合并成一次端到端通过。 |

**下一步的具体开发差距：**保留新走查的 HTTP 调用顺序，用受信装配接上真实启动器和受控的任务读取链。先用夹具证明这条组合路径，尤其是“工具确实从平台读到该 grant 内的任务”，再准备单次真实验收。不要给默认服务加一个只要传命令行、凭据路径或模型名就能启动的开关。

### C. 按调用顺序定位代码，不要把凭据混用

1. **登记连接。** [工作区 HTTP](packages/service/src/workspace-http.ts)校验主人会话、Origin 和写请求的 CSRF；[连接登记](packages/service/src/connection-registry.ts)处理邀请/兑换。兑换后的连接凭据只代表该连接已登记，不是任务凭据。
2. **批准。** `POST /v1/console/task-authorizations/approve` 写入一个明确决策；字段列表和撤销、查询路径见 [W34 接口表](plan/W34-OWNER-TASK-AUTHORIZATION.md)。只允许同一项目、已登记连接、指定任务和配置。有效期最长 5 分钟且不能晚于登记凭据到期，软阈值 1–30,000 tokens。同 runtime ID、同参数是重放；改参数是冲突。批准本身不应创建进程。
3. **受控启动。** `POST /v1/runtimes/codex/start` 经[运行网关](packages/service/src/runtime-gateway.ts)到控制器；控制 grant、policy、run、任务及依赖 ACL 都要成立。许可在启动事务中消费，不能只在 HTTP 层拦一次。只给本次任务的桥配置暴露获准的读取能力。
4. **签发只读任务凭据，然后派发。** [ConnectionTaskAccess](packages/service/src/connection-task-access.ts)与控制器当前观测绑定；这一步不是把主人 cookie 或控制 token 交给模型。`POST /v1/runtimes/codex/approved-turn` 只接受固定的 `synthetic_task_get/1` 指令和获准的任务 ID，不提供自由提示词入口。
5. **查询与收尾。** 主人通过 `GET /v1/console/projects/{project}/task-authorizations/{runtime}` 查看持久回执。未启动时 execution 为 null；consumed 不代表成功，unknown 不代表停止，tokens 为 null 不等于零。查询不发 prompt、resume 或 cancel；由维护路径处理撤权、失效、软阈值和所属进程关闭。断开附着会话不能杀掉用户进程。

### D. 哪些事直接做，哪些事必须停在门前

- **直接做：** 阅读、在 D 盘开发、临时库/合成数据回归、编译后的用户路径走查、更新根 README、扫描和普通推送。发现环境不同先核对；遇错保留第一次失败，定位失败发生在登记、批准、启动、原生回执、桥、撤权还是退出，不跳过断言。
- **必须向用户确认的具体事项：** 新的真实客户端启动、凭据临时复用、通过指定路由外发合成任务、一次计费回合。产品内的主人授权和用户授权本轮开发者执行真实验收是两层门，两者缺一不可。若二进制、模型或路由已变，先报告差异，不降级、不替用户切换配置。
- **可直接采用的询问格式：** “已通过离线组合验证。是否允许用本机已核对的 Codex 版本／指纹、现有 CC Switch 路由和指定模型，在全新临时 home 启动一个独立实例，仅发送一次合成 task_get？只临时复用必要凭据，软阈值为 ___ tokens、金额未知、provider 重试为 0；失败不另发回合，不碰原实例和历史，结束后验证退出与清理。” 填写当次核实值；这段文字本身不构成批准。
- **故障处理：** 无凭据、配置不符或未授权时不尝试真实启动；到达启动或付费尝试后失败，保留阶段、错误码、计数、是否观察到退出及清理结果。不靠第二次付费运行补齐第一次缺失的证据，不泄露配置全文、token 或模型原文。

### E. 阶段收尾与交付格式

- JS/TS 代码变更：`npm.cmd run verify`；影响原生宿主再跑 `npm.cmd run test:native`；已有旧包时另跑 `npm.cmd run test:native:package`。这些分别是服务回归、原生测试和包检查，不能冒充点击验收。
- P0 与设计只读验证：`& 'D:/UAV/conda/python.exe' -X utf8 -B plan/tools/test_p0_readiness.py`、`& 'D:/UAV/conda/python.exe' -X utf8 -B plan/tools/verify_design.py`。需要改设计时先改 plan/ 源文档，再按设计工具生成合订和摘要；不要手改生成物让它“看起来绿”。
- 用户路径和证据分栏记录：**本次配置／授权范围、实际发起次数、工具读取与错误、读操作写入数、主人回执与退出、凭据清理、保留的失败或未验证项、下一步**。计费金额没有可靠来源就写 UNKNOWN。可写布尔量、计数、摘要及合成任务状态，不提交临时 home、数据库、历史、凭据、依赖缓存或便携包。
- Git：检查远端和工作树，只暂存本次文件，运行 `node scripts/scan-staged.mjs` 和 `git diff --cached --check`。普通推送后用 `git ls-remote origin refs/heads/main` 对照本地提交。若远端前进，不重置、不强推。按真实范围更新 [README](README.md)；不因单个任务通过而升级全部客户端资格或产品验收数字。
