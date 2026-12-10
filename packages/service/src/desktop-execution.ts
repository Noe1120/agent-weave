import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { mkdir, lstat, readdir, writeFile, rename } from "node:fs/promises";
import { assertLocalRoot } from "./broker-paths.ts";
import { CoreService } from "./service.ts";
import type { WorkspaceService } from "./workspace-service.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import { OwnerTaskAuthorizations } from "./owner-task-authorizations.ts";
import {
  openOwnerCodexTask,
  type OwnerTaskBridge,
} from "./owner-codex-task.ts";
import { officialCodexRelayLauncher } from "./codex-relay-launcher.ts";
import type { CodexLauncher } from "./codex-app-server.ts";
import { loadPinned, type PinnedClient } from "./pinned-clients.ts";
import { reject } from "./workspace-auth.ts";
import { uuid } from "./adapter-contract.ts";
import type { Action, Grant, Policy, Resource } from "./domain.ts";

import { openOwnerDshTask, type DshHost } from "./owner-dsh-task.ts";
type Assembly =
  | (Awaited<ReturnType<typeof openOwnerCodexTask>> & { target: "codex" })
  | Awaited<ReturnType<typeof openOwnerDshTask>>;
type LauncherFactory = (
  bridge: OwnerTaskBridge,
  dataRoot: string,
  pin: PinnedClient,
) => CodexLauncher;
interface Prepared {
  project: string;
  member: string;
  task: string;
  runtime: string;
  scope: string;
  token: string;
  clientVersion: string;
  grant: string;
  run: string;
  assembly: Assembly;
  connection?: { id: string; token: string };
  started: boolean;
  facts: {
    launches: number;
    turnCount: number | "UNKNOWN";
    rejectedRuns: number;
    exitCode: number | "UNKNOWN";
    forcedExit: boolean | "UNKNOWN";
    preparedLaunches: number;
    queries: number;
    writes: number;
    replyMatches: boolean | "UNKNOWN";
  };
  releasePending?: boolean;
  closing?: Promise<void>;
}
const controlActions: Action[] = [
  "adapter_configure",
  "adapter_read",
  "runtime_control",
  "read_resource",
];
function fields(value: unknown, keys: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(value, k))
  )
    reject(400, "INVALID_REQUEST");
  return value as Record<string, unknown>;
}

/**
 * Owner-initiated execution for one task at a time. Preparing opens the
 * trusted assembly (a loopback read gate) and launches nothing; only an
 * explicit approve-and-run starts the pinned client, once, with no retry.
 */
