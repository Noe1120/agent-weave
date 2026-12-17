import { createHash, randomUUID } from "node:crypto";
import { OwnerTaskAuthorizations } from "./owner-task-authorizations.ts";
import { WorkspaceService } from "./workspace-service.ts";
import {
  authenticate,
  authorizeGrant,
  requireActive,
  requireResource,
} from "./auth.ts";
import {
  AdapterFault,
  capabilities,
  contract,
  fingerprint,
  revision,
  uuid,
} from "./adapter-contract.ts";
import {
  canonical,
  nextRevision,
  type Context,
  type Grant,
  type Resource,
} from "./domain.ts";
import { fail } from "./errors.ts";
import { Store, digest } from "./store.ts";
import type { ConnectionObservation } from "./connection-task-access.ts";
import type {
  CodexExit,
  CodexHandle,
  CodexInitialize,
  CodexLauncher,
} from "./codex-app-server.ts";

export type CodexState =
  | "starting"
  | "ready"
  | "turning"
  | "closing"
  | "closed"
  | "disconnected"
  | "failed"
  | "unknown";
export type CodexTurnState =
  "none" | "requested" | "completed" | "failed" | "interrupted" | "unknown";
export interface CodexSyntheticAcceptance {
  connection_id: string;
  task_id: string;
  configuration_fingerprint: string;
  expires_at: string;
  data_class: "synthetic_only";
  max_turns: 1;
}
/** Trusted provisioning for the one approved task read; never an HTTP surface. */
export interface OwnerTaskReadRequest {
  project_id: string;
  runtime_id: string;
  task_id: string;
  connection_id: string;
  expires_at: string;
  control_grant: Grant;
  observe: (connectionId: string) => ConnectionObservation | undefined;
}
export interface CodexRuntimeData {
  target: "codex";
  mode: "app_server_thread";
  scope_id: string;
  grant_id: string;
  controller_id: string;
  instance_id: string;
  configuration_fingerprint: string;
  client_version: string;
  source: CodexLauncher["source"];
  state: CodexState;
  observed_at: string;
  initialize: CodexInitialize | null;
  /** Native thread identifier; ACL-scoped storage only, never a platform session. */
  thread: string | null;
  thread_sha256: string | null;
  instruction_profile: "synthetic_task_get/1" | null;
  instruction_task_id: string | null;
  turn: {
    id: string | null;
    generation: number;
    state: CodexTurnState;
    started_at: string;
    completed_at: string | null;
    stale_terminal_notifications: number;
  } | null;
  fault: string | null;
  exit: CodexExit | null;
}
interface StartRequest {
  project_id: string;
  runtime_id: string;
  scope_id: string;
  action_id: string;
  expected_revision: string;
  configuration_fingerprint: string;
}
interface TurnRequest {
  project_id: string;
  runtime_id: string;
  action_id: string;
  expected_revision: string;
  instruction_profile: string;
  task_id: string;
}
interface RevisionRequest {
  project_id: string;
  runtime_id: string;
  action_id: string;
  expected_revision: string;
}
interface Receipt {
  runtime_id: string;
  instance_id: string;
  revision: string;
  operation_status: "accepted";
}
interface Action {
  grant_id: string;
  fingerprint: string;
  receipt: Receipt;
}
interface Owned {
  decision?: ReturnType<OwnerTaskAuthorizations["claim"]>;
  /** Set before the first provisioning attempt; a failed attempt is never repeated. */
  readProvisioned?: boolean;
  runtimeId: string;
  projectId: string;
  grantId: string;
  instanceId: string;
  handle?: CodexHandle;
  work: Promise<void>;
  stopRequested: boolean;
  finished: boolean;
  persistenceFault: boolean;
  fault: string | null;
  turnTimeouts: number;
  turnTimer?: NodeJS.Timeout;
}
const active = (state: CodexState) =>
  ["starting", "ready", "turning", "closing"].includes(state);
