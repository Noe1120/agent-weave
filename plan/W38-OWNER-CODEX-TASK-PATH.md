# W38 主人批准到任务读取的同一产品路径

目标：让 W34–W36 的主人批准入口与 W33 验过的“受信 relay → 桥 → 平台读任务”接在一起，用同一条 HTTP 路径完成“批准 → 受控启动 → 单次 approved-turn → 桥只读一次获准任务 → 原生回复匹配 → 主人退出回执”。只用合成进程验证；不启动原客户端、不调用模型。

## 差距与最小改动

W34 走查的 approved-turn 发给 Node 协议夹具，夹具不经桥读任务；W33 脚本则在进程内手动调用 `controller.start`、`ConnectionTaskAccess.issue` 和 `relay.activate`，不经主人批准入口。缺的是“谁在何时签发只读任务 grant 并交给桥”。改动只补这一段：

| 文件 | 作用 |
| --- | --- |
| `task-read-gate.ts` | 回环入口。桥只持有入口令牌；任务 grant 留在服务进程内，只能激活一次。只接受固定任务路径的无体 GET，关闭后拒绝。 |
| `owner-task-read.ts` | 受信签发器。用控制 grant 的 run/policy 身份和预先配置的只读 grant ID/ACL 调用 `ConnectionTaskAccess.issue`，只签发一次，不扩大 ACL。 |
| `codex-runtime.ts` | 可选 `taskRead` 钩子。仅在 approved-turn 首次调用、主人许可已消费且仍有效、任务与许可一致时签发；签发前先置位，失败则关闭所属实例并返回 `CODEX_TASK_ACCESS`，不再重试。未配置钩子时行为不变。 |
| `owner-codex-task.ts` | 显式受信装配：开入口 → 用单任务桥配置构建启动器 → 控制器 → 网关。要求 `official_codex` 来源和与任务一致的 taskProfile。默认服务不注册。 |

HTTP 面没有新增路由或参数；不接受命令行、凭据路径或模型名。

## 验证（2026-12-01，合成）

- `tests/owner-codex-task.test.ts` 5 项：启动本身不签发；换任务不签发；签发恰好一次且观测绑定许可任务；签发失败关闭实例、无原生回合、不能再启动或再发；签发出的 grant 只有 `read_resource` 且带连接约束；真实 `officialCodexRelayLauncher` 能装入并在未批准时不建 home/桥目录；入口在激活前、错令牌、错路径和关闭后拒绝。
- `node tests/owner-codex-task-walkthrough.mjs`（编译产物）：主人配对 → 邀请/兑换 → 未批准启动 404、连接凭据当控制凭据 401、启动次数 0 → 主人批准 → 启动及幂等重放（1 次启动）→ 200 次进度/回执查询零写入、无回合、无任务读取 → approved-turn → 真实桥经入口读平台任务 1 次（tool_calls 1、错误 0、stdin EOF）→ 原生回复为 `任务ID: draft` → 主人回执 consumed、turn completed、tokens 64（夹具值）、退出已观察、fault 为空 → 再发 404、再启动 409、批准重放仍 consumed → 读 grant 失效 → home 与桥配置已删，凭据扫描零残留。宿主是仓库内 Node 夹具（`codex-relay-host.mjs`），桥、relay、生命周期组合与生产相同。
- 回归：`npm run verify` 726/726，0 失败/0 跳过；两条旧编译走查、原生 14+1、旧包 989 文件、P0 13 项、设计校验通过。

## 单次验收脚本（已演练，未真实运行）

`tests/owner-codex-task-live.mjs` 沿同一 HTTP 路径做一次尝试，报告只含布尔量、计数、状态和摘要，不含模型原文、配置内容或令牌。默认必须选 `--fixture`；`--allow-once-vendor` 需显式给出安装目录、二进制 SHA-256、版本、`%USERPROFILE%\.codex\config.toml`、provider、模型和路由，任一缺失或输出目录已存在都在写任何文件前退出。真实模式在唯一一次启动前写 `authorization-used.json`（独占创建），回合前写 `turn-attempt.json`；provider 重试为 0，软阈值默认 30,000。启动后只读等待回执，不重发、不恢复。

- 合成演练 `--fixture`：11 项检查全部通过，状态 `SYNTHETIC_REHEARSAL_PASS`。
- 失败演练 `--fixture --fixture-host turn-fail`：仅 `turn` 一项失败，状态 `FAILED`；启动 1 次、读任务 1 次，再发 404、再启动 409，没有第二次尝试。
- `npm run test:codex:owner:walkthrough` 依次跑编译走查、旧主人走查和上述两项脚本测试。

首次把脚本测试放进 `npm test` 时全量 727/728：已有的 `runner-process` 测试在 10 秒等待内超时（单独运行 4.7–4.9 秒，3/3 通过）。原因是两项新测试各起一个完整编译服务（8–13 秒），在 2 路并发下挤占了该测试的时间。处理是把脚本测试移到上面的独立命令，未放宽任何超时；移出后全量 726/726。

## 真实单次验收（2026-12-01，已通过）

用户授权固定新二进制并运行一次。运行前只读复核：`codex.exe` SHA-256 `6c5bb28f…835a7e`，源配置 `b0a63dbc…f94c`，路由 `custom` / `http://127.0.0.1:15721/v1` / responses / `gpt-6.1-sol`。版本号无法不运行就读出，固定为标签 `unlabeled-1cb21d4ee104a51c`，以哈希为准。

结果 **PASSED_FIXED_CONFIG**，11/11 检查通过，全部发生在同一次新入口运行中：未批准启动被拒且未建目录；主人批准后启动 1 次，就绪；200 次进度和回执查询零写入、零回合、未签发读取；单次 approved-turn 后真实模型经桥调用 `task_get` 恰好 1 次、0 错误，原生回复含获准任务 ID 和 `draft`；主人回执为 consumed / closed / completed，退出已观察，exit 0、非强制、无 fault；再发 404、再启动 409，读取 grant 失效；任务与 run 未变；家目录配置和桥配置已删，80 个文件扫描零凭据残留；原有 12 个进程与源配置不变。用量 19,064 tokens（软阈值 30,000 未触发），金额 UNKNOWN，无重试。[脱敏报告](../evidence/codex-relay-lifecycle/owner-path-real-task.json)

这次许可已消耗（`.runtime/w38/authorization-used.json`），脚本拒绝复用该输出目录。临时 home 中留有该新实例自己产生的会话、日志和数据库文件，没有读取，也未提交；它们不是用户已有历史。

## 边界

真实通过只覆盖这个固定二进制、这条路由和模型、一个合成只读任务。它不开放默认启动、长期凭据复用、写权限或其他客户端，也不是 Windows 隔离或产品验收。更换二进制、路由或模型须重新授权。运行前核对记录：本日 `%LOCALAPPDATA%\OpenAI\Codex\bin` 下只有 `1cb21d4ee104a51c`，`codex.exe` SHA-256 `6c5bb28f…835a7e`，与 W33 固定的 `c38161ad8494f88c` / `094d4db4…f6b4` 不同，版本号未从文件元数据读出。W33 的证据不能用于新入口；更换固定版本需用户决定。真实运行需新的单次授权。