export class DesktopExecution {
  private readonly w: WorkspaceService;
  private readonly core: CoreService;
  private readonly root: string;
  private readonly clientsFile: string;
  private readonly factory: LauncherFactory;
  private readonly dshHost: DshHost | undefined;
  private prepared: Prepared | undefined;
  private busy = false;
  constructor(
    w: WorkspaceService,
    options: {
      root: string;
      clientsFile: string;
      launcher?: LauncherFactory;
      dshHost?: DshHost;
    },
  ) {
    this.w = w;
    this.dshHost = options.dshHost;
    this.core = new CoreService(w.store, w.now);
    this.root = resolve(options.root);
    this.clientsFile = options.clientsFile;
    this.factory = options.launcher ?? officialLauncher;
  }
  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy) reject(409, "EXECUTION_BUSY");
    this.busy = true;
    try {
      return await work();
    } finally {
      this.busy = false;
    }
  }
  progress(owner: string) {
    if (!this.prepared) return this.view(owner);
    const changes = () =>
      Number(this.w.store.db.prepare("SELECT total_changes() n").get()!.n);
    const before = changes();
    try {
      return this.view(owner);
    } finally {
      if (this.prepared) {
        this.prepared.facts.queries++;
        this.prepared.facts.writes += changes() - before;
      }
    }
  }
  view(owner: string) {
    this.w.auth.authorize(owner);
    const p = this.prepared;
    if (!p) return { state: "idle" as const };
    // Until the owner approves there is no decision record, which is not an error.
    const receipt = p.started
      ? new OwnerTaskAuthorizations(this.w).read(owner, p.project, p.runtime)
      : null;
    return {
      state: p.started ? ("started" as const) : ("prepared" as const),
      project_id: p.project,
      task_id: p.task,
      member_id: p.member,
      target: p.assembly.target,
      client_version: p.clientVersion,
      runtime_id: p.runtime,
      configuration_fingerprint: p.assembly.launcher.fingerprint,
      route: p.assembly.launcher.taskProfile?.route ?? null,
      model: p.assembly.launcher.taskProfile?.model ?? null,
      connection_id: p.connection?.id ?? null,
      reads: p.assembly.reads(),
      receipt,
    };
  }
  prepare(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    const q = fields(value, ["project_id", "task_id"]);
    if (!uuid(q.project_id) || !uuid(q.task_id)) reject(400, "INVALID_REQUEST");
    return this.exclusive(async () => {
      if (this.prepared) reject(409, "EXECUTION_ALREADY_PREPARED");
      const project = q.project_id as string,
        task = q.task_id as string;
      const draft = this.w.store.db
        .prepare(
          "SELECT d.assignee_id member, d.state, m.client, m.state member_state FROM workspace_drafts d LEFT JOIN workspace_members m ON m.id=d.assignee_id WHERE d.id=? AND d.project_id=?",
        )
        .get(task, project) as
        | {
            member: string | null;
            state: string;
            client: string | null;
            member_state: string | null;
          }
        | undefined;
      if (!draft || draft.state !== "draft") reject(404, "NOT_FOUND_OR_DENIED");
      if (!draft.member || draft.member_state !== "active")
        reject(409, "TASK_NEEDS_ACTIVE_ASSIGNEE");
      if (draft.client !== "codex" && draft.client !== "deepseek_harness")
        reject(409, "CLIENT_NOT_SUPPORTED");
      const [pin] = await loadPinned(this.clientsFile, draft.client);
      if (!pin) reject(409, "CLIENT_NOT_PINNED");
      if (pin.state !== "pinned_match") reject(409, "CLIENT_PIN_MISMATCH");
      if (draft.client === "deepseek_harness" && !this.dshHost)
        reject(409, "DSH_HOST_NOT_CONFIGURED");
      const ids = {
        runtime: randomUUID(),
        readGrant: randomUUID(),
        acceptance: randomUUID(),
      };
      const dataRoot = join(this.root, ids.runtime);
      const facts: Prepared["facts"] = {
        launches: 0,
        turnCount: 0,
        rejectedRuns: 0,
        exitCode: "UNKNOWN",
        forcedExit: "UNKNOWN",
        preparedLaunches: 0,
        queries: 0,
        writes: 0,
        replyMatches: "UNKNOWN",
      };
      let assembly: Assembly;
      assertLocalRoot(dataRoot);
      await mkdir(join(dataRoot, "client"), { recursive: true });
      await mkdir(join(dataRoot, "bridge"), { recursive: true });
      if (draft.client === "deepseek_harness") {
        assembly = await openOwnerDshTask({
          core: this.core,
          workspace: this.w,
          project,
          task,
          runtime: ids.runtime,
          pin: pin.client,
          dataRoot,
          readGrant: {
            id: ids.readGrant,
            resource_ids: [task, ids.acceptance],
          },
          connection: () => this.prepared?.connection,
          host: this.dshHost!,
          facts,
        });
      } else
        assembly = {
          target: "codex",
          ...(await openOwnerCodexTask({
            core: this.core,
            workspace: this.w,
            project_id: project,
            task_id: task,
            readGrant: {
              id: ids.readGrant,
              resource_ids: [task, ids.acceptance],
            },
            connectionToken: () => this.prepared?.connection?.token ?? "",
            bridgeDataRoot: join(dataRoot, "bridge"),
            egress: {
              provider_fingerprint: createHash("sha256")
                .update(
                  JSON.stringify([
                    pin.client.provider_id,
                    pin.client.route,
                    pin.client.model,
                  ]),
                )
                .digest("hex"),
              expires_at: new Date(this.w.now() + 300000).toISOString(),
            },
            launcher: (bridge) => {
              const launcher = this.factory(
                bridge,
                join(dataRoot, "client"),
                pin.client,
              );
              return {
                ...launcher,
                async launch(allowed) {
                  facts.launches++;
                  facts.turnCount = "UNKNOWN";
                  const handle = await launcher.launch(allowed);
                  void handle.closed.then(
                    (exit) => {
                      facts.turnCount = exit.statistics.generation;
                      if (exit.exit_observed) {
                        facts.exitCode = exit.code ?? "UNKNOWN";
                        facts.forcedExit = exit.forced;
                      }
                      const reply = exit.statistics.turn?.last_agent_message;
                      if (reply != null)
                        facts.replyMatches =
                          reply.includes(task) && /\bdraft\b/.test(reply);
                    },
                    () => {
                      facts.replyMatches = "UNKNOWN";
                    },
                  );
                  return handle;
                },
              };
            },
            controller: { now: this.w.now, monitorMs: 250, turnMs: 150000 },
          })),
        };
      try {
        this.w.auth.authorize(owner, csrf);
        const control = this.provision(
          project,
          draft.member,
          task,
          ids,
          draft.client,
        );
        facts.preparedLaunches = facts.launches;
        this.prepared = {
          facts,
          project,
          member: draft.member,
          task,
          runtime: ids.runtime,
          ...control,
          assembly,
          clientVersion: pin.client.client_version,
          started: false,
        };
      } catch (error) {
        await assembly.close();
        throw error;
      }
      return this.view(owner);
    });
  }
  /**
   * The control identity is the desktop service's own, in its own database:
   * one active run, a policy and a grant scoped to this runtime, its scope and
   * this one task. It never reaches the client; the bridge holds only the gate.
   */
  private provision(
    project: string,
    member: string,
    task: string,
    ids: { runtime: string; readGrant: string; acceptance: string },
    client: string,
  ) {
    const s = this.w.store,
      { runtime, readGrant, acceptance } = ids,
      scope = randomUUID(),
      run = randomUUID(),
      policy = randomUUID(),
      grant = randomUUID(),
      domain = project + ":desktop-execution";
    const resources = [task, acceptance, scope, runtime];
    return s.transaction(() => {
      if (
        !s.db
          .prepare(
            "SELECT 1 FROM workspace_drafts d JOIN workspace_members m ON m.id=d.assignee_id AND m.project_id=d.project_id WHERE d.id=? AND d.project_id=? AND d.state='draft' AND m.id=? AND m.state='active' AND m.client=?",
          )
          .get(task, project, member, client)
      )
        reject(409, "TASK_NEEDS_ACTIVE_ASSIGNEE");
      s.putRun({
        id: run,
        project_id: project,
        epoch: "1",
        native_binding: "desktop/" + runtime,
        state: "active",
      });
      const p: Policy = {
        id: policy,
        project_id: project,
        member_id: member,
        revision: "1",
        active: true,
        actions: controlActions,
        resource_ids: resources,
      };
      s.putPolicy(p);
      const g: Grant = {
        id: grant,
        project_id: project,
        member_id: member,
        policy_id: policy,
        policy_revision: "1",
        run_id: run,
        run_epoch: "1",
        native_binding: "desktop/" + runtime,
        domain,
        actions: controlActions,
        resource_ids: resources,
        state: "active",
        expires_at: new Date(this.w.now() + 900000).toISOString(),
      };
      const token = s.issueGrant(g);
      const existing = s.getResource(task);
      if (existing) reject(409, "TASK_ALREADY_PREPARED");
      // The resource projection carries only status and references, never the draft's text.
      s.putResource({
        id: acceptance,
        project_id: project,
        kind: "acceptance",
        revision: "1",
        domain,
        acl: [grant, readGrant],
        dependencies: [],
        data: { state: "confirmed", criteria_refs: [] },
      });
      const taskResource: Resource = {
        id: task,
        project_id: project,
        kind: "task",
        revision: "1",
        domain,
        acl: [grant, readGrant],
        dependencies: [acceptance],
        data: {
          status: "draft",
          candidate_ref: null,
          inputs_valid: true,
          acceptance_ref: { id: acceptance, revision: "1" },
        },
      };
      s.putResource(taskResource);
      s.putResource({
        id: scope,
        project_id: project,
        kind: "scope",
        revision: "1",
        domain,
        acl: [grant],
        dependencies: [task, acceptance],
        data: { task_ids: [task], evidence_ids: [] },
      });
      return { scope, token, run, grant };
    });
  }
  private retire(ids: { run: string; grant: string }) {
    const s = this.w.store;
    s.transaction(() => {
      const g = s.getGrant(ids.grant);
      if (g) s.updateGrant({ ...g, state: "revoked" });
      const r = s.getRun(ids.run);
      if (r) s.putRun({ ...r, state: "closed" });
    });
  }
  invite(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    fields(value, ["runtime_id"]);
    return this.exclusive(async () => {
      const p = this.current(value);
      if (p.releasePending) reject(409, "EXECUTION_CLOSING");
      if (p.connection) reject(409, "CONNECTION_EXISTS");
      const reg = new ConnectionRegistry(this.w);
      const member = this.w.store.db
        .prepare(
          "SELECT revision FROM workspace_members WHERE id=? AND project_id=?",
        )
        .get(p.member, p.project) as { revision: string } | undefined;
      if (!member) reject(404, "NOT_FOUND_OR_DENIED");
      const fp = p.assembly.launcher.fingerprint;
      const invite = reg.invite(owner, csrf, {
        project_id: p.project,
        member_id: p.member,
        action_id: randomUUID(),
        expected_member_revision: member.revision,
        configuration_fingerprint: fp,
      });
      // The platform redeems for its own owned instance; the invitation never leaves this process.
      const redeemed = reg.redeem(invite.invitation_token, {
        connection_id: invite.connection_id,
        action_id: randomUUID(),
        configuration_fingerprint: fp,
      });
      p.connection = {
        id: redeemed.connection_id,
        token: redeemed.connection_token,
      };
      return this.view(owner);
    });
  }
  run(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    const q = fields(value, ["runtime_id", "soft_tokens"]);
    if (
      typeof q.soft_tokens !== "number" ||
      !Number.isSafeInteger(q.soft_tokens) ||
      q.soft_tokens < 1 ||
      q.soft_tokens > 30000
    )
      reject(400, "INVALID_REQUEST");
    return this.exclusive(async () => {
      const p = this.current(value);
      if (p.releasePending) reject(409, "EXECUTION_CLOSING");
      if (!p.connection) reject(409, "CONNECTION_REQUIRED");
      if (p.started) {
        p.facts.rejectedRuns++;
        reject(409, "EXECUTION_ALREADY_STARTED");
      }
      const profile = p.assembly.launcher.taskProfile;
      if (!profile) reject(409, "CLIENT_NOT_PINNED");
      new OwnerTaskAuthorizations(this.w).approve(owner, csrf, {
        project_id: p.project,
        runtime_id: p.runtime,
        task_id: p.task,
        connection_id: p.connection.id,
        target: p.assembly.target,
        configuration_fingerprint: p.assembly.launcher.fingerprint,
        route: profile.route,
        model: profile.model,
        soft_tokens: q.soft_tokens,
        expires_at: new Date(this.w.now() + 240000).toISOString(),
      });
      // Marked before start: a failed launch consumes the approval and is never retried.
      p.started = true;
      if (p.assembly.target === "deepseek_harness") {
        await p.assembly.execute(p.token);
        return this.view(owner);
      }
      const gw = p.assembly.gateway;
      await gw.command(p.token, "codex", "start", {
        project_id: p.project,
        runtime_id: p.runtime,
        scope_id: p.scope,
        action_id: randomUUID(),
        expected_revision: "0",
        configuration_fingerprint: p.assembly.launcher.fingerprint,
      });
      const live = gw.read(p.token, p.project, p.runtime);
      if (live.state === "ready")
        await gw.command(p.token, "codex", "approved-turn", {
          project_id: p.project,
          runtime_id: p.runtime,
          task_id: p.task,
          action_id: randomUUID(),
          expected_revision: live.revision,
          instruction_profile: "synthetic_task_get/1",
        });
      return this.view(owner);
    });
  }
  release(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    fields(value, ["runtime_id"]);
    return this.exclusive(async () => {
      const p = this.current(value);
      p.releasePending = true;
      const closed = await this.close(p).then(
        () => true,
        () => false,
      );
      const receipt = p.started
        ? new OwnerTaskAuthorizations(this.w).read(owner, p.project, p.runtime)
        : null;
      const root = assertLocalRoot(join(this.root, p.runtime));
      const report = {
        release_completed: closed,
        target: p.assembly.target,
        launch_attempts_after_prepare: p.facts.preparedLaunches,
        launch_attempts: p.facts.launches,
        turns: p.facts.turnCount,
        rejected_repeat_runs: p.facts.rejectedRuns,
        task_reads: p.assembly.reads().reads,
        progress_queries: p.facts.queries,
        progress_writes: p.facts.queries ? p.facts.writes : "UNKNOWN",
        receipt: {
          decision: receipt?.state ?? "none",
          execution: receipt?.execution?.state ?? "UNKNOWN",
          turn_state: receipt?.execution?.turn_state ?? "UNKNOWN",
          tokens: receipt?.execution?.tokens ?? "UNKNOWN",
        },
        exit_observed: receipt?.execution?.exit_observed || "UNKNOWN",
        exit_code: p.facts.exitCode,
        forced_exit: p.facts.forcedExit,
        reply_matches: p.facts.replyMatches,
        residual_config_files: await residualConfigs(root),
        original_processes_unchanged: "UNKNOWN",
        source_config_unchanged: "UNKNOWN",
        amount: "UNKNOWN",
      };
      const path = join(root, "release-report.json");
      const temporary = path + "." + randomUUID();
      await writeFile(temporary, JSON.stringify(report, null, 2) + "\n", {
        flag: "wx",
      });
      await rename(temporary, path);
      if (!closed) reject(409, "EXECUTION_RELEASE_INCOMPLETE");
      this.prepared = undefined;
      return { state: "idle" as const, report, report_path: path };
    });
  }
  private current(value: unknown) {
    const id = (value as { runtime_id: unknown }).runtime_id;
    if (!uuid(id) || this.prepared?.runtime !== id)
      reject(404, "NOT_FOUND_OR_DENIED");
    return this.prepared!;
  }
  private close(p: Prepared) {
    p.closing ??= (async () => {
      try {
        await p.assembly.close();
      } finally {
        this.retire(p);
      }
    })();
    return p.closing;
  }
  /** Service shutdown: release whatever is prepared; never leaves an owned client running. */
  async dispose() {
    if (this.prepared) await this.close(this.prepared);
  }
}

