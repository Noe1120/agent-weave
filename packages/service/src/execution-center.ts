import { uuid } from "./adapter-contract.ts";
import {
  attempt,
  type Attempt,
  type ReleaseSummary,
} from "./desktop-attempt.ts";
import { nextRevision } from "./domain.ts";
import type { Store } from "./store.ts";
import { reject } from "./workspace-auth.ts";
import type { WorkspaceService } from "./workspace-service.ts";

export function confirmReportFile(store: Store, runtime: string) {
  store.transaction(() => {
    const row = attempt(store, runtime);
    if (!row?.data.report || !["released", "unknown"].includes(row.data.phase))
      reject(409, "EXECUTION_RELEASE_INCOMPLETE");
    row.data.report.file_saved = true;
    row.revision = nextRevision(row.revision);
    store.putResource(row);
  });
}

// Explicit projection. Credentials, client output and local paths stay out of the feed.
function summary(report: ReleaseSummary | undefined) {
  if (!report) return null;
  return {
    decision: report.decision,
    task_reads: report.task_reads,
    tokens: report.tokens,
    exit_observed: report.exit_observed,
    reply_matches: report.reply_matches,
    release_completed: report.release_completed,
    file_saved: report.file_saved ?? null,
  };
}

export function executionPage(
  w: WorkspaceService,
  project: string,
  history: boolean,
  before: string | null,
  positions: Map<string, number>,
) {
  if (!uuid(project) || (before !== null && (!history || !uuid(before))))
    reject(400, "INVALID_REQUEST");
  const db = w.store.db;
  if (!db.prepare("SELECT 1 FROM workspace_projects WHERE id=?").get(project))
    reject(404, "NOT_FOUND_OR_DENIED");
  let cursor: number | null = null;
  if (before) {
    const row = db
      .prepare(
        `SELECT rowid FROM resources WHERE project_id=? AND kind='desktop_attempt'
      AND id=? AND json_extract(data,'$.phase')='released'`,
      )
      .get(project, "desktop-attempt:" + before);
    if (!row) reject(404, "NOT_FOUND_OR_DENIED");
    cursor = Number(row.rowid);
  }
  const pageSize = 50;
  const rows = db
    .prepare(
      `SELECT r.data,d.title,m.name FROM resources r
    JOIN workspace_drafts d ON d.project_id=r.project_id AND d.id=json_extract(r.data,'$.task')
    JOIN workspace_members m ON m.project_id=r.project_id AND m.id=json_extract(r.data,'$.member')
    WHERE r.project_id=? AND r.kind='desktop_attempt'
    AND (json_extract(r.data,'$.phase')='released')=? AND (? IS NULL OR r.rowid<?)
    ORDER BY r.rowid DESC LIMIT ?`,
    )
    .all(project, Number(history), cursor, cursor, history ? pageSize + 1 : -1);
  const more = history && rows.length > pageSize;
  if (more) rows.pop();
  const now = w.now();
  const items = rows.map((row) => {
    const data = JSON.parse(String(row.data)) as Attempt;
    const phase =
      data.phase === "released" ? (data.outcome ?? "released") : data.phase;
    const end = phase === "running" ? now : data.endedAt;
    return {
      runtime_id: data.runtime,
      task_id: data.task,
      title: data.title ?? String(row.title),
      member: data.memberName ?? String(row.name),
      target: data.client,
      phase,
      prepared_at: data.preparedAt ?? null,
      duration_ms:
        data.startedAt !== undefined &&
        end !== undefined &&
        end >= data.startedAt
          ? end - data.startedAt
          : null,
      queue_position: positions.get(data.runtime) ?? null,
      report: summary(data.report),
    };
  });
  if (!history) {
    const priority = (phase: string) =>
      phase === "running" ? 0 : phase === "queued" ? 1 : 2;
    items.sort(
      (a, b) =>
        priority(a.phase) - priority(b.phase) ||
        (a.queue_position ?? 0) - (b.queue_position ?? 0),
    );
  }
  return { items, before: more ? items.at(-1)!.runtime_id : null };
}
