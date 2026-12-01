// Synthetic stand-in for the DSH ACP stdio entry; not DeepSeek Harness and no model.
// It spawns the one stdio MCP server it is given, as DSH does, and calls task_get.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "success";
let promptId;
const line = (v) => {
  if (v.id !== undefined && v.id === promptId && !v.method)
    promptId = undefined;
  process.stdout.write(JSON.stringify(v) + "\n");
};
let session,
  mcp,
  mcpLines,
  mcpId = 0,
  permissionWaiter;
const waiting = new Map();
function mcpCall(method, params) {
  const id = ++mcpId;
  mcp.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
  );
  return new Promise((resolve) => waiting.set(id, resolve));
}
async function startMcp(server) {
  const env = Object.fromEntries(server.env.map((e) => [e.name, e.value]));
  mcp = spawn(server.command, server.args, {
    env: { SystemRoot: process.env.SystemRoot, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  mcp.stderr.resume();
  mcpLines = createInterface({ input: mcp.stdout });
  mcpLines.on("line", (text) => {
    const frame = JSON.parse(text);
    waiting.get(frame.id)?.(frame);
    waiting.delete(frame.id);
  });
  await mcpCall("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "dsh-fixture", version: "1" },
  });
  mcp.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    }) + "\n",
  );
  await mcpCall("tools/list", {});
}
const update = (u) =>
  line({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: session, update: u },
  });
async function prompt(id, params) {
  const text = params.prompt[0].text;
  const task = text.match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
  )?.[0];
  if (mode === "prompt-error")
    return line({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: "turn failed" },
    });
  if (mode === "hang-prompt") return;
  if (mode === "foreign-session")
    return line({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: randomUUID(),
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "x" },
        },
      },
    });
  const callId = "call-1";
  update({
    sessionUpdate: "tool_call",
    toolCallId: callId,
    title:
      mode === "wrong-tool"
        ? "agent-weave-probe__project_progress"
        : "agent-weave-probe__task_get",
    kind: "other",
    status: "in_progress",
    rawInput: { task_id: task },
  });
  line({
    jsonrpc: "2.0",
    id: 900,
    method: "session/request_permission",
    params: {
      sessionId: session,
      toolCall: { toolCallId: callId },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    },
  });
  const decision = await new Promise((r) => (permissionWaiter = r));
  if (decision !== "allow-once") {
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "failed",
      content: [],
    });
    return line({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  if (mode === "second-permission") {
    line({
      jsonrpc: "2.0",
      id: 901,
      method: "session/request_permission",
      params: {
        sessionId: session,
        toolCall: { toolCallId: callId },
        options: [],
      },
    });
    return;
  }
  const result = await mcpCall("tools/call", {
    name: "task_get",
    arguments: { task_id: task },
  });
  const failed = !!result.error || result.result?.isError;
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    status: failed ? "failed" : "completed",
    content: [],
  });
  const body = failed ? null : JSON.parse(result.result.content[0].text);
  if (mode === "usage-limit")
    update({ sessionUpdate: "usage_update", used: 50000, size: 128000 });
  else update({ sessionUpdate: "usage_update", used: 2048, size: 128000 });
  update({
    sessionUpdate: "agent_message_chunk",
    messageId: "m1",
    content: {
      type: "text",
      text: body ? `${body.ref.id}: ${body.data.status}` : "read failed",
    },
  });
  if (mode === "usage-limit") return; // waits for session/cancel
  line({
    jsonrpc: "2.0",
    id,
    result: { stopReason: mode === "max-tokens" ? "max_tokens" : "end_turn" },
  });
}
for await (const text of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(text);
  if (frame.method === "initialize")
    line({
      jsonrpc: "2.0",
      id: frame.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
        agentCapabilities: {},
        authMethods: mode === "auth" ? [{ id: "x" }] : [],
      },
    });
  else if (frame.method === "session/new") {
    session = randomUUID();
    await startMcp(frame.params.mcpServers[0]);
    line({
      jsonrpc: "2.0",
      id: frame.id,
      result: { sessionId: session, configOptions: [] },
    });
  } else if (frame.method === "session/prompt") {
    promptId = frame.id;
    void prompt(frame.id, frame.params);
  } else if (frame.method === "session/cancel") {
    // Like DSH cancelPrompt: only an in-flight prompt gets its single reply.
    if (promptId !== undefined)
      line({
        jsonrpc: "2.0",
        id: promptId,
        result: { stopReason: "cancelled" },
      });
    promptId = undefined;
  } else if (frame.method === "session/close") {
    mcp?.stdin.end();
    line({ jsonrpc: "2.0", id: frame.id, result: {} });
  } else if (frame.id === 900 && frame.result) {
    permissionWaiter?.(frame.result.outcome.optionId);
  }
}
// Like DSH's exitOnStdinEnd: release the MCP child's input and wait for it.
if (mcp && mcp.exitCode === null && mcp.signalCode === null) {
  mcp.stdin.end();
  await new Promise((r) => mcp.once("close", r));
}
process.exit(0);