function generationOf(
  resource: Resource<CodexRuntimeData> | undefined,
): number | null {
  return resource?.data.turn?.generation ?? null;
}
/** The only instruction this module can ever send. The task id comes from the grant. */
export function syntheticInstruction(taskId: string): string {
  // Two real surfaces. In code mode the client's own `functions.exec` contract
  // says nested tools are normalized identifiers, so the MCP call is
  // `tools.mcp__<server>__<tool>` — not a dotted path and not an enumeration.
  return (
    "Read one platform task and report it. Use exactly one tool call. " +
    "If the MCP function mcp__agent_weave_probe__task_get is directly callable, " +
    'call it once with {"task_id":"' +
    taskId +
    '"}. ' +
    "Otherwise call functions.exec exactly once with exactly this code: " +
    'return await tools.mcp__agent_weave_probe__task_get({ task_id: "' +
    taskId +
    '" }); ' +
    "Then reply with the returned task id and status. Do not call wait, sleep, " +
    "collaboration, shell or any other tool."
  );
}
function requestOf(value: unknown, kind: "start" | "turn" | "revision") {
  contract(
    value !== null && typeof value === "object" && !Array.isArray(value),
  );
  const r = value as Record<string, unknown>,
    keys = [
      "project_id",
      "runtime_id",
      "action_id",
      "expected_revision",
      ...(kind === "start" ? ["scope_id", "configuration_fingerprint"] : []),
      ...(kind === "turn" ? ["instruction_profile", "task_id"] : []),
    ];
  contract(
    Object.keys(r).length === keys.length &&
      keys.every((k) => Object.hasOwn(r, k)),
  );
  contract(
    [r.project_id, r.runtime_id, r.action_id].every(uuid) &&
      revision(r.expected_revision),
  );
  if (kind === "start")
    contract(
      uuid(r.scope_id) &&
        r.scope_id !== r.runtime_id &&
        fingerprint(r.configuration_fingerprint),
    );
  if (kind === "turn")
    contract(
      r.instruction_profile === "synthetic_task_get/1" && uuid(r.task_id),
    );
  return structuredClone(r) as unknown as
    StartRequest | TurnRequest | RevisionRequest;
}
/**
 * Trusted in-process assembly for the official Codex app-server entry.
 *
 * It reuses W08 permissions, resources and idempotency. It never reports a
 * native session it does not hold, never unlocks on an unknown result, and
 * never sends anything but the fixed synthetic acceptance instruction.
 */
