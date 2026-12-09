import { createHash } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute } from "node:path";

/** One stdio MCP server entry as DSH ACP accepts it; the env carries only the relay capability. */
export interface DshMcpServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}
export interface DshTaskReport {
  outcome: "PASS" | "FAILED" | "UNKNOWN";
  fault: string | null;
  rpc_error_code: number | null;
  requests: string[];
  acknowledged: string[];
  session_state: "not_created" | "unknown" | "open" | "closed";
  session_id_sha256: string | null;
  stop_reason: string | null;
  tool_calls: number;
  tool_failures: number;
  permission_requests: number;
  permissions_allowed: number;
  cancel_sent: boolean;
  context_used: number | null;
  stdin_eof: boolean;
  stderr_bytes: number;
  exit: {
    code: number | null;
    signal: string | null;
    observed: boolean;
    forced: boolean;
  };
}
export interface DshTaskResult {
  report: DshTaskReport;
  /** Bounded assistant text kept in memory only; callers must not persist it. */
  reply: string;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("DSH_PROTOCOL");
  return value as Record<string, unknown>;
}
const methods = [
  "initialize",
  "session/new",
  "session/prompt",
  "session/close",
] as const;

/**
 * Trusted acceptance transport for one DSH task: initialize, one new session
 * with exactly one platform MCP server, one fixed prompt, close, EOF. It never
 * lists or resumes sessions, sets options, authenticates or retries. The only
 * server request answered is a permission request for the one approved tool
 * call; everything else fails closed.
 */
