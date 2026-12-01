# W39 DSH 单任务会话传输（合成）

目标：为 DSH 真实模型任务准备与 Codex 同形的单任务通路：一个新会话挂载平台自有的只读桥，发送一次固定合成指令，只批准一次获准的 `task_get`，然后关闭并 EOF。本阶段只用合成进程；不启动 DSH、不调用模型。

## 依据（只读核对，2026-12-01）

- 本机 `D:\deepseek` 安装与 W11/W12 固定值一致：`DeepSeek Harness.exe` SHA-256 `fd7d298f…4c0c`，`resources\app.asar` `04b32e3a…f1f0`，文件版本 0.2.1.0；当时无 DSH 进程运行。
- 静态阅读该 asar 内 `dsh-acp`（不执行）：`session/new` 的 `mcpServers` 接受 stdio 项（绝对路径 command、args、name/value env）并在会话内挂载；`session/prompt` 一次只允许一个在途 prompt，返回 `stopReason`（completed→`end_turn`，max-tokens→`max_tokens`，interrupted→`cancelled`，错误转为 RPC error）；更新经 `session/update` 推送 `agent_message_chunk`、`tool_call`、`tool_call_update`、`usage_update`（上下文占用，不是计费 token）；工具调用前发 `session/request_permission`，选项 `allow-once`/`reject-once`；`session/cancel` 是通知。
- 模型凭据：DeepSeek API key 由 DSH 的 credentials 服务或启动环境的 `DEEPSEEK_API_KEY` 提供。当前用户环境未设置该变量；W11/W12 用的空 home 没有凭据。真实运行需要决定凭据来源，本阶段不读取 `C:\Users\1\.dsh\.credentials.yaml` 或任何既有会话。

## 实现

`packages/service/src/dsh-task-session.ts` 的 `runDshTask`，只能表达四个请求：initialize → session/new（恰好一个平台 MCP 服务器）→ session/prompt（固定指令）→ session/close，随后 EOF。不 list/resume/set_config/authenticate，不重试。

- 权限请求只在 prompt 在途时、针对已报告的工具调用应答一次；调用方的 `allowTool` 决定是否 `allow-once`，其他一律 `reject-once` 并失败关闭。第二次权限请求、外来 sessionId、未知服务器请求均失败。
- 失败时若 prompt 在途，先发一次 `session/cancel`，等 prompt 的应答后再 close；close 被拒或超时记为 unknown。prompt 无应答记为 unknown，不重发。
- `usage_update` 超过软阈值发一次 cancel；它衡量上下文占用，不是计费金额。
- `stopReason` 不是 `end_turn` 都记失败。模型回复只在内存中返回给调用方，报告只含计数、状态和摘要。
- `beforeEof` 钩子让平台先封住桥再 EOF，与 Codex relay 的关闭顺序一致。

## 验证

`tests/dsh-task-session.test.ts` 10 项，夹具 `tests/fixtures/dsh-acp-task-host.mjs` 按上述协议行为模拟 DSH 并真正启动平台桥：成功路径桥读任务 1 次、0 错误，回复匹配任务 ID 与 `draft`，读取零写入；错误工具、prompt 报错、需要认证、第二次权限、外来会话、`max_tokens`、软阈值、prompt 超时各自失败关闭，prompt 最多发 1 次。全量 `npm run verify` 736/736。

开发中发现并修复的根因：失败路径在 prompt 未应答时就发 close，导致迟到的 prompt 应答与 close 编号冲突；改为先 cancel、等应答再 close。RPC 错误应答后未清除在途状态，导致报错后又发 cancel；已修正。夹具对重复 cancel 回复两次，与 DSH 源码（只回应在途 prompt 一次）不符，已改为一致。

## 边界与下一步

这只证明传输状态机与平台桥的组合，不证明 DSH 模型会选用工具，也不是 W08 控制器、主人授权入口或 Windows 隔离。下一步是把该传输接入 DSH 控制器的主人单任务入口（与 W38 同形），再申请一次真实运行；真实运行需要用户决定 DeepSeek 凭据来源和计费授权。