/** Count only the known credential-copy locations in this run. Never open their contents. */
async function residualConfigs(root: string) {
  let count = 0;
  try {
    for (const [section, prefix, parts] of [
      ["bridge", "owned-bridge-", ["bridge.json"]],
      ["client", "codex-init-", ["home", "config.toml"]],
    ] as const) {
      const dir = join(root, section);
      if (
        !(await lstat(root)).isDirectory() ||
        !(await lstat(dir)).isDirectory()
      )
        return "UNKNOWN";
      for (const name of await readdir(dir)) {
        if (!name.startsWith(prefix)) return "UNKNOWN";
        let at = join(dir, name);
        for (const part of parts) {
          if (!(await lstat(at)).isDirectory()) return "UNKNOWN";
          at = join(at, part);
        }
        try {
          await lstat(at);
          count++;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
      }
    }
    return count;
  } catch {
    return "UNKNOWN";
  }
}

/** The pinned Codex install as a trusted relay launcher; reads the provider block only at launch. */
const officialLauncher: LauncherFactory = (bridge, dataRoot, pin) => {
  const exe = pin.files.find((f) => /(^|[\\/])codex\.exe$/i.test(f.path));
  if (!exe) throw new Error("CLIENT_NOT_PINNED");
  const installation = dirname(resolve(pin.installation_root, exe.path));
  const home = process.env.USERPROFILE;
  if (
    !home ||
    !isAbsolute(home) ||
    !pin.provider_id ||
    !pin.model ||
    !pin.route
  )
    reject(409, "CLIENT_PROFILE_MISMATCH");
  const launcher = officialCodexRelayLauncher(
    {
      installation_root: installation,
      data_root: dataRoot,
      client_version: pin.client_version,
      executable_sha256: exe.sha256,
      provider_reuse: {
        source_config: join(home, ".codex", "config.toml"),
        provider_id: pin.provider_id,
      },
      code_mode: { direct_only_tool_namespaces: ["mcp__agent_weave_probe"] },
    },
    bridge,
  );
  if (
    launcher.taskProfile?.route !== pin.route ||
    launcher.taskProfile.model !== pin.model
  )
    reject(409, "CLIENT_PROFILE_MISMATCH");
  return launcher;
};
