import { nextRevision, type Resource } from "./domain.ts";
import type { Store } from "./store.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import { retireConnectionGuard } from "./connection-grant-guard.ts";
import type { WorkspaceService } from "./workspace-service.ts";
import { reject } from "./workspace-auth.ts";
import type { OwnerDecision } from "./owner-task-authorizations.ts";
import type { CodexRuntimeData } from "./codex-runtime.ts";
import { uuid } from "./adapter-contract.ts";

export interface DraftBinding {
  project: string;
  task: string;
  member: string;
  draftRevision: string;
  memberRevision: string;
  client: "codex" | "deepseek_harness";
}

export type Phase =
  | "prepared"
  | "invited"
  | "queued"
  | "running"
  | "finished"
  | "failed"
  | "unknown"
  | "released";
export interface Attempt extends DraftBinding {
  runtime: string;
  grant: string;
  readGrant: string;
  run: string;
  phase: Phase;
  outcome?: "finished" | "failed" | "unknown" | "interrupted" | "cancelled";
  preparedAt?: number;
  title?: string;
  memberName?: string;
  startedAt?: number;
  endedAt?: number;
  report?: ReleaseSummary;
}

export interface ReleaseSummary {
  decision: string;
  task_reads: number;
  tokens: number | null;
  exit_observed: boolean | null;
  reply_matches: boolean | null;
  release_completed: boolean;
  file_saved?: boolean;
  pending?: {
    launch_attempts_after_prepare: number;
    launch_attempts: number;
    turns: number | "UNKNOWN";
    rejected_repeat_runs: number;
    progress_queries: number;
    progress_writes: number | "UNKNOWN";
    execution: string;
    turn_state: string;
    exit_code: number | "UNKNOWN";
    forced_exit: boolean | "UNKNOWN";
    residual_config_files: number | "UNKNOWN";
  };
}

export function canRetryReport({ phase, report }: Attempt) {
  if (
    report?.file_saved !== false ||
    !report.pending ||
    typeof report.pending !== "object" ||
    Array.isArray(report.pending)
  )
    return false;
  return (
    (phase === "released" && report.release_completed === true) ||
    (phase === "unknown" && report.release_completed === false)
  );
}

export function currentDraft(store: Store, binding: DraftBinding) {
  return !!store.db
    .prepare(
      `SELECT 1 FROM workspace_drafts d
    JOIN workspace_members m ON m.id=d.assignee_id AND m.project_id=d.project_id
    WHERE d.id=? AND d.project_id=? AND d.state='draft' AND d.revision=?
    AND m.id=? AND m.state='active' AND m.revision=? AND m.client=?`,
    )
    .get(
      binding.task,
      binding.project,
      binding.draftRevision,
      binding.member,
      binding.memberRevision,
      binding.client,
    );
}

const kind = "desktop_attempt";
export function attempt(store: Store, runtime: string) {
  const row = store.getResource<Attempt>("desktop-attempt:" + runtime);
  return row?.kind === kind ? row : undefined;
}

export function createAttempt(store: Store, data: Attempt) {
  store.putResource<Attempt>({
    id: "desktop-attempt:" + data.runtime,
    project_id: data.project,
    kind,
    revision: "1",
    domain: data.project + ":desktop-execution",
    acl: [],
    dependencies: [],
    data,
  });
}

const transitions: Record<Phase, readonly Phase[]> = {
  prepared: ["invited"],
  invited: ["queued"],
  queued: ["running", "failed"],
  running: ["finished", "failed"],
  finished: [],
  failed: [],
  unknown: [],
  released: [],
};

export function changePhase(
  store: Store,
  runtime: string,
  phase: Phase,
  now: number,
) {
  const row = attempt(store, runtime);
  if (!row || row.data.phase === "released") reject(409, "EXECUTION_CLOSING");
  if (
    phase !== "released" &&
    phase !== "unknown" &&
    !transitions[row.data.phase].includes(phase)
  )
    reject(409, "EXECUTION_INVALID_PHASE");
  if (phase === "released" && row.data.phase === "running")
    row.data.outcome = "interrupted";
  if (phase === "released" && row.data.phase === "queued")
    row.data.outcome = "cancelled";
  if (phase === "running") row.data.startedAt = now;
  if (phase === "finished" || phase === "failed") row.data.endedAt = now;
  row.data.phase = phase;
  if (phase === "finished" || phase === "failed" || phase === "unknown")
    row.data.outcome = phase;
  row.revision = nextRevision(row.revision);
  store.putResource(row);
}

/** Only replace our own retired projection, including those produced by W40. */
export function projectionRevision(
  store: Store,
  project: string,
  previous: Resource | undefined,
) {
  if (!previous) return "1";
  const grant = previous.acl[0] && store.getGrant(previous.acl[0]);
  const run = grant && store.getRun(grant.run_id);
  if (
    previous.project_id !== project ||
    previous.kind !== "task" ||
    previous.domain !== project + ":desktop-execution" ||
    !grant ||
    grant.state !== "revoked" ||
    grant.project_id !== project ||
    grant.domain !== previous.domain ||
    !run ||
    run.state !== "closed" ||
    run.project_id !== project ||
    !run.native_binding.startsWith("desktop/") ||
    run.native_binding !== grant.native_binding ||
    !grant.resource_ids.includes(previous.id)
  )
    reject(409, "TASK_ALREADY_PREPARED");
  return nextRevision(previous.revision);
}

/** The adapter can commit exit before the scheduler records the task outcome.
 * Match the original read-only instance even if its invitation has since expired. */
