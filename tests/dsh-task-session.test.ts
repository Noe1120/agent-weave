import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fixture } from "./helpers.ts";
import { tempWorkspace } from "./temp.ts";
import { createServer } from "../packages/service/src/http.ts";
import { listenLoopback } from "../packages/service/src/loopback-listener.ts";
import { createOwnedBridgeFactory } from "../packages/service/src/owned-bridge.ts";
import { runDshTask } from "../packages/service/src/dsh-task-session.ts";
import { syntheticInstruction } from "../packages/service/src/codex-runtime.ts";

async function setup(t: TestContext) {
  const f = fixture(),
    temp = tempWorkspace();
  const server = createServer(f.service);
  await listenLoopback(server);
  let bridgeAbort: () => Promise<void> = async () => {};
  t.after(async () => {
    await bridgeAbort().catch(() => {});
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    f.close();
    temp.dispose();
  });
  const origin = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  const bridge = await createOwnedBridgeFactory({
    dataRoot: temp.directory,
    config: {
      version: 1,
      target: "codex",
      service_origin: origin,
      project_id: f.ids.project,
      token: f.token,
      task_ids: [f.ids.task],
      execution_ids: [],
      allow_message_poll: false,
      egress: {
        data_class: "synthetic_only",
        provider_fingerprint: "a".repeat(64),
        expires_at: new Date(Date.now() + 60000).toISOString(),
      },
    },
  }).prepareClient(() => true);
  bridgeAbort = () => bridge.abort();
  const mcpServer = {
    name: "agent-weave-probe",
    command: bridge.launch.command,
    args: bridge.launch.args,
    env: [{ name: "TEAM_RELAY", value: bridge.launch.env.TEAM_RELAY }],
  };
  const run = (
    mode: string,
    extra: Partial<Parameters<typeof runDshTask>[1]> = {},
  ) =>
    runDshTask(
      spawn(
        process.execPath,
        [resolve("tests/fixtures/dsh-acp-task-host.mjs"), mode],
        {
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      ),
      {
        // Platform side first: the bridge seals and releases the relay, then EOF.
        beforeEof: async () => {
          if (bridge.snapshot().state !== "open") return;
          await bridge
            .stop(
              async () => ({ code: 0, exit_observed: true, forced: false }),
              async () => ({ code: 0, exit_observed: true, forced: false }),
            )
            .catch(() => {});
        },
        cwd: temp.directory,
        mcpServer,
        instruction: syntheticInstruction(f.ids.task),
        allowTool: (title, input) =>
          title === "agent-weave-probe__task_get" &&
          JSON.stringify(input) === JSON.stringify({ task_id: f.ids.task }),
        requestMs: 5000,
        promptMs: 5000,
        closeMs: 3000,
        ...extra,
      },
    );
  return { f, temp, bridge, run };
}

test("one DSH task reads the granted task once through the real bridge and closes", async (t) => {
  const { f, temp, bridge, run } = await setup(t);
  const changes = () => f.s.db.prepare("select total_changes() n").get()!.n;
  const before = changes();
  // A forgotten close deadline keeps the standalone runner alive after a successful turn.
  const setTimer = t.mock.method(globalThis, "setTimeout");
  const clearTimer = t.mock.method(globalThis, "clearTimeout");
  const closeMs = 10001;
  const { report, reply } = await run("success", { closeMs });
  const deadlines = setTimer.mock.calls.filter(
    (call) => call.arguments[1] === closeMs,
  );
  assert.ok(deadlines.length > 0);
  for (const { result } of deadlines)
    assert.ok(
      clearTimer.mock.calls.some((call) => call.arguments[0] === result),
      "close deadline survived the task",
    );
  assert.equal(report.outcome, "PASS", JSON.stringify(report));
  assert.deepEqual(report.requests, [
    "initialize",
    "session/new",
    "session/prompt",
    "session/close",
  ]);
  assert.equal(report.stop_reason, "end_turn");
  assert.equal(report.tool_calls, 1);
  assert.equal(report.tool_failures, 0);
  assert.equal(report.permission_requests, 1);
  assert.equal(report.permissions_allowed, 1);
  assert.equal(report.context_used, 2048);
  assert.equal(reply, `${f.ids.task}: draft`);
  assert.ok(!JSON.stringify(report).includes("draft"));
  assert.equal(changes(), before);
  await bridge.ready;
  const dir = readdirSync(temp.directory).find((n) =>
    n.startsWith("owned-bridge-"),
  )!;
  const stats = JSON.parse(
    readFileSync(join(temp.directory, dir, "report.json"), "utf8"),
  );
  assert.equal(stats.tool_calls, 1);
  assert.equal(stats.tool_errors, 0);
});

for (const [mode, fault, state] of [
  ["wrong-tool", "DSH_PERMISSION_REFUSED", "closed"],
  ["prompt-error", "DSH_PROMPT_REJECTED", "closed"],
  ["auth", "DSH_AUTH_REQUIRED", "not_created"],
  ["second-permission", "DSH_PERMISSION_REFUSED", "closed"],
  ["foreign-session", "DSH_FOREIGN_SESSION", "closed"],
] as const)
  test(`DSH task ${mode} fails closed without retry or model text in the report`, async (t) => {
    const { run } = await setup(t);
    const { report } = await run(mode);
    assert.equal(report.outcome, "FAILED");
    assert.equal(report.fault, fault);
    assert.equal(report.session_state, state);
    assert.equal(
      report.requests.filter((m) => m === "session/prompt").length,
      state === "not_created" ? 0 : 1,
    );
    assert.equal(
      report.requests.filter((m) => m === "session/new").length,
      state === "not_created" ? 0 : 1,
    );
    assert.ok(report.permissions_allowed <= 1);
    assert.equal(report.exit.observed, true);
  });

test("a stalled bridge drain reaches the close deadline and ends the owned host", async (t) => {
  const { run } = await setup(t);
  const { report } = await run("success", {
    beforeEof: () => new Promise<void>(() => {}),
    closeMs: 200,
  });
  assert.equal(report.fault, "DSH_EOF_TIMEOUT");
  assert.equal(report.stdin_eof, true);
  assert.equal(report.exit.forced, true);
  assert.equal(report.exit.observed, true);
  assert.equal(report.outcome, "FAILED");
});

test("revoked approval closes the new session before its first prompt", async (t) => {
  const { run } = await setup(t);
  const { report } = await run("success", {
    beforePrompt() {
      throw new Error("revoked");
    },
  });
  assert.equal(report.fault, "DSH_AUTHORIZATION_CHANGED");
  assert.equal(report.session_state, "closed");
  assert.deepEqual(report.requests, [
    "initialize",
    "session/new",
    "session/close",
  ]);
});

test("max_tokens stop is reported as a failure, not a completed task", async (t) => {
  const { run } = await setup(t);
  const { report } = await run("max-tokens");
  assert.equal(report.stop_reason, "max_tokens");
  assert.equal(report.outcome, "FAILED");
  assert.equal(report.session_state, "closed");
});

test("soft context threshold sends one cancel and closes the session", async (t) => {
  const { run } = await setup(t);
  const { report } = await run("usage-limit", { softContextTokens: 30000 });
  assert.equal(report.cancel_sent, true);
  assert.equal(report.fault, "DSH_SOFT_TOKEN_LIMIT");
  assert.equal(report.stop_reason, "cancelled");
  assert.equal(report.session_state, "closed");
  assert.equal(report.outcome, "FAILED");
});

test("an unanswered prompt stays unknown and is never resent", async (t) => {
  const { run } = await setup(t);
  const { report } = await run("hang-prompt", { promptMs: 300 });
  assert.equal(report.fault, "DSH_PROMPT_TIMEOUT");
  assert.equal(report.session_state, "unknown");
  assert.equal(report.requests.filter((m) => m === "session/prompt").length, 1);
  assert.equal(report.outcome, "FAILED");
});

test("task session refuses unsafe configuration before any spawn traffic", () => {
  const child = { stdin: {}, stdout: {}, stderr: {} } as never;
  for (const bad of [
    { cwd: "relative" },
    { mcpServer: { name: "x", command: "node", args: [], env: [] } },
    { instruction: "" },
    { softContextTokens: 0 },
  ])
    assert.throws(
      () =>
        runDshTask(child, {
          cwd: resolve("."),
          mcpServer: {
            name: "agent-weave-probe",
            command: process.execPath,
            args: [],
            env: [],
          },
          instruction: "x",
          allowTool: () => false,
          ...bad,
        } as never),
      /DSH_TASK_CONFIG/,
    );
});
