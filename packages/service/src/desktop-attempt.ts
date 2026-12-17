import { nextRevision, type Resource } from "./domain.ts";
import type { Store } from "./store.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import { retireConnectionGuard } from "./connection-grant-guard.ts";
import type { WorkspaceService } from "./workspace-service.ts";
import { reject } from "./workspace-auth.ts";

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
  outcome?: "finished" | "failed" | "unknown";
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

export function changePhase(store: Store, runtime: string, phase: Phase) {
  const row = attempt(store, runtime);
  if (!row || row.data.phase === "released") reject(409, "EXECUTION_CLOSING");
  if (
    phase !== "released" &&
    phase !== "unknown" &&
    !transitions[row.data.phase].includes(phase)
  )
    reject(409, "EXECUTION_INVALID_PHASE");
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

// Retire credentials even when an exit could not be established. Keep that run blocked.
export function retireAttempt(
  w: WorkspaceService,
  runtime: string,
  stopped: boolean,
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
    if (data.phase === "unknown" || run.state === "unknown") stopped = false;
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
      changePhase(s, runtime, stopped ? "released" : "unknown");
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
    retireAttempt(
      w,
      data.runtime,
      data.phase !== "running" && data.phase !== "unknown",
    );
  }
}

export function hasUnconfirmedExit(store: Store, member: string) {
  return !!store.db
    .prepare(
      `SELECT 1 FROM resources WHERE kind=? AND json_extract(data,'$.member')=?
    AND json_extract(data,'$.phase')='unknown' LIMIT 1`,
    )
    .get(kind, member);
}