export function runDshTask(
  child: ChildProcessWithoutNullStreams,
  options: {
    cwd: string;
    mcpServer: DshMcpServer;
    instruction: string;
    allowTool: (title: string, rawInput: unknown) => boolean;
    /** Trusted platform drain (bridge seal) before stdin EOF; bounded by closeMs. */
    beforePrompt?: () => void;
    beforeEof?: () => Promise<void>;
    softContextTokens?: number;
    requestMs?: number;
    promptMs?: number;
    closeMs?: number;
    onStderr?: (bytes: Buffer) => void;
  },
): Promise<DshTaskResult> {
  const requestMs = options.requestMs ?? 30000,
    promptMs = options.promptMs ?? 150000,
    closeMs = options.closeMs ?? 10000;
  const server = options.mcpServer;
  if (
    !isAbsolute(options.cwd) ||
    !isAbsolute(server.command) ||
    !/^[A-Za-z0-9_-]{1,32}$/.test(server.name) ||
    server.args.length > 8 ||
    server.env.length > 4 ||
    typeof options.instruction !== "string" ||
    options.instruction.length === 0 ||
    options.instruction.length > 4096 ||
    ![requestMs, promptMs, closeMs].every(
      (n) => Number.isInteger(n) && n > 0 && n <= 600000,
    ) ||
    (options.softContextTokens !== undefined &&
      !(
        Number.isSafeInteger(options.softContextTokens) &&
        options.softContextTokens >= 1
      ))
  )
    throw new Error("DSH_TASK_CONFIG");
  return new Promise((resolve) => {
    const report: DshTaskReport = {
      outcome: "UNKNOWN",
      fault: null,
      rpc_error_code: null,
      requests: [],
      acknowledged: [],
      session_state: "not_created",
      session_id_sha256: null,
      stop_reason: null,
      tool_calls: 0,
      tool_failures: 0,
      permission_requests: 0,
      permissions_allowed: 0,
      cancel_sent: false,
      context_used: null,
      stdin_eof: false,
      stderr_bytes: 0,
      exit: { code: null, signal: null, observed: false, forced: false },
    };
    const tools = new Map<string, { title: string; rawInput: unknown }>();
    let reply = "",
      sessionId: string | null = null,
      expectedId = 0,
      pending = Buffer.alloc(0),
      stdoutBytes = 0,
      ended = false,
      closing = false,
      rootExit = {
        code: null as number | null,
        signal: null as string | null,
        observed: false,
      };
    let requestTimer: NodeJS.Timeout | undefined,
      closeTimer: NodeJS.Timeout | undefined,
      finalTimer: NodeJS.Timeout | undefined;
    const write = (frame: unknown) =>
      child.stdin.write(JSON.stringify(frame) + "\n");
    function finish(
      code: number | null,
      signal: string | null,
      observed: boolean,
    ) {
      if (ended) return;
      ended = true;
      clearTimeout(requestTimer);
      clearTimeout(closeTimer);
      clearTimeout(finalTimer);
      report.exit = { code, signal, observed, forced: report.exit.forced };
      if (pending.length) report.fault ??= "DSH_PROTOCOL";
      if (code !== 0 || !closing) report.fault ??= "DSH_EXIT";
      report.outcome = !observed
        ? "UNKNOWN"
        : !report.fault &&
            report.session_state === "closed" &&
            report.stop_reason === "end_turn" &&
            !report.exit.forced
          ? "PASS"
          : "FAILED";
      resolve({ report: structuredClone(report), reply });
    }
    function eof() {
      if (closing || ended) return;
      closing = true;
      clearTimeout(requestTimer);
      const drain = options.beforeEof
        ? Promise.race([
            options.beforeEof().catch(() => {
              report.fault ??= "DSH_BRIDGE_DRAIN";
            }),
            new Promise((r) => setTimeout(r, closeMs)),
          ])
        : Promise.resolve();
      void drain.then(() => {
        if (ended) return;
        report.stdin_eof = true;
        child.stdin.end();
      });
      closeTimer = setTimeout(() => {
        if (ended) return;
        report.fault ??= "DSH_EOF_TIMEOUT";
        if (!rootExit.observed) {
          report.exit.forced = true;
          // Only this owned handle; never a saved PID or the user's Desktop.
          child.kill();
        }
        finalTimer = setTimeout(
          () => finish(rootExit.code, rootExit.signal, rootExit.observed),
          2000,
        );
      }, closeMs);
    }
    function fail(code: string) {
      if (ended) return;
      report.fault ??= code;
      if (report.session_state !== "open" || expectedId === 4) return eof();
      if (expectedId === 3) {
        // An open prompt is cancelled first; close follows its own answer.
        if (!report.cancel_sent) {
          report.cancel_sent = true;
          write({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId },
          });
        }
        return;
      }
      send(4);
    }
    function send(id: 1 | 2 | 3 | 4) {
      if (closing || ended) return;
      if (id === 3 && options.beforePrompt) {
        try {
          options.beforePrompt();
        } catch {
          fail("DSH_AUTHORIZATION_CHANGED");
          return;
        }
      }
      const method = methods[id - 1]!;
      const params =
        id === 1
          ? {
              protocolVersion: 1,
              clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
              },
              clientInfo: { name: "agent-weave", version: "0.3.0" },
            }
          : id === 2
            ? { cwd: options.cwd, mcpServers: [server] }
            : id === 3
              ? {
                  sessionId,
                  prompt: [{ type: "text", text: options.instruction }],
                }
              : { sessionId };
      expectedId = id;
      if (id === 2) report.session_state = "unknown";
      report.requests.push(method);
      clearTimeout(requestTimer);
      requestTimer = setTimeout(
        () => {
          // An unanswered prompt or close leaves the session's work unknown.
          if (id === 3 || id === 4) report.session_state = "unknown";
          report.fault ??= `DSH_${["INITIALIZE", "NEW", "PROMPT", "CLOSE"][id - 1]}_TIMEOUT`;
          eof();
        },
        id === 3 ? promptMs : requestMs,
      );
      write({ jsonrpc: "2.0", id, method, params });
    }
    function update(params: Record<string, unknown>) {
      if (params.sessionId !== sessionId)
        throw new Error("DSH_FOREIGN_SESSION");
      const u = object(params.update);
      if (u.sessionUpdate === "agent_message_chunk") {
        const content = object(u.content);
        if (content.type === "text" && typeof content.text === "string")
          reply = (reply + content.text).slice(0, 4000);
      } else if (u.sessionUpdate === "tool_call") {
        if (typeof u.toolCallId !== "string" || typeof u.title !== "string")
          throw new Error("DSH_PROTOCOL");
        if (tools.size >= 8) throw new Error("DSH_TOOL_LIMIT");
        tools.set(u.toolCallId, { title: u.title, rawInput: u.rawInput });
        report.tool_calls++;
      } else if (u.sessionUpdate === "tool_call_update") {
        if (u.status === "failed") report.tool_failures++;
      } else if (u.sessionUpdate === "usage_update") {
        if (Number.isSafeInteger(u.used)) {
          report.context_used = u.used as number;
          if (
            options.softContextTokens !== undefined &&
            report.context_used >= options.softContextTokens &&
            expectedId === 3 &&
            !report.cancel_sent
          ) {
            report.cancel_sent = true;
            report.fault ??= "DSH_SOFT_TOKEN_LIMIT";
            write({
              jsonrpc: "2.0",
              method: "session/cancel",
              params: { sessionId },
            });
          }
        }
      }
    }
    function permission(id: unknown, params: Record<string, unknown>) {
      report.permission_requests++;
      const call = object(params.toolCall);
      const known =
        typeof call.toolCallId === "string"
          ? tools.get(call.toolCallId)
          : undefined;
      const ok =
        params.sessionId === sessionId &&
        expectedId === 3 &&
        report.permission_requests === 1 &&
        !!known &&
        options.allowTool(known.title, known.rawInput);
      if (ok) report.permissions_allowed++;
      write({
        jsonrpc: "2.0",
        id,
        result: {
          outcome: ok
            ? { outcome: "selected", optionId: "allow-once" }
            : { outcome: "selected", optionId: "reject-once" },
        },
      });
      if (!ok) throw new Error("DSH_PERMISSION_REFUSED");
    }
    function receive(value: unknown) {
      const frame = object(value);
      if (frame.jsonrpc !== "2.0") throw new Error("DSH_PROTOCOL");
      if ("method" in frame) {
        const params = object(frame.params ?? {});
        if (frame.method === "session/update" && !("id" in frame))
          return update(params);
        if (frame.method === "session/request_permission" && "id" in frame)
          return permission(frame.id, params);
        if ("id" in frame)
          write({
            jsonrpc: "2.0",
            id: frame.id,
            error: { code: -32601, message: "not supported" },
          });
        throw new Error("DSH_SERVER_REQUEST");
      }
      if (
        closing ||
        expectedId === 0 ||
        frame.id !== expectedId ||
        "error" in frame === "result" in frame
      )
        throw new Error("DSH_PROTOCOL");
      const id = expectedId;
      if ("error" in frame) {
        const error = object(frame.error);
        if (!Number.isSafeInteger(error.code)) throw new Error("DSH_PROTOCOL");
        report.rpc_error_code = error.code as number;
        // The request is answered: the next step is close, not a cancel.
        clearTimeout(requestTimer);
        expectedId = 0;
        if (id === 3) report.session_state = "open";
        if (id === 4) {
          report.session_state = "unknown";
          report.fault ??= "DSH_CLOSE_REJECTED";
          expectedId = 0;
          return eof();
        }
        throw new Error(
          `DSH_${["INITIALIZE", "NEW", "PROMPT", "CLOSE"][id - 1]}_REJECTED`,
        );
      }
      const result = object(frame.result);
      if (id === 1) {
        const info = object(result.agentInfo);
        if (
          result.protocolVersion !== 1 ||
          info.name !== "deepseek-harness-acp" ||
          !Array.isArray(result.authMethods)
        )
          throw new Error("DSH_PROTOCOL");
        if (result.authMethods.length) throw new Error("DSH_AUTH_REQUIRED");
      } else if (id === 2) {
        if (
          typeof result.sessionId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            result.sessionId,
          )
        )
          throw new Error("DSH_PROTOCOL");
        sessionId = result.sessionId;
        report.session_id_sha256 = createHash("sha256")
          .update(sessionId)
          .digest("hex");
        report.session_state = "open";
      } else if (id === 3) {
        if (
          typeof result.stopReason !== "string" ||
          result.stopReason.length > 32
        )
          throw new Error("DSH_PROTOCOL");
        report.stop_reason = result.stopReason;
      } else {
        if (Object.keys(result).length) throw new Error("DSH_PROTOCOL");
        report.session_state = "closed";
      }
      clearTimeout(requestTimer);
      report.acknowledged.push(methods[id - 1]!);
      expectedId = 0;
      if (id === 4) eof();
      // A non-normal stop still closes the session; it is reported, never retried.
      else setImmediate(() => send((id + 1) as 2 | 3 | 4));
    }
    child.once("spawn", () => send(1));
    child.stdout.on("data", (data: Buffer) => {
      if (ended) return;
      stdoutBytes += data.length;
      if (stdoutBytes > 4194304) return fail("DSH_STDOUT_LIMIT");
      pending = Buffer.concat([pending, data]);
      for (;;) {
        const end = pending.indexOf(10);
        if (end < 0) {
          if (pending.length > 262144) fail("DSH_FRAME_LIMIT");
          return;
        }
        const bytes = pending.subarray(0, end);
        pending = pending.subarray(end + 1);
        if (closing) continue;
        // After a fault, keep reading the same batch: a later reply in it is
        // what lets the cancelled prompt and the session close be confirmed.
        try {
          receive(
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
          );
        } catch (error) {
          fail(
            error instanceof Error && /^DSH_[A-Z_]+$/.test(error.message)
              ? error.message
              : "DSH_PROTOCOL",
          );
          if (
            report.fault === "DSH_PROTOCOL" ||
            report.fault === "DSH_FRAME_LIMIT"
          )
            return;
        }
      }
    });
    child.stderr.on("data", (data: Buffer) => {
      if (ended) return;
      const retained = data.subarray(
        0,
        Math.max(0, 65536 - report.stderr_bytes),
      );
      report.stderr_bytes += data.length;
      try {
        if (retained.length) options.onStderr?.(retained);
      } catch {
        fail("DSH_DIAGNOSTIC_WRITE");
      }
    });
    child.stdin.on("error", () => {
      if (!closing) fail("DSH_STDIN");
    });
    child.stdout.on("error", () => fail("DSH_STDOUT"));
    child.stderr.on("error", () => fail("DSH_STDERR"));
    child.stdout.once("end", () => {
      if (!closing) {
        report.fault ??= "DSH_DISCONNECTED";
        eof();
      }
    });
    child.once("error", () => fail("DSH_LAUNCH"));
    child.once("exit", (code, signal) => {
      rootExit = { code, signal, observed: true };
    });
    child.once("close", (code, signal) =>
      finish(code, signal, rootExit.observed),
    );
  });
}
