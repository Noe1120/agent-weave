import { randomUUID } from "node:crypto";
import { link, lstat, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { assertLocalRoot } from "./broker-paths.ts";
import { attempt, type Attempt } from "./desktop-attempt.ts";
import { nextRevision } from "./domain.ts";
import type { Store } from "./store.ts";
import { reject } from "./workspace-auth.ts";

const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : "UNKNOWN";
const status = (value: string, allowed: string[]) =>
  allowed.includes(value) ? value : "UNKNOWN";

// Project scalar observations only, including when the database has been reopened.
function projectReport(data: Attempt) {
  const summary = data.report;
  const facts = summary?.pending;
  if (!summary || summary.file_saved !== false || !facts)
    reject(409, "EXECUTION_REPORT_NOT_PENDING");
  return {
    release_completed: summary.release_completed === true,
    target: status(data.client, ["codex", "deepseek_harness"]),
    launch_attempts_after_prepare: count(facts.launch_attempts_after_prepare),
    launch_attempts: count(facts.launch_attempts),
    turns: count(facts.turns),
    rejected_repeat_runs: count(facts.rejected_repeat_runs),
    task_reads: count(summary.task_reads),
    progress_queries: count(facts.progress_queries),
    progress_writes: count(facts.progress_writes),
    receipt: {
      decision: status(summary.decision, [
        "none",
        "approved",
        "consumed",
        "revoked",
        "expired",
        "invalidated",
      ]),
      execution: status(facts.execution, [
        "closed",
        "failed",
        "disconnected",
        "unknown",
      ]),
      turn_state: status(facts.turn_state, [
        "none",
        "completed",
        "failed",
        "interrupted",
        "unknown",
      ]),
      tokens: count(summary.tokens),
    },
    exit_observed: summary.exit_observed === true ? true : "UNKNOWN",
    exit_code: Number.isSafeInteger(facts.exit_code)
      ? facts.exit_code
      : "UNKNOWN",
    forced_exit:
      typeof facts.forced_exit === "boolean" ? facts.forced_exit : "UNKNOWN",
    reply_matches:
      typeof summary.reply_matches === "boolean"
        ? summary.reply_matches
        : "UNKNOWN",
    residual_config_files: count(facts.residual_config_files),
    original_processes_unchanged: "UNKNOWN",
    source_config_unchanged: "UNKNOWN",
    amount: "UNKNOWN",
  };
}

// A previous publish can have succeeded just before SQLite confirmation failed.
// Compare only a regular file of the exact expected length, without following links.
async function matchesReport(path: string, expected: Buffer) {
  const entry = await lstat(path, { bigint: true });
  if (
    !entry.isFile() ||
    entry.nlink !== 1n ||
    entry.size !== BigInt(expected.length)
  )
    return false;
  const file = await open(path, "r");
  try {
    const opened = await file.stat({ bigint: true });
    if (
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      opened.size !== entry.size
    )
      return false;
    const bytes = Buffer.alloc(expected.length + 1);
    const { bytesRead } = await file.read(bytes);
    return (
      bytesRead === expected.length &&
      bytes.subarray(0, bytesRead).equals(expected)
    );
  } finally {
    await file.close();
  }
}

async function publishFile(path: string, bytes: Buffer) {
  const temporary = path + "." + randomUUID();
  const file = await open(temporary, "wx");
  try {
    try {
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
    // Atomically publish completed bytes only if the destination is vacant.
    try {
      await link(temporary, path);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        !(await matchesReport(path, bytes))
      )
        throw error;
    }
  } finally {
    await unlink(temporary);
  }
}

export async function publishReport(
  store: Store,
  root: string,
  runtime: string,
) {
  const row = attempt(store, runtime);
  if (
    !row ||
    row.data.runtime !== runtime ||
    !["released", "unknown"].includes(row.data.phase)
  )
    reject(409, "EXECUTION_RELEASE_INCOMPLETE");
  const report = projectReport(row.data);
  const path = join(root, runtime, "release-report.json");
  try {
    assertLocalRoot(join(root, runtime));
    await publishFile(
      path,
      Buffer.from(JSON.stringify(report, null, 2) + "\n"),
    );
    store.transaction(() => {
      const latest = attempt(store, runtime);
      if (!latest?.data.report || latest.revision !== row.revision)
        reject(409, "EXECUTION_REPORT_NOT_PENDING");
      latest.data.report.file_saved = true;
      delete latest.data.report.pending;
      latest.revision = nextRevision(latest.revision);
      store.putResource(latest);
    });
  } catch {
    reject(500, "EXECUTION_REPORT_WRITE_FAILED");
  }
  return { report, report_path: path };
}
