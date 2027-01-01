import { uuid } from "./adapter-contract.ts";
import { type Attempt, type ReleaseSummary } from "./desktop-attempt.ts";
import { reject } from "./workspace-auth.ts";
import type { WorkspaceService } from "./workspace-service.ts";

export interface HistoryFilters {
  query: string | null;
  filter: string | null;
}

const pendingReport = `json_type(r.data,'$.report.release_completed')='true'
  AND json_type(r.data,'$.report.file_saved')='false'
  AND json_type(r.data,'$.report.pending')='object'`;

// Explicit projection. Credentials, client output and local paths stay out of the feed.
function summary(report: ReleaseSummary | undefined, canRetry: boolean) {
  if (!report) return null;
  return {
    decision: report.decision,
    task_reads: report.task_reads,
    tokens: report.tokens,
    exit_observed: report.exit_observed,
    reply_matches: report.reply_matches,
    release_completed: report.release_completed,
    file_saved: report.file_saved ?? null,
    can_retry: canRetry,
  };
}

export function executionPage(
  w: WorkspaceService,
  project: string,
  history: boolean,
  before: string | null,
  positions: Map<string, number>,
  { query, filter }: HistoryFilters = { query: null, filter: null },
) {
  if (
    !uuid(project) ||
    (before !== null && !uuid(before)) ||
    (!history && (before !== null || query !== null || filter !== null))
  )
    reject(400, "INVALID_REQUEST");
  const db = w.store.db;
  if (!db.prepare("SELECT 1 FROM workspace_projects WHERE id=?").get(project))
    reject(404, "NOT_FOUND_OR_DENIED");
  const conditions = [
    "r.project_id=?",
    "r.kind='desktop_attempt'",
    "(json_extract(r.data,'$.phase')='released')=?",
  ];
  const params: (string | number)[] = [project, Number(history)];
  if (before) {
    const row = db
      .prepare(
        `SELECT rowid FROM resources WHERE project_id=? AND kind='desktop_attempt'
      AND id=? AND json_extract(data,'$.phase')='released'`,
      )
      .get(project, "desktop-attempt:" + before);
    if (!row) reject(404, "NOT_FOUND_OR_DENIED");
    // Keep the upper bound directly searchable in resources_project, even on deep pages.
    conditions.push("r.rowid < ?");
    params.push(Number(row.rowid));
  }
  if (filter === "pending") {
    conditions.push(pendingReport);
  } else if (filter !== null) {
    if (!["finished", "failed", "interrupted", "cancelled"].includes(filter))
      reject(400, "INVALID_REQUEST");
    conditions.push("json_extract(r.data,'$.outcome')=?");
    params.push(filter);
  }
  if (query !== null) {
    const text = query.trim();
    if (!text || query.includes("\0") || Array.from(query).length > 200)
      reject(400, "INVALID_REQUEST");
    conditions.push(`(instr(lower(coalesce(json_extract(r.data,'$.title'),d.title)),lower(?))
      OR instr(lower(coalesce(json_extract(r.data,'$.memberName'),m.name)),lower(?))
      OR instr(lower(json_extract(r.data,'$.runtime')),lower(?)))`);
    params.push(text, text, text);
  }
  const pageSize = 50;
  const rows = db
    .prepare(
      `SELECT r.data,d.title,m.name,(${pendingReport}) AS can_retry FROM resources r
    JOIN workspace_drafts d ON d.project_id=r.project_id AND d.id=json_extract(r.data,'$.task')
    JOIN workspace_members m ON m.project_id=r.project_id AND m.id=json_extract(r.data,'$.member')
    WHERE ${conditions.join(" AND ")}
    ORDER BY r.rowid DESC LIMIT ?`,
    )
    .all(...params, history ? pageSize + 1 : -1);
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
      report: summary(data.report, row.can_retry === 1),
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