export class CodexRuntimeController {
  private readonly decisions: OwnerTaskAuthorizations;
  private readonly store: Store;
  private readonly launcher: CodexLauncher;
  private readonly now: () => number;
  private readonly owner = randomUUID();
  private readonly owned = new Map<string, Owned>();
  private readonly monitor?: NodeJS.Timeout;
  private readonly turnMs: number;
  private disposed = false;
  private readonly acceptance = new Map<string, CodexSyntheticAcceptance>();
  private readonly taskRead?: (request: OwnerTaskReadRequest) => void;
  constructor(
    store: Store,
    launcher: CodexLauncher,
    options: {
      now?: () => number;
      monitorMs?: number;
      turnMs?: number;
      taskRead?: (request: OwnerTaskReadRequest) => void;
    } = {},
  ) {
    this.store = store;
    this.launcher = launcher;
    this.now = options.now ?? Date.now;
    if (options.taskRead) this.taskRead = options.taskRead;
    this.decisions = new OwnerTaskAuthorizations(
      new WorkspaceService(store, this.now),
    );
    contract(fingerprint(launcher.fingerprint));
    const interval = options.monitorMs ?? 250;
    contract(Number.isInteger(interval) && interval >= 0 && interval <= 60000);
    const turnMs = options.turnMs ?? 60000;
    contract(Number.isInteger(turnMs) && turnMs >= 0 && turnMs <= 600000);
    this.turnMs = turnMs;
    if (interval)
      this.monitor = setInterval(
        () => this.reconcileAuthorization(),
        interval,
      ).unref();
  }
  private context(token: string, project: string, write = false) {
    const ctx = authenticate(
      this.store,
      token,
      project,
      write ? "adapter_configure" : "adapter_read",
      this.now(),
    );
    if (write) requireActive(ctx);
    return ctx;
  }
  private runtime(ctx: Context, id: string) {
    return requireResource<CodexRuntimeData>(
      this.store,
      ctx,
      id,
      "adapter_runtime",
    );
  }
  private replay(ctx: Context, id: string, payload: unknown) {
    const a = this.store.getResource<Action>("codex-runtime-action:" + id);
    if (!a) return;
    if (
      a.kind !== "codex_runtime_action" ||
      a.project_id !== ctx.grant.project_id ||
      a.domain !== ctx.grant.domain ||
      a.data.grant_id !== ctx.grant.id
    )
      fail("NOT_FOUND_OR_DENIED");
    this.runtime(ctx, a.data.receipt.runtime_id);
    if (a.data.fingerprint !== digest(canonical(payload)))
      throw new AdapterFault("ACTION_CONFLICT");
    return a.data.receipt;
  }
  private receipt(
    ctx: Context,
    r: Resource<CodexRuntimeData>,
    actionId: string,
    payload: unknown,
  ): Receipt {
    const receipt: Receipt = {
      runtime_id: r.id,
      instance_id: r.data.instance_id,
      revision: r.revision,
      operation_status: "accepted",
    };
    this.store.putResource<Action>({
      id: "codex-runtime-action:" + actionId,
      project_id: r.project_id,
      kind: "codex_runtime_action",
      revision: "1",
      domain: r.domain,
      acl: [ctx.grant.id],
      dependencies: [r.id, r.data.scope_id],
      data: {
        grant_id: ctx.grant.id,
        fingerprint: digest(canonical(payload)),
        receipt,
      },
    });
    return receipt;
  }
  async start(token: string, value: unknown): Promise<Receipt> {
    const r = requestOf(value, "start") as StartRequest;
    if (this.disposed) throw new AdapterFault("CODEX_CONTROLLER_CLOSED");
    let fresh: Owned | undefined;
    const receipt = this.store.transaction(() => {
      const ctx = this.context(token, r.project_id, true),
        scope = requireResource(this.store, ctx, r.scope_id, "scope");
      if (
        !ctx.grant.resource_ids.includes(r.runtime_id) ||
        !ctx.policy.resource_ids.includes(r.runtime_id)
      )
        fail("NOT_FOUND_OR_DENIED");
      const cached = this.replay(ctx, r.action_id, {
        operation: "start",
        ...r,
      });
      if (cached) return cached;
      if (r.configuration_fingerprint !== this.launcher.fingerprint)
        throw new AdapterFault("CODEX_CONFIG_CHANGED");
      if (r.expected_revision !== "0" || this.store.getResource(r.runtime_id))
        throw new AdapterFault("REVISION_CONFLICT");
      const instanceId = randomUUID();
      if (this.launcher.source === "official_codex")
        authorizeGrant(
          this.store,
          ctx.grant,
          r.project_id,
          "runtime_control",
          this.now(),
        );
      const decision =
        this.launcher.source === "official_codex"
          ? this.decisions.claim(
              r.runtime_id,
              instanceId,
              r.project_id,
              ctx.grant.member_id,
              r.configuration_fingerprint,
              this.launcher.taskProfile,
            )
          : undefined;
      if (decision) requireResource(this.store, ctx, decision.task_id, "task");
      const resource: Resource<CodexRuntimeData> = {
        id: r.runtime_id,
        project_id: r.project_id,
        kind: "adapter_runtime",
        revision: "1",
        domain: scope.domain,
        acl: [ctx.grant.id],
        dependencies: [scope.id],
        data: {
          target: "codex",
          mode: "app_server_thread",
          scope_id: scope.id,
          grant_id: ctx.grant.id,
          controller_id: this.owner,
          instance_id: instanceId,
          configuration_fingerprint: r.configuration_fingerprint,
          client_version: this.launcher.clientVersion,
          source: this.launcher.source,
          state: "starting",
          observed_at: new Date(this.now()).toISOString(),
          initialize: null,
          thread: null,
          thread_sha256: null,
          instruction_profile: null,
          instruction_task_id: null,
          turn: null,
          fault: null,
          exit: null,
        },
      };
      this.store.putResource(resource);
      const accepted = this.receipt(ctx, resource, r.action_id, {
        operation: "start",
        ...r,
      });
      fresh = {
        ...(decision ? { decision } : {}),
        runtimeId: r.runtime_id,
        projectId: r.project_id,
        grantId: ctx.grant.id,
        instanceId,
        work: Promise.resolve(),
        stopRequested: false,
        finished: false,
        persistenceFault: false,
        fault: null,
        turnTimeouts: 0,
      };
      return accepted;
    });
    if (fresh) {
      this.owned.set(r.runtime_id, fresh);
      fresh.work = this.launch(fresh);
      await fresh.work;
    }
    return receipt;
  }
  private current(entry: Owned) {
    const r = this.store.getResource<CodexRuntimeData>(entry.runtimeId);
    return r?.kind === "adapter_runtime" &&
      r.data.target === "codex" &&
      r.data.controller_id === this.owner &&
      r.data.instance_id === entry.instanceId
      ? r
      : undefined;
  }
  private authorized(entry: Owned): boolean {
    if (
      this.disposed ||
      entry.stopRequested ||
      entry.finished ||
      entry.persistenceFault
    )
      return false;
    try {
      const r = this.current(entry),
        g = this.store.getGrant(entry.grantId);
      if (entry.decision && !this.decisions.active(entry.runtimeId))
        return false;
      if (
        !r ||
        !g ||
        !active(r.data.state) ||
        r.data.configuration_fingerprint !== this.launcher.fingerprint
      )
        return false;
      const ctx = authorizeGrant(
        this.store,
        g,
        entry.projectId,
        "adapter_configure",
        this.now(),
      );
      requireActive(ctx);
      this.runtime(ctx, entry.runtimeId);
      if (entry.decision) {
        authorizeGrant(
          this.store,
          g,
          entry.projectId,
          "runtime_control",
          this.now(),
        );
        requireResource(this.store, ctx, entry.decision.task_id, "task");
      }
      return true;
    } catch {
      return false;
    }
  }
  private record(entry: Owned, patch: Partial<CodexRuntimeData>): boolean {
    try {
      return this.store.transaction(() => {
        const r = this.current(entry);
        if (!r || !active(r.data.state)) return false;
        this.store.putResource({
          ...r,
          revision: nextRevision(r.revision),
          data: {
            ...r.data,
            ...patch,
            observed_at: new Date(this.now()).toISOString(),
          },
        });
        return true;
      });
    } catch {
      entry.persistenceFault = true;
      entry.fault = "CODEX_PERSISTENCE";
      entry.stopRequested = true;
      entry.handle?.close();
      return false;
    }
  }
  private async launch(entry: Owned) {
    try {
      if (!this.authorized(entry))
        throw new AdapterFault("CODEX_AUTHORIZATION_CHANGED");
      const handle = await this.launcher.launch(() => this.authorized(entry));
      entry.handle = handle;
      void handle.closed
        .then((exit) => {
          const state: CodexState =
            !exit.exit_observed || exit.forced
              ? "unknown"
              : exit.fault
                ? "failed"
                : entry.stopRequested
                  ? "closed"
                  : "disconnected";
          this.record(entry, { state, exit, fault: entry.fault ?? exit.fault });
          entry.finished = true;
        })
        .catch(() => {
          this.record(entry, {
            state: "unknown",
            fault: "CODEX_TRANSPORT_UNKNOWN",
          });
          entry.finished = true;
        });
      if (!this.authorized(entry))
        this.stop(entry, "CODEX_AUTHORIZATION_CHANGED");
      const initialize = await handle.ready;
      if (handle.status.state === "closed")
        throw new AdapterFault(handle.status.fault ?? "CODEX_DISCONNECTED");
      if (!this.authorized(entry)) {
        this.stop(entry, "CODEX_AUTHORIZATION_CHANGED");
        return;
      }
      // Native thread creation: no platform session id is invented, and an
      // unacknowledged creation stays unknown instead of being retried.
      const thread = await handle.startThread(handle.workDirectory);
      const threadDigest = createHash("sha256").update(thread).digest("hex");
      if (!this.authorized(entry)) {
        this.stop(entry, "CODEX_AUTHORIZATION_CHANGED");
        return;
      }
      if (
        !this.record(entry, {
          state: "ready",
          initialize,
          thread,
          thread_sha256: threadDigest,
        })
      )
        this.stop(entry, "CODEX_PERSISTENCE");
    } catch (error) {
      const code = error instanceof AdapterFault ? error.code : "CODEX_LAUNCH";
      entry.fault ??= code;
      // A timeout may still have created a native thread; that stays unknown.
      const unknown = /_TIMEOUT$/.test(code);
      if (entry.handle) {
        this.record(entry, {
          state: unknown ? "unknown" : "failed",
          fault: code,
        });
        entry.handle.close();
        await entry.handle.closed;
      } else {
        this.record(entry, {
          state: entry.stopRequested
            ? "closed"
            : unknown
              ? "unknown"
              : "failed",
          fault: entry.fault,
        });
        entry.finished = true;
      }
    }
  }
  private stop(entry: Owned, reason: string | null) {
    if (entry.finished || entry.stopRequested) return;
    entry.stopRequested = true;
    entry.fault ??= reason;
    clearTimeout(entry.turnTimer);
    this.record(entry, { state: "closing", fault: entry.fault });
    entry.handle?.close();
  }
  /** Trusted assembly only; validates owned synthetic transport without sending input. */
  connectionObserver(
    token: string,
    project: string,
    runtimeId: string,
    connectionId: string,
    permit?: CodexSyntheticAcceptance,
  ) {
    contract(uuid(connectionId));
    const initial = this.context(token, project);
    if (initial.grant.connection_constraint) fail("NOT_FOUND_OR_DENIED");
    const first = this.read(token, project, runtimeId);
    const ownerDecision = this.owned.get(runtimeId)?.decision;
    if (
      ownerDecision &&
      (connectionId !== ownerDecision.connection_id ||
        permit?.task_id !== ownerDecision.task_id ||
        !this.decisions.active(runtimeId))
    )
      fail("NOT_FOUND_OR_DENIED");
    if (permit) {
      contract(
        Object.keys(permit).sort().join() ===
          [
            "connection_id",
            "task_id",
            "configuration_fingerprint",
            "expires_at",
            "data_class",
            "max_turns",
          ]
            .sort()
            .join(),
      );
      if (
        this.acceptance.has(runtimeId) ||
        first.turn ||
        permit.connection_id !== connectionId ||
        permit.configuration_fingerprint !== this.launcher.fingerprint ||
        permit.data_class !== "synthetic_only" ||
        permit.max_turns !== 1 ||
        !Number.isFinite(Date.parse(permit.expires_at)) ||
        Date.parse(permit.expires_at) <= this.now() ||
        Date.parse(permit.expires_at) > this.now() + 300000
      )
        fail("NOT_FOUND_OR_DENIED");
      requireResource(this.store, initial, permit.task_id, "task");
    }
    const source = this.launcher.source;
    if (
      (source !== "development_fixture" && !permit) ||
      first.observation_source !== source ||
      first.state !== "ready" ||
      !first.native_thread_sha256 ||
      initial.run.state !== "active"
    )
      fail("NOT_FOUND_OR_DENIED");
    if (permit) this.acceptance.set(runtimeId, structuredClone(permit));
    const pinnedPermit = this.acceptance.get(runtimeId);
    const snapshot = canonical(initial.grant);
    return (requestedConnection: string): ConnectionObservation | undefined => {
      if (requestedConnection !== connectionId) return undefined;
      if (ownerDecision) {
        const entry = this.owned.get(runtimeId);
        if (!entry || !this.authorized(entry)) return undefined;
      }
      const ctx = this.context(token, project);
      if (canonical(ctx.grant) !== snapshot || this.disposed) return undefined;
      const view = this.read(token, project, runtimeId);
      if (
        ctx.run.state !== "active" ||
        (view.state !== "ready" && view.state !== "turning") ||
        view.instance_id !== first.instance_id ||
        view.native_thread_sha256 !== first.native_thread_sha256 ||
        view.configuration_fingerprint !== first.configuration_fingerprint ||
        view.observation_source !== source ||
        this.launcher.source !== source ||
        (pinnedPermit !== undefined &&
          Date.parse(pinnedPermit.expires_at) <= this.now())
      )
        return undefined;
      return {
        ...(pinnedPermit ? { task_id: pinnedPermit.task_id } : {}),
        connection_id: connectionId,
        project_id: project,
        member_id: ctx.grant.member_id,
        target: "codex",
        configuration_fingerprint: view.configuration_fingerprint,
        run_id: ctx.run.id,
        run_epoch: ctx.run.epoch,
        native_binding: ctx.run.native_binding,
        mode: "owned_process",
        data_class: "synthetic_only",
        state: "active",
        observed_at: this.now(),
      };
    };
  }
  read(token: string, project: string, id: string) {
    contract(uuid(project) && uuid(id));
    const ctx = this.context(token, project),
      r = this.runtime(ctx, id),
      entry = this.owned.get(id);
    let state = r.data.state,
      fault = r.data.fault,
      turnState = r.data.turn?.state ?? "none";
    if (ctx.run.state !== "active" && active(state)) {
      state = "unknown";
      fault = "CODEX_EXECUTION_UNKNOWN";
    }
    if (
      active(state) &&
      (!entry ||
        r.data.controller_id !== this.owner ||
        entry.instanceId !== r.data.instance_id ||
        entry.finished)
    ) {
      state = "unknown";
      fault = "CODEX_OWNER_UNKNOWN";
    }
    if (
      r.data.configuration_fingerprint !== this.launcher.fingerprint &&
      active(r.data.state)
    ) {
      state = "unknown";
      fault = "CODEX_CONFIG_CHANGED";
    }
    if (active(state)) {
      const live = entry?.handle?.status.state;
      // A live turn keeps the transport busy on purpose; anything else must be
      // backed by a reachable handle, never by a stale persisted ready state.
      if (!entry?.handle || (live !== "ready" && live !== "busy")) {
        state = "unknown";
        fault =
          entry?.handle?.status.fault ?? fault ?? "CODEX_TRANSPORT_UNKNOWN";
      }
    }
    if (entry?.persistenceFault) {
      state = "unknown";
      fault = "CODEX_PERSISTENCE";
    }
    // The persisted turn state is authoritative: only the controller's own
    // reconciliation writes a terminal value, so a reader can never see
    // "completed" before the store holds it. Live facts are used solely to prove
    // that the turn being reported is the same generation this platform opened;
    // facts from an earlier generation are ignored outright.
    const live = entry?.handle?.statistics;
    const facts = live?.turn;
    const sameTurn =
      facts !== undefined &&
      facts !== null &&
      r.data.turn !== null &&
      facts.generation === r.data.turn.generation;
    return {
      runtime_id: r.id,
      revision: r.revision,
      target: r.data.target,
      binding_mode: "owned_process" as const,
      session_id: null,
      native_thread_sha256: r.data.thread_sha256,
      state,
      fault,
      instance_id: r.data.instance_id,
      configuration_fingerprint: r.data.configuration_fingerprint,
      client_version: r.data.client_version,
      user_agent: r.data.initialize?.user_agent ?? null,
      platform_family: r.data.initialize?.platform_family ?? null,
      platform_os: r.data.initialize?.platform_os ?? null,
      initialize_schema: r.data.initialize?.schema ?? null,
      instruction_profile: r.data.instruction_profile,
      last_agent_message: sameTurn ? (facts?.last_agent_message ?? null) : null,
      token_usage: sameTurn ? (facts?.token_usage ?? null) : null,
      turn: r.data.turn
        ? {
            id_sha256: r.data.turn.id
              ? createHash("sha256").update(r.data.turn.id).digest("hex")
              : null,
            generation: r.data.turn.generation,
            state: turnState,
            started_at: r.data.turn.started_at,
            completed_at: r.data.turn.completed_at,
            stale_terminal_notifications: sameTurn
              ? Math.max(
                  r.data.turn.stale_terminal_notifications,
                  facts?.stale_terminal_notifications ?? 0,
                )
              : r.data.turn.stale_terminal_notifications,
          }
        : null,
      statistics: live
        ? {
            requests: live.requests,
            responses: live.responses,
            notifications: live.notifications,
            unknown_notifications: [...live.unknown_notifications],
            refused_server_requests: live.refused_server_requests,
            turns_terminal: live.turns_terminal,
            generation: live.generation,
          }
        : null,
      observed_at: r.data.observed_at,
      observation_source: r.data.source,
      qualification: "UNVERIFIED" as const,
      execution_stop_proven: false,
      exit: r.data.exit,
      capabilities: Object.fromEntries(
        capabilities.map((c) => [
          c,
          { enabled: false, reason: "UNVERIFIED" as const },
        ]),
      ),
    };
  }
  async turn(token: string, value: unknown): Promise<Receipt> {
    const r = requestOf(value, "turn") as TurnRequest;
    let entry: Owned | undefined;
    let taskId = "";
    const receipt = this.store.transaction(() => {
      const ctx = this.context(token, r.project_id, true),
        resource = this.runtime(ctx, r.runtime_id);
      const cached = this.replay(ctx, r.action_id, { operation: "turn", ...r });
      if (cached) return cached;
      const permit = this.acceptance.get(r.runtime_id);
      const guarded = this.owned.get(r.runtime_id);
      if (
        guarded?.decision &&
        (r.task_id !== guarded.decision.task_id ||
          resource.data.turn !== null ||
          !this.authorized(guarded))
      )
        fail("NOT_FOUND_OR_DENIED");
      if (
        permit &&
        (resource.data.turn !== null ||
          r.task_id !== permit.task_id ||
          Date.parse(permit.expires_at) <= this.now() ||
          resource.data.configuration_fingerprint !==
            permit.configuration_fingerprint)
      )
        fail("NOT_FOUND_OR_DENIED");
      // The synthetic task is fixed by the trusted grant; a caller cannot widen it.
      if (!ctx.grant.resource_ids.includes(r.task_id))
        fail("NOT_FOUND_OR_DENIED");
      requireResource(this.store, ctx, r.task_id, "task");
      if (resource.revision !== r.expected_revision)
        throw new AdapterFault("REVISION_CONFLICT");
      entry = this.owned.get(r.runtime_id);
      if (
        !entry ||
        resource.data.controller_id !== this.owner ||
        resource.data.instance_id !== entry.instanceId ||
        entry.finished
      )
        throw new AdapterFault("CODEX_OWNER_UNKNOWN");
      if (entry.persistenceFault) throw new AdapterFault("CODEX_PERSISTENCE");
      const previous = resource.data.turn;
      // An unknown native turn may still be running: no new turn, no new
      // action_id, no new revision may bypass it. Only a reconciled close (or a
      // rebuilt runtime) ends that state.
      if (previous?.state === "unknown")
        throw new AdapterFault("CODEX_RECONCILIATION_REQUIRED");
      // A live turn blocks a second one even while its acknowledgement is still
      // in flight, so the state check cannot be the only guard.
      if (previous?.state === "requested") throw new AdapterFault("CODEX_BUSY");
      if (resource.data.state !== "ready")
        throw new AdapterFault("CODEX_STATE");
      taskId = r.task_id;
      const startedAt = new Date(this.now()).toISOString();
      const generation = (previous?.generation ?? 0) + 1;
      const updated: Resource<CodexRuntimeData> = {
        ...resource,
        revision: nextRevision(resource.revision),
        data: {
          ...resource.data,
          state: "turning",
          instruction_profile: "synthetic_task_get/1",
          instruction_task_id: r.task_id,
          turn: {
            id: null,
            generation,
            state: "requested",
            started_at: startedAt,
            completed_at: null,
            stale_terminal_notifications: 0,
          },
          observed_at: startedAt,
        },
      };
      this.store.putResource(updated);
      return this.receipt(ctx, updated, r.action_id, {
        operation: "turn",
        ...r,
      });
    });
    const owned = entry;
    const deadline = this.now() + this.turnMs;
    if (owned)
      this.execute(owned, taskId, generationOf(this.current(owned)), deadline);
    return receipt;
  }
  /** One fire-and-forget turn per accepted action; unknown results are never retried. */
  private execute(
    entry: Owned,
    taskId: string,
    generation: number | null,
    deadline: number,
  ) {
    void (async () => {
      const handle = entry.handle;
      const current = () => this.current(entry);
      const thread = current()?.data.thread;
      if (!handle || !thread || generation === null) {
        this.record(entry, {
          state: "unknown",
          fault: "CODEX_OWNER_UNKNOWN",
          turn: this.turnPatch(entry, "unknown", generation, null),
        });
        return;
      }
      try {
        const nativeTurn = await handle.startTurn(
          thread,
          syntheticInstruction(taskId),
        );
        this.record(entry, {
          state: "ready",
          turn: this.turnPatch(entry, "requested", generation, nativeTurn),
        });
      } catch (error) {
        const code = error instanceof AdapterFault ? error.code : "CODEX_TURN";
        // A rejected request never ran; a timeout may have started a native turn.
        this.record(entry, {
          state: "ready",
          fault: code,
          turn: this.turnPatch(
            entry,
            /_TIMEOUT$/.test(code) ? "unknown" : "failed",
            generation,
            null,
          ),
        });
        if (entry.decision) this.stop(entry, code);
        return;
      }
      this.awaitTurn(entry, generation, deadline);
    })();
  }
  private awaitTurn(entry: Owned, generation: number, deadline: number) {
    clearTimeout(entry.turnTimer);
    const poll = () => {
      const handle = entry.handle;
      if (!handle || entry.finished || entry.stopRequested) return;
      const facts = handle.statistics.turn;
      // Foreign generations are ignored outright: they belong to an earlier turn
      // and must not decide this one.
      if (facts && facts.generation === generation) {
        if (
          entry.decision &&
          facts.state === "running" &&
          (facts.token_usage?.total ?? 0) >= entry.decision.soft_tokens
        ) {
          this.stop(entry, "CODEX_SOFT_TOKEN_LIMIT");
          return;
        }
        if (
          facts.state === "completed" ||
          facts.state === "failed" ||
          facts.state === "interrupted"
        ) {
          const state: CodexTurnState =
            facts.state === "failed"
              ? "failed"
              : facts.state === "interrupted"
                ? "interrupted"
                : "completed";
          this.record(entry, {
            state: "ready",
            fault: null,
            turn: this.turnPatch(
              entry,
              state,
              generation,
              facts.turn_id,
              facts.stale_terminal_notifications,
            ),
          });
          if (entry.decision) this.stop(entry, null);
          return;
        }
      }
      if (this.now() >= deadline) {
        entry.turnTimeouts++;
        this.record(entry, {
          state: "ready",
          fault: "CODEX_TURN_UNKNOWN",
          turn: this.turnPatch(
            entry,
            "unknown",
            generation,
            facts && facts.generation === generation ? facts.turn_id : null,
            facts && facts.generation === generation
              ? facts.stale_terminal_notifications
              : 0,
          ),
        });
        if (entry.decision) this.stop(entry, "CODEX_TURN_UNKNOWN");
        return;
      }
      entry.turnTimer = setTimeout(poll, 25).unref();
    };
    poll();
  }
  private turnPatch(
    entry: Owned,
    state: CodexTurnState,
    generation: number | null,
    id: string | null,
    stale = 0,
  ) {
    const r = this.current(entry);
    const previous = r?.data.turn;
    return {
      id: id ?? previous?.id ?? null,
      generation: generation ?? previous?.generation ?? 0,
      state,
      started_at: previous?.started_at ?? new Date(this.now()).toISOString(),
      completed_at:
        state === "completed" || state === "failed" || state === "interrupted"
          ? new Date(this.now()).toISOString()
          : null,
      stale_terminal_notifications:
        stale + (previous?.stale_terminal_notifications ?? 0),
    };
  }
  async interrupt(token: string, value: unknown): Promise<Receipt> {
    const r = requestOf(value, "revision") as RevisionRequest;
    let entry: Owned | undefined;
    let native: { thread: string; turn: string } | null = null;
    const receipt = this.store.transaction(() => {
      const ctx = this.context(token, r.project_id, true),
        resource = this.runtime(ctx, r.runtime_id);
      const cached = this.replay(ctx, r.action_id, {
        operation: "interrupt",
        ...r,
      });
      if (cached) return cached;
      if (resource.revision !== r.expected_revision)
        throw new AdapterFault("REVISION_CONFLICT");
      entry = this.owned.get(r.runtime_id);
      if (
        !entry ||
        resource.data.controller_id !== this.owner ||
        resource.data.instance_id !== entry.instanceId
      )
        throw new AdapterFault("CODEX_OWNER_UNKNOWN");
      const turn = resource.data.turn;
      if (turn?.state === "unknown")
        throw new AdapterFault("CODEX_RECONCILIATION_REQUIRED");
      if (!resource.data.thread || !turn || turn.state !== "requested")
        throw new AdapterFault("CODEX_STATE");
      if (!turn.id) throw new AdapterFault("CODEX_TURN_UNKNOWN");
      native = { thread: resource.data.thread, turn: turn.id };
      const updated: Resource<CodexRuntimeData> = {
        ...resource,
        revision: nextRevision(resource.revision),
        data: {
          ...resource.data,
          state: "ready",
          turn: { ...turn },
          observed_at: new Date(this.now()).toISOString(),
        },
      };
      this.store.putResource(updated);
      return this.receipt(ctx, updated, r.action_id, {
        operation: "interrupt",
        ...r,
      });
    });
    const owned = entry,
      target = native as { thread: string; turn: string } | null;
    if (owned && target)
      void owned.handle
        ?.interruptTurn(target.thread, target.turn)
        .then(() => {
          clearTimeout(owned.turnTimer);
          this.record(owned, {
            state: "ready",
            turn: this.turnPatch(owned, "interrupted", null, target.turn),
          });
        })
        .catch((error: unknown) => {
          const code =
            error instanceof AdapterFault ? error.code : "CODEX_INTERRUPT";
          // An unacknowledged interrupt proves nothing about the native turn.
          this.record(owned, {
            state: "ready",
            fault: code,
            turn: this.turnPatch(owned, "unknown", null, target.turn),
          });
        });
    return receipt;
  }
  async close(token: string, value: unknown): Promise<Receipt> {
    const r = requestOf(value, "revision") as RevisionRequest;
    let entry: Owned | undefined;
    const receipt = this.store.transaction(() => {
      const ctx = this.context(token, r.project_id, true),
        resource = this.runtime(ctx, r.runtime_id);
      const cached = this.replay(ctx, r.action_id, {
        operation: "close",
        ...r,
      });
      if (cached) return cached;
      if (resource.revision !== r.expected_revision)
        throw new AdapterFault("REVISION_CONFLICT");
      entry = this.owned.get(r.runtime_id);
      if (
        !entry ||
        resource.data.controller_id !== this.owner ||
        resource.data.instance_id !== entry.instanceId
      )
        throw new AdapterFault("CODEX_OWNER_UNKNOWN");
      if (entry.persistenceFault) throw new AdapterFault("CODEX_PERSISTENCE");
      const updated = active(resource.data.state)
        ? {
            ...resource,
            revision: nextRevision(resource.revision),
            data: {
              ...resource.data,
              state: "closing" as const,
              observed_at: new Date(this.now()).toISOString(),
            },
          }
        : resource;
      this.store.putResource(updated);
      return this.receipt(ctx, updated, r.action_id, {
        operation: "close",
        ...r,
      });
    });
    if (entry) {
      entry.stopRequested = true;
      clearTimeout(entry.turnTimer);
      entry.handle?.close();
      await entry.work;
      if (entry.handle) await entry.handle.closed;
    }
    return receipt;
  }
  /** Explicit maintenance, independent of progress reads; never starts or retries. */
  reconcileAuthorization() {
    for (const entry of this.owned.values()) {
      if (entry.finished || entry.stopRequested) continue;
      if (!this.authorized(entry))
        this.stop(entry, "CODEX_AUTHORIZATION_CHANGED");
      else if (
        entry.decision &&
        (entry.handle?.statistics.turn?.token_usage?.total ?? 0) >=
          entry.decision.soft_tokens &&
        entry.handle?.statistics.turn?.state === "running"
      )
        this.stop(entry, "CODEX_SOFT_TOKEN_LIMIT");
    }
  }
  approvedTurn(token: string, value: unknown) {
    const r = requestOf(value, "turn") as TurnRequest;
    const entry = this.owned.get(r.runtime_id),
      decision = entry?.decision;
    if (!entry || !decision) fail("NOT_FOUND_OR_DENIED");
    if (this.taskRead && !entry.readProvisioned) {
      if (
        r.project_id !== entry.projectId ||
        r.task_id !== decision.task_id ||
        !this.authorized(entry)
      )
        fail("NOT_FOUND_OR_DENIED");
      // The read grant is bound to the consumed owner decision, before any turn.
      entry.readProvisioned = true;
      try {
        const ctx = this.context(token, r.project_id, true);
        if (ctx.grant.id !== entry.grantId) fail("NOT_FOUND_OR_DENIED");
        const observe = this.connectionObserver(
          token,
          r.project_id,
          r.runtime_id,
          decision.connection_id,
          {
            connection_id: decision.connection_id,
            task_id: decision.task_id,
            configuration_fingerprint: this.launcher.fingerprint,
            expires_at: decision.expires_at,
            data_class: "synthetic_only",
            max_turns: 1,
          },
        );
        this.taskRead({
          project_id: r.project_id,
          runtime_id: r.runtime_id,
          task_id: decision.task_id,
          connection_id: decision.connection_id,
          expires_at: decision.expires_at,
          control_grant: structuredClone(ctx.grant),
          observe,
        });
      } catch {
        this.stop(entry, "CODEX_TASK_ACCESS");
        throw new AdapterFault("CODEX_TASK_ACCESS");
      }
    }
    return this.turn(token, r);
  }
  /** Wait on this controller's own handle; command acknowledgement is not completion. */
  async waitForExit(runtime: string) {
    const handle = this.owned.get(runtime)?.handle;
    if (!handle) throw new AdapterFault("CODEX_OWNER_UNKNOWN");
    await handle.closed;
  }
  async dispose() {
    this.disposed = true;
    clearInterval(this.monitor);
    for (const entry of this.owned.values()) {
      clearTimeout(entry.turnTimer);
      this.stop(entry, "CODEX_CONTROLLER_CLOSED");
    }
    await Promise.all(
      [...this.owned.values()].map(async (entry) => {
        await entry.work;
        if (entry.handle) await entry.handle.closed;
      }),
    );
  }
}
