import { randomUUID, createHash } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { authenticate, requireActive, requireResource } from "./auth.ts";
import { canonical } from "./domain.ts";
import { openTaskReadGate } from "./task-read-gate.ts";
import { createOwnedBridgeFactory } from "./owned-bridge.ts";
import { observeWindowsChildExit } from "./windows-exit-observer.ts";
import { ownerTaskReadProvisioner } from "./owner-task-read.ts";
import {
  OwnerTaskAuthorizations,
  type DshReceipt,
} from "./owner-task-authorizations.ts";
import { runDshTask } from "./dsh-task-session.ts";
import type { CoreService } from "./service.ts";
import type { WorkspaceService } from "./workspace-service.ts";
import type { PinnedClient } from "./pinned-clients.ts";
import { reject } from "./workspace-auth.ts";

// Supplied by trusted assembly code only. No HTTP field or manifest can supply a host command.
export type DshHost = (cwd: string) => ChildProcessWithoutNullStreams;
export async function openOwnerDshTask(options: {
  core: CoreService;
  workspace: WorkspaceService;
  project: string;
  task: string;
  runtime: string;
  pin: PinnedClient;
  dataRoot: string;
  readGrant: { id: string; resource_ids: string[] };
  connection: () => { id: string; token: string } | undefined;
  host: DshHost;
  facts: {
    turnCount: number | "UNKNOWN";
    exitCode: number | "UNKNOWN";
    forcedExit: boolean | "UNKNOWN";
    launches: number;
    launched: boolean;
    replyMatches: boolean | "UNKNOWN";
  };
}) {
  const {
    core,
    workspace: w,
    project,
    task,
    runtime,
    pin,
    dataRoot,
    facts,
  } = options;
  if (
    !pin.route ||
    !pin.model ||
    !["DeepSeek Harness.exe", "resources/app.asar"].every((name) =>
      pin.files.some(
        (f) =>
          f.path.replaceAll("\\", "/").toLowerCase() === name.toLowerCase(),
      ),
    )
  )
    reject(409, "CLIENT_NOT_PINNED");
  const profile = {
    project_id: project,
    task_id: task,
    route: pin.route,
    model: pin.model,
  };
  const fingerprint = createHash("sha256")
    .update(canonical({ protocol: "dsh-acp-single-task/1", pin }))
    .digest("hex");
  const gate = await openTaskReadGate(core, project, task);
  let closing = false,
    work: Promise<void> | undefined;
  const decisions = new OwnerTaskAuthorizations(w);
  const authorized = (controlToken: string) => {
    const ctx = authenticate(
      w.store,
      controlToken,
      project,
      "runtime_control",
      w.now(),
    );
    requireActive(ctx);
    requireResource(w.store, ctx, task, "task");
    if (closing || !decisions.active(runtime))
      reject(409, "AUTHORIZATION_NOT_AVAILABLE");
    return ctx.grant;
  };
  async function execute(controlToken: string) {
    const connection = options.connection();
    if (!connection) reject(409, "CONNECTION_REQUIRED");
    const ctx = authenticate(
      w.store,
      controlToken,
      project,
      "runtime_control",
      w.now(),
    );
    requireActive(ctx);
    requireResource(w.store, ctx, task, "task");
    const instance = randomUUID();
    const decision = w.store.transaction(() =>
      decisions.claim(
        runtime,
        instance,
        project,
        ctx.grant.member_id,
        fingerprint,
        profile,
        "deepseek_harness",
      ),
    );
    let receipt: DshReceipt = {
      state: "unknown",
      turn_state: "unknown",
      tokens: null,
      exit_observed: false,
      fault: "DSH_TASK_INCOMPLETE",
    };
    let bridge:
      | Awaited<
          ReturnType<
            ReturnType<typeof createOwnedBridgeFactory>["prepareClient"]
          >
        >
      | undefined;
    try {
      bridge = await createOwnedBridgeFactory({
        dataRoot: join(dataRoot, "bridge"),
        config: {
          version: 1,
          target: "deepseek_harness",
          service_origin: gate.origin,
          project_id: project,
          token: gate.entryToken,
          task_ids: [task],
          execution_ids: [],
          allow_message_poll: false,
          egress: {
            data_class: "synthetic_only",
            provider_fingerprint: fingerprint,
            expires_at: decision.expires_at,
          },
        },
      }).prepareClient(() => !!authorized(controlToken));
      authorized(controlToken);
      const cwd = join(dataRoot, "client");
      facts.launches++;
      facts.turnCount = "UNKNOWN";
      const child = options.host(cwd);
      facts.launched = true;
      const exited = new Promise<{
        code: number | null;
        exit_observed: boolean;
        forced: boolean;
      }>((resolve) =>
        child.once("exit", (code) =>
          resolve({ code, exit_observed: true, forced: false }),
        ),
      );
      const provision = ownerTaskReadProvisioner({
        workspace: w,
        connectionToken: () => connection.token,
        readGrant: options.readGrant,
        activate: gate.activate,
      });
      const relay = bridge.ready.then(() =>
        observeWindowsChildExit(child, bridge!.launch.args[0]),
      ) as ReturnType<typeof observeWindowsChildExit>;
      void relay.catch(() => {});
      let draining: Promise<void> | undefined;
      try {
        const { report, reply } = await runDshTask(child, {
          cwd,
          mcpServer: {
            name: "agent-weave-probe",
            command: bridge.launch.command,
            args: bridge.launch.args,
            env: [{ name: "TEAM_RELAY", value: bridge.launch.env.TEAM_RELAY }],
          },
          instruction:
            'Call agent-weave-probe__task_get once with task_id "' +
            task +
            '". Return its task id and status.',
          softContextTokens: decision.soft_tokens,
          beforePrompt: () => {
            authorized(controlToken);
          },
          allowTool(title, input) {
            if (
              title !== "agent-weave-probe__task_get" ||
              canonical(input) !== canonical({ task_id: task })
            )
              return false;
            const grant = authorized(controlToken);
            provision({
              project_id: project,
              runtime_id: runtime,
              task_id: task,
              connection_id: connection.id,
              expires_at: decision.expires_at,
              control_grant: grant,
              observe: (id) =>
                id === connection.id &&
                child.pid &&
                child.exitCode === null &&
                child.signalCode === null &&
                !closing &&
                decisions.active(runtime)
                  ? {
                      connection_id: id,
                      project_id: project,
                      member_id: grant.member_id,
                      task_id: task,
                      target: "deepseek_harness",
                      configuration_fingerprint: fingerprint,
                      run_id: grant.run_id,
                      run_epoch: grant.run_epoch,
                      native_binding: grant.native_binding,
                      mode: "owned_process",
                      data_class: "synthetic_only",
                      state: "active",
                      observed_at: w.now(),
                    }
                  : undefined,
            });
            return true;
          },
          beforeEof: () =>
            (draining = (async () => {
              if (bridge!.snapshot().state !== "open") return;
              const observer = await relay;
              await bridge!.stop(
                () => observer.waitExit(),
                async () => {
                  child.stdin.end();
                  return exited;
                },
              );
            })()),
        });
        facts.turnCount = report.requests.filter(
          (method) => method === "session/prompt",
        ).length;
        receipt.exit_observed = report.exit.observed;
        if (report.exit.observed) {
          facts.exitCode = report.exit.code ?? "UNKNOWN";
          facts.forcedExit = report.exit.forced;
        }
        await draining;
        facts.replyMatches = reply
          ? reply.includes(task) && /\bdraft\b/.test(reply)
          : "UNKNOWN";
        const success =
          report.outcome === "PASS" &&
          report.tool_calls === 1 &&
          report.tool_failures === 0 &&
          report.permissions_allowed === 1 &&
          gate.stats().reads === 1 &&
          facts.replyMatches === true;
        receipt = {
          state: success
            ? "closed"
            : report.exit.observed
              ? "failed"
              : "unknown",
          turn_state: success
            ? "completed"
            : report.session_state === "unknown"
              ? "unknown"
              : "failed",
          tokens: null,
          exit_observed: report.exit.observed,
          fault: success ? null : (report.fault ?? "DSH_TASK_INCOMPLETE"),
        };
      } finally {
        // Resolves even when the host exits before connecting. Dispose only our observer.
        await bridge.abort();
        const observer = await relay.catch(() => undefined);
        await observer?.dispose();
      }
    } finally {
      try {
        await bridge?.abort();
      } finally {
        decisions.finishDsh(
          runtime,
          instance,
          receipt,
          receipt.exit_observed && typeof facts.forcedExit === "boolean"
            ? {
                instance_id: instance,
                code:
                  typeof facts.exitCode === "number" ? facts.exitCode : null,
                forced: facts.forcedExit,
              }
            : undefined,
        );
      }
    }
  }
  return {
    target: "deepseek_harness" as const,
    launcher: { fingerprint, taskProfile: profile },
    reads: gate.stats,
    execute(controlToken: string) {
      if (work) reject(409, "EXECUTION_ALREADY_STARTED");
      const result = execute(controlToken);
      // Keep completion separate from the command result: a failed command still permits release.
      work = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    async close() {
      closing = true;
      try {
        await work;
      } finally {
        await gate.close();
      }
    },
  };
}