function observedNormalExit(store: Store, data: Attempt, epoch: string) {
  const decision = store.getResource<OwnerDecision>(
    "owner-task:" + data.runtime,
  );
  if (
    decision?.kind !== "owner_task_authorization" ||
    decision.project_id !== data.project
  )
    return false;
  const { request, instance_id, state } = decision.data;
  if (
    !uuid(instance_id) ||
    state !== "consumed" ||
    request?.runtime_id !== data.runtime ||
    request.target !== data.client ||
    request.task_id !== data.task ||
    request.project_id !== data.project
  )
    return false;
  const control = store.getGrant(data.grant),
    read = store.getGrant(data.readGrant);
  const binding = read?.connection_constraint;
  if (
    !control ||
    !read ||
    !binding ||
    binding.task_id !== data.task ||
    binding.connection_id !== request.connection_id ||
    ![control, read].every(
      (g) =>
        g.project_id === data.project &&
        g.run_id === data.run &&
        g.run_epoch === epoch &&
        g.member_id === data.member &&
        g.native_binding === "desktop/" + data.runtime,
    )
  )
    return false;
  const registration = store.getResource(request.connection_id);
  if (
    registration?.kind !== "connection_registration" ||
    registration.project_id !== data.project ||
    registration.data.runtime_id !== data.runtime ||
    registration.data.member_id !== data.member ||
    registration.data.target !== data.client ||
    registration.data.configuration_fingerprint !==
      request.configuration_fingerprint
  )
    return false;
  if (data.client === "deepseek_harness") {
    const { dsh_execution: receipt, dsh_exit: exit } = decision.data;
    return (
      receipt?.state === "closed" &&
      receipt.exit_observed === true &&
      receipt.fault === null &&
      exit?.instance_id === instance_id &&
      exit.code === 0 &&
      exit.forced === false
    );
  }
  const row = store.getResource<CodexRuntimeData>(data.runtime);
  if (row?.kind !== "adapter_runtime" || row.project_id !== data.project)
    return false;
  const d = row.data;
  return (
    d.target === "codex" &&
    d.mode === "app_server_thread" &&
    d.source === "official_codex" &&
    d.grant_id === data.grant &&
    d.instance_id === instance_id &&
    d.instruction_task_id === data.task &&
    d.configuration_fingerprint === request.configuration_fingerprint &&
    d.state === "closed" &&
    d.fault === null &&
    d.exit?.exit_observed === true &&
    d.exit.code === 0 &&
    d.exit.forced === false &&
    d.exit.fault === null
  );
}

// Retire credentials even when an exit could not be established. Keep that run blocked.
export function retireAttempt(
  w: WorkspaceService,
  runtime: string,
  disposition: "stopped" | "unknown" | "recover",
  report?: ReleaseSummary,
) {
  const s = w.store;
  s.transaction(() => {
    const row = attempt(s, runtime);
    if (!row || row.data.phase === "released") return;
    const data = row.data,
      run = s.getRun(data.run);
    if (
      !run ||
      run.native_binding !== "desktop/" + runtime ||
      run.project_id !== data.project
    )
      reject(409, "EXECUTION_RELEASE_INCOMPLETE");
    const stopped =
      data.phase !== "unknown" &&
      run.state !== "unknown" &&
      disposition !== "unknown" &&
      (data.phase !== "running" ||
        (disposition === "recover" && observedNormalExit(s, data, run.epoch)));
    retireConnectionGuard(s, data.readGrant);
    for (const id of [data.grant, data.readGrant]) {
      const grant = s.getGrant(id);
      if (grant && grant.run_id === data.run && grant.state !== "revoked")
        s.updateGrant({ ...grant, state: "revoked" });
    }
    new ConnectionRegistry(w).retireExecution(data.project, runtime);
    const state = stopped ? "closed" : "unknown";
    if (run.state !== state) s.putRun({ ...run, state });
    if (data.phase !== "unknown")
      changePhase(s, runtime, stopped ? "released" : "unknown", w.now());
    if (report) {
      const updated = attempt(s, runtime)!;
      updated.data.report = { ...report, release_completed: stopped };
      updated.revision = nextRevision(updated.revision);
      s.putResource(updated);
    }
  });
}

/** Only at startup under the desktop database lease. Never replay an approved command. */
export function recoverAttempts(w: WorkspaceService) {
  const rows = w.store.db
    .prepare(
      "SELECT id FROM resources WHERE kind=? AND json_extract(data,'$.phase') <> 'released'",
    )
    .all(kind);
  for (const row of rows) {
    const data = w.store.getResource<Attempt>(String(row.id))!.data;
    retireAttempt(w, data.runtime, "recover");
  }
}

export function blockedTask(store: Store, task: string) {
  const row = store.db
    .prepare(
      `SELECT d.project_id, json_extract(r.data,'$.task') AS blocking_task_id
    FROM workspace_drafts d JOIN resources r ON r.project_id=d.project_id
    WHERE d.id=? AND r.kind=? AND json_extract(r.data,'$.phase')='unknown'
      AND (json_extract(r.data,'$.task')=d.id OR json_extract(r.data,'$.member')=d.assignee_id)
    ORDER BY blocking_task_id=d.id DESC, r.rowid DESC LIMIT 1`,
    )
    .get(task, kind);
  if (row)
    return {
      state: "blocked" as const,
      phase: "unknown" as const,
      project_id: String(row.project_id),
      task_id: task,
      blocking_task_id: String(row.blocking_task_id),
    };
  return undefined;
}

export function hasUnconfirmedExit(store: Store, member: string) {
  return !!store.db
    .prepare(
      `SELECT 1 FROM resources WHERE kind=? AND json_extract(data,'$.member')=?
    AND json_extract(data,'$.phase')='unknown' LIMIT 1`,
    )
    .get(kind, member);
}
