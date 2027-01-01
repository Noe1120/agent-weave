import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { mkdir, lstat, readdir } from "node:fs/promises";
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
import { executionPage, type HistoryFilters } from "./execution-center.ts";
import { publishReport } from "./release-report.ts";
import {
  attempt,
  blockedTask,
  changePhase,
  createAttempt,
  currentDraft,
  hasUnconfirmedExit,
  projectionRevision,
  retireAttempt,
  type DraftBinding,
  type Phase,
  type ReleaseSummary,
} from "./desktop-attempt.ts";
import type { Action, Grant, Policy, Resource } from "./domain.ts";

import { openOwnerDshTask, type DshHost } from "./owner-dsh-task.ts";
type Assembly =
  | Awaited<ReturnType<typeof openOwnerCodexTask>>
  | Awaited<ReturnType<typeof openOwnerDshTask>>;
type LauncherFactory = (
  bridge: OwnerTaskBridge,
  dataRoot: string,
  pin: PinnedClient,
) => CodexLauncher;
interface Prepared extends DraftBinding {
  runtime: string;
  scope: string;
  token: string;
  clientVersion: string;
  assembly: Assembly;
  connection?: { id: string; token: string };
  phase: Phase;
  work?: Promise<void>;
  listeners: Set<() => void>;
  facts: {
    launches: number;
    launched: boolean;
    turnCount: number | "UNKNOWN";
    rejectedRuns: number;
    exitCode: number | "UNKNOWN";
    forcedExit: boolean | "UNKNOWN";
    preparedLaunches: number;
    queries: number;
    writes: number;
    replyMatches: boolean | "UNKNOWN";
  };
  releasing?: boolean;
  reportState?: "pending" | "saved";
  closing?: Promise<boolean>;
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
 * Each task owns its own assembly. Preparing opens the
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
  private readonly instances = new Map<string, Prepared>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly queue: Prepared[] = [];
  private queueCheck: NodeJS.Timeout | undefined;
  private readonly activeMembers = new Set<string>();
  private readonly concurrency: number;
  private disposed = false;
  constructor(
    w: WorkspaceService,
    options: {
      root: string;
      clientsFile: string;
      launcher?: LauncherFactory;
      dshHost?: DshHost;
      concurrency?: number;
    },
  ) {
    this.w = w;
    this.concurrency = options.concurrency ?? 1;
    if (
      !Number.isSafeInteger(this.concurrency) ||
      this.concurrency < 1 ||
      this.concurrency > 8
    )
      throw new RangeError("EXECUTION_CONCURRENCY");
    this.dshHost = options.dshHost;
    this.core = new CoreService(w.store, w.now);
    this.root = resolve(options.root);
    this.clientsFile = options.clientsFile;
    this.factory = options.launcher ?? officialLauncher;
  }
  private async exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (this.disposed) reject(409, "EXECUTION_CLOSING");
    if (this.pending.has(key)) reject(409, "EXECUTION_BUSY");
    const operation = work();
    this.pending.set(key, operation);
    try {
      return await operation;
    } finally {
      this.pending.delete(key);
    }
  }
  list(
    owner: string,
    project: string,
    history: boolean,
    before: string | null,
    filters?: HistoryFilters,
  ) {
    this.w.auth.authorize(owner);
    const positions = new Map<string, number>();
    if (!history)
      for (const item of this.queue) {
        if (item.project === project)
          positions.set(item.runtime, positions.size + 1);
      }
    return executionPage(this.w, project, history, before, positions, filters);
  }
  private findTask(task?: string) {
    if (!task && this.instances.size > 1) reject(400, "TASK_ID_REQUIRED");
    for (const p of this.instances.values())
      if (!task || p.task === task) return p;
    return undefined;
  }
  async progress(
    owner: string,
    task?: string,
    since?: string,
    signal?: AbortSignal,
  ) {
    this.w.auth.authorize(owner);
    if (task !== undefined && !uuid(task)) reject(400, "INVALID_REQUEST");
    if (
      since !== undefined &&
      (!task ||
        !uuid(since.slice(0, 36)) ||
        ![":queued", ":running"].includes(since.slice(36)))
    )
      reject(400, "INVALID_REQUEST");
    const p = this.findTask(task);
    if (!p) return this.view(owner, task);
    if (
      since === p.runtime + ":" + p.phase &&
      (p.phase === "queued" || p.phase === "running")
    ) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(deadline);
          signal?.removeEventListener("abort", finish);
          p.listeners.delete(finish);
          resolve();
        };
        const deadline = setTimeout(finish, 5000);
        p.listeners.add(finish);
        signal?.addEventListener("abort", finish, { once: true });
        if (signal?.aborted) finish();
      });
      if (!this.instances.has(p.runtime)) return this.view(owner, task);
    }
    const changes = () =>
      Number(this.w.store.db.prepare("SELECT total_changes() n").get()!.n);
    const before = changes();
    try {
      return this.view(owner, p.task);
    } finally {
      p.facts.queries++;
      p.facts.writes += changes() - before;
    }
  }
  view(owner: string, task?: string) {
    this.w.auth.authorize(owner);
    const p = this.findTask(task);
    if (!p)
      return (
        (task ? blockedTask(this.w.store, task) : undefined) ?? {
          state: "idle" as const,
        }
      );
    if (p.reportState === "saved") {
      const blocked = blockedTask(this.w.store, p.task);
      if (blocked) return blocked;
    }
    // Until the owner approves there is no decision record, which is not an error.
    const started = p.phase !== "prepared" && p.phase !== "invited";
    const receipt = started
      ? new OwnerTaskAuthorizations(this.w).read(owner, p.project, p.runtime)
      : null;
    return {
      state: started ? ("started" as const) : ("prepared" as const),
      phase:
        p.reportState === "pending" ? ("report_pending" as const) : p.phase,
      stale: !currentDraft(this.w.store, p),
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
    return this.exclusive(q.task_id, async () => {
      const project = q.project_id as string,
        task = q.task_id as string;
      if (this.findTask(task)) reject(409, "EXECUTION_ALREADY_PREPARED");
      const draft = this.w.store.db
        .prepare(
          "SELECT d.assignee_id member, d.title, m.name memberName, d.state, d.revision, m.client, m.revision member_revision, m.state member_state FROM workspace_drafts d LEFT JOIN workspace_members m ON m.id=d.assignee_id AND m.project_id=d.project_id WHERE d.id=? AND d.project_id=?",
        )
        .get(task, project) as
        | {
            member: string | null;
            title: string;
            memberName: string;
            revision: string;
            member_revision: string;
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
        launched: false,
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
          connection: () => this.instances.get(ids.runtime)?.connection,
          host: this.dshHost!,
          facts,
        });
      } else
        assembly = await openOwnerCodexTask({
          core: this.core,
          workspace: this.w,
          project_id: project,
          task_id: task,
          readGrant: {
            id: ids.readGrant,
            resource_ids: [task, ids.acceptance],
          },
          connectionToken: () =>
            this.instances.get(ids.runtime)?.connection?.token ?? "",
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
                facts.launched = true;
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
        });
      try {
        this.w.auth.authorize(owner, csrf);
        if (this.disposed) reject(409, "EXECUTION_CLOSING");
        const binding: DraftBinding = {
          project,
          member: draft.member,
          task,
          client: draft.client,
          draftRevision: draft.revision,
          memberRevision: draft.member_revision,
        };
        const control = this.provision(
          { ...binding, title: draft.title, memberName: draft.memberName },
          ids,
        );
        facts.preparedLaunches = facts.launches;
        this.instances.set(ids.runtime, {
          facts,
          ...binding,
          runtime: ids.runtime,
          ...control,
          assembly,
          clientVersion: pin.client.client_version,
          phase: "prepared",
          listeners: new Set(),
        });
      } catch (error) {
        await assembly.close();
        throw error;
      }
      return this.view(owner, task);
    });
  }
  /**
   * The control identity is the desktop service's own, in its own database:
   * one active run, a policy and a grant scoped to this runtime, its scope and
   * this one task. It never reaches the client; the bridge holds only the gate.
   */
  private provision(
    binding: DraftBinding & { title: string; memberName: string },
    ids: { runtime: string; readGrant: string; acceptance: string },
  ) {
    const s = this.w.store,
      { project, member, task } = binding,
      { runtime, readGrant, acceptance } = ids,
      scope = randomUUID(),
      run = randomUUID(),
      policy = randomUUID(),
      grant = randomUUID(),
      domain = project + ":desktop-execution";
    const resources = [task, acceptance, scope, runtime];
    return s.transaction(() => {
      if (!currentDraft(s, binding)) reject(409, "EXECUTION_TASK_CHANGED");
      const revision = projectionRevision(s, project, s.getResource(task));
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
      createAttempt(s, {
        ...binding,
        runtime,
        grant,
        readGrant,
        run,
        preparedAt: this.w.now(),
        phase: "prepared",
      });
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
        revision,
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
      return { scope, token };
    });
  }
  private notify(p: Prepared, phase: Phase) {
    p.phase = phase;
    for (const wake of p.listeners) wake();
  }
  async invite(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    fields(value, ["runtime_id"]);
    const p = this.current(value);
    return this.exclusive(p.task, async () => {
      if (p.releasing) reject(409, "EXECUTION_CLOSING");
      if (p.connection) reject(409, "CONNECTION_EXISTS");
      p.connection = this.w.store.transaction(() => {
        if (!currentDraft(this.w.store, p))
          reject(409, "EXECUTION_TASK_CHANGED");
        const registration = new ConnectionRegistry(this.w).registerExecution(
          p.project,
          p.member,
          p.memberRevision,
          p.runtime,
          p.assembly.launcher.fingerprint,
        );
        changePhase(this.w.store, p.runtime, "invited", this.w.now());
        return registration;
      });
      this.notify(p, "invited");
      return this.view(owner, p.task);
    });
  }
  async run(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    const q = fields(value, ["runtime_id", "soft_tokens"]);
    if (
      typeof q.soft_tokens !== "number" ||
      !Number.isSafeInteger(q.soft_tokens) ||
      q.soft_tokens < 1 ||
      q.soft_tokens > 30000
    )
      reject(400, "INVALID_REQUEST");
    const p = this.current(value);
    return this.exclusive(p.task, async () => {
      if (p.releasing) reject(409, "EXECUTION_CLOSING");
      if (!p.connection) reject(409, "CONNECTION_REQUIRED");
      if (p.phase !== "invited") {
        p.facts.rejectedRuns++;
        reject(409, "EXECUTION_ALREADY_STARTED");
      }
      if (!currentDraft(this.w.store, p)) reject(409, "EXECUTION_TASK_CHANGED");
      if (hasUnconfirmedExit(this.w.store, p.member))
        reject(409, "EXECUTION_EXIT_UNKNOWN");
      const profile = p.assembly.launcher.taskProfile;
      if (!profile) reject(409, "CLIENT_NOT_PINNED");
      new OwnerTaskAuthorizations(this.w).approve(
        owner,
        csrf,
        {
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
        },
        p.runtime,
      );
      this.notify(p, "queued");
      this.queue.push(p);
      this.pump();
      return this.view(owner, p.task);
    });
  }
  private pump() {
    clearTimeout(this.queueCheck);
    while (!this.disposed && this.activeMembers.size < this.concurrency) {
      const index = this.queue.findIndex(
        (item) => !this.activeMembers.has(item.member),
      );
      if (index < 0) break;
      const p = this.queue.splice(index, 1)[0]!;
      this.activeMembers.add(p.member);
      p.work = this.execute(p)
        .catch(() => {
          // Persistence or lifecycle failure. Never dispatch this member again without recovery.
          this.notify(p, "unknown");
          console.error("DESKTOP_EXECUTION_UNCONFIRMED");
        })
        .finally(() => {
          if (p.phase !== "unknown") this.activeMembers.delete(p.member);
          this.pump();
        });
    }
    // A blocked slot may outlive the next approval, even with the window closed.
    if (!this.disposed && this.queue.length) {
      this.queueCheck = setTimeout(() => this.checkWaiting(), 1000);
    }
  }
  private checkWaiting() {
    const decisions = new OwnerTaskAuthorizations(this.w);
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const p = this.queue[i]!;
      try {
        if (decisions.inspect(p.project, p.runtime).state === "approved")
          continue;
        changePhase(this.w.store, p.runtime, "failed", this.w.now());
        this.notify(p, "failed");
      } catch {
        this.notify(p, "unknown");
        console.error("DESKTOP_QUEUE_CHECK_FAILED");
      }
      this.queue.splice(i, 1);
    }
    this.pump();
  }
  private async execute(p: Prepared) {
    const decisions = new OwnerTaskAuthorizations(this.w);
    const store = this.w.store;
    if (
      decisions.inspect(p.project, p.runtime).state !== "approved" ||
      hasUnconfirmedExit(store, p.member)
    ) {
      changePhase(store, p.runtime, "failed", this.w.now());
      this.notify(p, "failed");
      return;
    }
    changePhase(store, p.runtime, "running", this.w.now());
    this.notify(p, "running");
    let commandFailed = false;
    try {
      await p.assembly.execute(p.token, p.runtime, p.scope);
    } catch {
      commandFailed = true;
    }
    const receipt = decisions.inspect(p.project, p.runtime).execution;
    const success =
      !commandFailed &&
      receipt?.state === "closed" &&
      receipt.turn_state === "completed" &&
      receipt.exit_observed &&
      !receipt.fault &&
      p.assembly.reads().reads === 1 &&
      p.facts.replyMatches === true;
    const phase = success
      ? "finished"
      : p.facts.launched && !receipt?.exit_observed
        ? "unknown"
        : "failed";
    changePhase(store, p.runtime, phase, this.w.now());
    this.notify(p, phase);
    if (phase === "unknown") retireAttempt(this.w, p.runtime, "unknown");
  }
  async cancelQueued(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    const q = fields(value, ["project_id", "runtime_id"]);
    const p = this.current(q);
    if (p.project !== q.project_id) reject(404, "NOT_FOUND_OR_DENIED");
    // No await before release removes the item synchronously from the queue.
    if (p.phase !== "queued" || !this.queue.includes(p))
      reject(409, "EXECUTION_NOT_QUEUED");
    return this.release(owner, csrf, { runtime_id: p.runtime });
  }
  async release(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    fields(value, ["runtime_id"]);
    const p = this.current(value);
    return this.exclusive(p.task, async () => {
      // A saved report can coexist with a retained instance only when exit is unconfirmed.
      if (p.reportState === "saved")
        reject(409, "EXECUTION_RELEASE_INCOMPLETE");
      if (p.phase === "queued" && !p.closing)
        new OwnerTaskAuthorizations(this.w).revoke(owner, csrf, {
          project_id: p.project,
          runtime_id: p.runtime,
        });
      await this.close(p, true);
      p.reportState = "pending";
      const saved = await this.saveReport(p.runtime);
      if (!saved.report.release_completed)
        reject(409, "EXECUTION_RELEASE_INCOMPLETE");
      return { state: "idle" as const, ...saved };
    });
  }
  async retryReport(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    const { project_id, runtime_id } = fields(value, [
      "project_id",
      "runtime_id",
    ]);
    if (!uuid(project_id) || !uuid(runtime_id)) reject(400, "INVALID_REQUEST");
    const row = attempt(this.w.store, runtime_id);
    if (row?.project_id !== project_id || row.data.project !== project_id)
      reject(404, "NOT_FOUND_OR_DENIED");
    return this.exclusive(row.data.task, async () => {
      const saved = await this.saveReport(runtime_id);
      if (saved.report.release_completed)
        return { state: "idle" as const, ...saved };
      return {
        state: "blocked" as const,
        phase: "unknown" as const,
        project_id,
        task_id: row.data.task,
        blocking_task_id: row.data.task,
        ...saved,
      };
    });
  }
  private async saveReport(runtime: string) {
    const saved = await publishReport(this.w.store, this.root, runtime);
    const p = this.instances.get(runtime);
    if (p) p.reportState = "saved";
    if (p && saved.report.release_completed) {
      this.instances.delete(runtime);
      for (const wake of p.listeners) wake();
    }
    return saved;
  }
  private current(value: unknown) {
    const id = (value as { runtime_id: unknown }).runtime_id;
    const p = uuid(id) ? this.instances.get(id) : undefined;
    if (!p) reject(404, "NOT_FOUND_OR_DENIED");
    return p;
  }
  private close(p: Prepared, saveReport = false) {
    p.releasing = true;
    const index = this.queue.indexOf(p);
    if (index >= 0) this.queue.splice(index, 1);
    p.closing ??= (async () => {
      let closed = false;
      let summary: ReleaseSummary | undefined;
      try {
        const settled = await Promise.allSettled([p.assembly.close(), p.work]);
        const receipt =
          p.phase === "prepared" || p.phase === "invited"
            ? null
            : new OwnerTaskAuthorizations(this.w).inspect(p.project, p.runtime);
        closed =
          settled.every((r) => r.status === "fulfilled") &&
          p.phase !== "unknown" &&
          p.phase !== "running";
        if (saveReport)
          summary = {
            decision: receipt?.state ?? "none",
            task_reads: p.assembly.reads().reads,
            tokens: receipt?.execution?.tokens ?? null,
            exit_observed:
              receipt?.execution?.exit_observed === true ? true : null,
            reply_matches:
              typeof p.facts.replyMatches === "boolean"
                ? p.facts.replyMatches
                : null,
            release_completed: closed,
            file_saved: false,
            pending: {
              launch_attempts_after_prepare: p.facts.preparedLaunches,
              launch_attempts: p.facts.launches,
              turns: p.facts.turnCount,
              rejected_repeat_runs: p.facts.rejectedRuns,
              progress_queries: p.facts.queries,
              progress_writes: p.facts.queries ? p.facts.writes : "UNKNOWN",
              execution: receipt?.execution?.state ?? "UNKNOWN",
              turn_state: receipt?.execution?.turn_state ?? "UNKNOWN",
              exit_code: p.facts.exitCode,
              forced_exit: p.facts.forcedExit,
              residual_config_files: await residualConfigs(
                join(this.root, p.runtime),
              ),
            },
          };
        return closed;
      } finally {
        retireAttempt(
          this.w,
          p.runtime,
          closed ? "stopped" : "unknown",
          summary,
        );
        for (const wake of p.listeners) wake();
      }
    })();
    return p.closing;
  }
  /** Drain pending operations and retire each assembly, without starting queued work. */
  async dispose() {
    this.disposed = true;
    clearTimeout(this.queueCheck);
    await Promise.allSettled(this.pending.values());
    const results = await Promise.allSettled(
      Array.from(this.instances.values(), (p) => this.close(p)),
    );
    this.instances.clear();
    if (results.some((r) => r.status === "rejected" || !r.value))
      throw Error("EXECUTION_RELEASE_INCOMPLETE");
  }
}

/** Count only the known credential-copy locations in this run. Never open their contents. */
async function residualConfigs(root: string) {
  let count = 0;
  try {
    assertLocalRoot(root);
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
