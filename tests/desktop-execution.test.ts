import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { Store, digest } from "../packages/service/src/store.ts";
import { WorkspaceService } from "../packages/service/src/workspace-service.ts";
import { DesktopExecution } from "../packages/service/src/desktop-execution.ts";
import { ConnectionRegistry } from "../packages/service/src/connection-registry.ts";
import {
  attempt,
  changePhase,
  createAttempt,
  recoverAttempts,
  retireAttempt,
} from "../packages/service/src/desktop-attempt.ts";
import { OwnerTaskAuthorizations } from "../packages/service/src/owner-task-authorizations.ts";
import { tempWorkspace } from "./temp.ts";
import { createServer } from "../packages/service/src/http.ts";
import { CoreService } from "../packages/service/src/service.ts";
import { listenLoopback } from "../packages/service/src/loopback-listener.ts";

function setup(t: TestContext, concurrency = 1) {
  const temp = tempWorkspace(),
    store = new Store(temp.db);
  let offset = 0;
  const w = new WorkspaceService(store, () => Date.now() + offset);
  const { token, csrf } = w.auth.pair(w.auth.newPairing().code);
  const cmd = (kind: string, data: object) => {
    const result = w.command(token, csrf, {
      kind,
      action_id: randomUUID(),
      ...data,
    });
    assert.ok("revision" in result);
    return result;
  };
  const project_id = cmd("create_project", {
    name: "team",
    description: "",
  }).id;
  const add = (name: string) =>
    cmd("add_member", { project_id, name, role: "test", client: "codex" });
  const member = add("first");
  const task = (assignee_id = member.id) =>
    cmd("create_draft", {
      project_id,
      assignee_id,
      title: "sample",
      description: "",
      acceptance: "",
    });
  const clientsFile = join(temp.directory, "clients.json");
  const route = "http://127.0.0.1:1/v1",
    model = "fixture";
  writeFileSync(join(temp.directory, "test.bin"), "inert");
  writeFileSync(
    clientsFile,
    JSON.stringify({
      version: 1,
      clients: [
        {
          target: "codex",
          client_version: "fixture",
          installation_root: temp.directory,
          files: [{ path: "test.bin", sha256: digest("inert") }],
          route,
          model,
        },
      ],
    }),
  );
  const launches: string[] = [];
  let unblock!: () => void;
  const promise = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const barrier = { promise, resolve: unblock };
  const options = {
    root: join(temp.directory, "execution"),
    clientsFile,
    concurrency,
  };
  const engine = new DesktopExecution(w, {
    ...options,
    launcher: (bridge) => ({
      taskProfile: {
        route,
        model,
        project_id,
        task_id: bridge.config.task_ids[0],
      },
      fingerprint: "a".repeat(64),
      clientVersion: "fixture",
      source: "official_codex",
      async launch() {
        launches.push(bridge.config.task_ids[0]);
        await barrier.promise;
        throw Error("INERT_FIXTURE");
      },
    }),
  });
  t.after(async () => {
    barrier.resolve();
    await engine.dispose();
    if (store.db.isOpen) store.close();
    temp.dispose();
  });
  const prepare = async (id: string) => {
    const result = await engine.prepare(token, csrf, {
      project_id,
      task_id: id,
    });
    assert.ok("runtime_id" in result && result.runtime_id);
    return { runtime_id: result.runtime_id };
  };
  type Ref = { runtime_id: string };
  const start = async (id: string) => {
    const ref = await prepare(id);
    await engine.invite(token, csrf, ref);
    await engine.run(token, csrf, { ...ref, soft_tokens: 1000 });
    return ref;
  };
  const phase = (id: string) => engine.view(token, id).phase;
  return {
    db: temp.db,
    clientsFile,
    root: options.root,
    w,
    store,
    token,
    csrf,
    cmd,
    project_id,
    member,
    add,
    task,
    engine,
    prepare,
    launches,
    barrier,
    start,
    phase,
    advance: (ms: number) => {
      offset += ms;
    },
    invite: (r: Ref) => engine.invite(token, csrf, r),
    release: (r: Ref) => engine.release(token, csrf, r),
    run: (r: Ref) => engine.run(token, csrf, { ...r, soft_tokens: 1000 }),
    connections: new ConnectionRegistry(w),
  };
}

async function consoleApi(
  t: TestContext,
  f: Pick<
    ReturnType<typeof setup>,
    "w" | "store" | "token" | "csrf" | "engine"
  >,
) {
  f.w.execution = f.engine;
  const server = createServer(new CoreService(f.store), f.w);
  await listenLoopback(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  return async (
    path: string,
    body?: object,
    csrf = f.csrf,
    token = f.token,
  ) => {
    const response = await fetch(origin + "/v1/console/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        origin,
        cookie: `team_owner=${token}`,
        "x-csrf-token": csrf,
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, ...((await response.json()) as any) };
  };
}

test("owner center scopes queue, cancels only waiting work and retains a redacted receipt", async (t) => {
  const f = setup(t);
  const call = await consoleApi(t, f);
  const a = f.task(),
    b = f.task(),
    c = f.task(),
    first = await f.start(a.id),
    second = await f.start(b.id),
    third = await f.start(c.id);
  const path = `projects/${f.project_id}/executions`;
  const another = f.cmd("create_project", {
    name: "another",
    description: "",
  }).id;
  const changes = () => f.store.db.prepare("SELECT total_changes() n").get()!.n;
  f.advance(2500);
  const before = changes();
  const result = await call(path);
  assert.equal(result.status, 200);
  assert.deepEqual(
    result.data.items.map((x: any) => [x.task_id, x.phase, x.queue_position]),
    [
      [a.id, "running", null],
      [b.id, "queued", 1],
      [c.id, "queued", 2],
    ],
  );
  assert.ok(result.data.items[0].duration_ms >= 2500);
  assert.equal(result.data.items[1].duration_ms, null);
  assert.deepEqual(
    (await call(`projects/${another}/executions`)).data.items,
    [],
  );
  assert.equal((await call(path, undefined, f.csrf, "wrong")).status, 401);
  assert.equal((await call(path + "?before=bad")).status, 400);
  assert.equal(changes(), before);
  const cancel = "execution/cancel-queued";
  const payload = { project_id: f.project_id, ...second };
  assert.equal((await call(cancel, payload, "wrong")).status, 403);
  assert.equal(
    (await call(cancel, { ...second, project_id: another })).status,
    404,
  );
  assert.equal(
    (await call(cancel, { ...first, project_id: f.project_id })).status,
    409,
  );
  assert.equal((await call(cancel, payload)).status, 200);
  assert.equal((await call(cancel, payload)).status, 404);
  assert.equal((await call(path)).data.items[1].queue_position, 1);
  const page = (await call(path + "?history=1")).data;
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].runtime_id, second.runtime_id);
  assert.equal(page.items[0].phase, "cancelled");
  assert.equal(page.items[0].report.decision, "revoked");
  assert.equal(page.items[0].report.task_reads, 0);
  assert.equal(page.items[0].report.tokens, null);
  assert.doesNotMatch(
    JSON.stringify(page),
    /credential|fingerprint|127\.0\.0\.1|grant|report_path|connection_id/,
  );
  f.cmd("update_draft", {
    project_id: f.project_id,
    task_id: b.id,
    expected_revision: b.revision,
    assignee_id: f.member.id,
    title: "renamed",
    description: "",
    acceptance: "",
  });
  assert.equal((await call(path + "?history=1")).data.items[0].title, "sample");
  f.barrier.resolve();
  await t.waitFor(() => assert.equal(f.phase(c.id), "failed"));
  assert.equal(
    (await call(cancel, { ...third, project_id: f.project_id })).status,
    409,
  );
  assert.deepEqual(f.launches, [a.id, c.id]);
  await f.release(first);
  const history = (await call(path + "?history=1")).data.items;
  const elapsed = history.find(
    (x: any) => x.runtime_id === first.runtime_id,
  ).duration_ms;
  assert.ok(elapsed >= 2500);
  f.advance(10000);
  const older = await call(path + "?history=1&before=" + second.runtime_id);
  assert.equal(older.data.items[0].duration_ms, elapsed);
  assert.equal(
    (
      await call(
        `projects/${another}/executions?history=1&before=${second.runtime_id}`,
      )
    ).status,
    404,
  );
});

test("history matches visible snapshots literally, scopes searches and rejects invalid filters", async (t) => {
  const f = setup(t),
    call = await consoleApi(t, f);
  const task = f.task(),
    ref = await f.prepare(task.id);
  await f.release(ref);
  const data = attempt(f.store, ref.runtime_id)!.data;
  const legacy = randomUUID();
  const old = { ...data, runtime: legacy };
  delete old.title;
  delete old.memberName;
  createAttempt(f.store, { ...old, outcome: "interrupted" });
  f.cmd("update_draft", {
    project_id: f.project_id,
    task_id: task.id,
    expected_revision: task.revision,
    assignee_id: f.member.id,
    title: "修订 50%_! + &",
    description: "",
    acceptance: "",
  });
  f.cmd("update_member", {
    project_id: f.project_id,
    member_id: f.member.id,
    expected_revision: f.member.revision,
    name: "归档",
    role: "test",
  });
  const another = f.cmd("create_project", {
    name: "other",
    description: "",
  }).id;
  const path = `projects/${f.project_id}/executions`;
  const changed = () => f.store.db.prepare("SELECT total_changes() n").get()!.n;
  const before = changed();
  const search = async (q: string, project = f.project_id) => {
    const result = await call(
      `projects/${project}/executions?history=1&q=${encodeURIComponent(q)}`,
    );
    assert.equal(result.status, 200);
    return result.data.items.map((x: { runtime_id: string }) => x.runtime_id);
  };
  assert.deepEqual(await search("  SAMPLE  "), [ref.runtime_id]);
  assert.deepEqual(await search("firST"), [ref.runtime_id]);
  assert.deepEqual(await search("归档"), [legacy]);
  assert.deepEqual(await search("%_! + &"), [legacy]);
  assert.deepEqual(await search("%"), [legacy]);
  assert.deepEqual(await search("_"), [legacy]);
  assert.deepEqual(await search(ref.runtime_id.toUpperCase()), [
    ref.runtime_id,
  ]);
  assert.deepEqual(await search("sample", another), []);
  assert.deepEqual(await search(data.grant), []);
  assert.deepEqual(await search("x' OR 1=1 --"), []);
  const interrupted = await call(path + "?history=1&filter=interrupted");
  assert.equal(interrupted.status, 200);
  assert.deepEqual(
    interrupted.data.items.map((x: { runtime_id: string }) => x.runtime_id),
    [legacy],
  );
  for (const params of [
    "q=test",
    "filter=failed",
    "history=1&q=",
    "history=1&q=%20",
    "history=1&q=%00",
    "history=1&q=a&q=b",
    "history=1&filter=pending&filter=failed",
    "history=1&filter=running",
    "history=1&q=" + "x".repeat(201),
  ])
    assert.equal((await call(path + "?" + params)).status, 400, params);
  assert.equal(
    (await call(path + "?history=1&q=sample", undefined, f.csrf, "expired"))
      .status,
    401,
  );
  assert.equal(changed(), before);
  assert.deepEqual(f.launches, []);
});

test("filtered history pages use matching rows across insertions and changes to the cursor report", async (t) => {
  const f = setup(t),
    call = await consoleApi(t, f);
  const ref = await f.prepare(f.task().id);
  mkdirSync(join(f.root, ref.runtime_id, "release-report.json"));
  await assert.rejects(f.release(ref), /EXECUTION_REPORT_WRITE_FAILED/);
  const data = attempt(f.store, ref.runtime_id)!.data;
  const withoutReport = { ...data };
  delete withoutReport.report;
  const ids: string[] = [];
  f.store.transaction(() => {
    for (let i = 0; i < 103; i++) {
      const runtime = randomUUID();
      ids.unshift(runtime);
      createAttempt(f.store, {
        ...data,
        runtime,
        title: "编译",
        outcome: "failed",
      });
      createAttempt(f.store, {
        ...withoutReport,
        runtime: randomUUID(),
        title: "编译",
        outcome: "finished",
      });
      createAttempt(f.store, {
        ...data,
        runtime: randomUUID(),
        title: "其他",
        outcome: "failed",
      });
    }
  });
  const base = `projects/${f.project_id}/executions?history=1&q=${encodeURIComponent("编译")}`;
  const page = async (filter: string, cursor?: string) => {
    const result = await call(
      base + "&filter=" + filter + (cursor ? "&before=" + cursor : ""),
    );
    assert.equal(result.status, 200);
    return result.data.items.map(
      (x: { runtime_id: string }) => x.runtime_id,
    ) as string[];
  };
  const first = await call(base + "&filter=pending");
  assert.equal(first.status, 200);
  assert.equal(first.data.before, ids[49]);
  assert.deepEqual(
    first.data.items.map((x: { runtime_id: string }) => x.runtime_id),
    ids.slice(0, 50),
  );
  assert.deepEqual(await page("failed"), ids.slice(0, 50));
  const cursor = attempt(f.store, first.data.before)!;
  cursor.data.report!.file_saved = true;
  delete cursor.data.report!.pending;
  f.store.putResource(cursor);
  createAttempt(f.store, { ...data, runtime: randomUUID(), title: "编译" });
  assert.deepEqual(
    await page("pending", first.data.before),
    ids.slice(50, 100),
  );
  const last = await call(base + "&filter=pending&before=" + ids[99]);
  assert.deepEqual(
    last.data.items.map((x: { runtime_id: string }) => x.runtime_id),
    ids.slice(100),
  );
  assert.equal(last.data.before, null);
  assert.deepEqual(f.launches, []);
});

test("a failed release file write retains the receipt and retries without relaunching", async (t) => {
  const f = setup(t),
    task = f.task();
  f.barrier.resolve();
  const ref = await f.start(task.id);
  await t.waitFor(() => assert.equal(f.phase(task.id), "failed"));
  const path = join(f.root, ref.runtime_id, "release-report.json");
  mkdirSync(path);
  await assert.rejects(f.release(ref), /EXECUTION_REPORT_WRITE_FAILED/);
  const history = () => f.engine.list(f.token, f.project_id, true, null).items;
  assert.equal(history()[0]?.report?.decision, "consumed");
  assert.equal(history()[0]?.report?.file_saved, false);
  const data = attempt(f.store, ref.runtime_id)!.data;
  assert.equal(f.store.getGrant(data.grant)?.state, "revoked");
  assert.equal(f.store.getRun(data.run)?.state, "closed");
  renameSync(path, path + ".fixture");
  const repeated = await f.release(ref);
  assert.equal(repeated.report.receipt.decision, "consumed");
  assert.equal(history()[0]?.report?.file_saved, true);
  assert.equal(history().length, 1);
  assert.deepEqual(f.launches, [task.id]);
});

test("release history retries a frozen report after database reopen without overwriting files", async (t) => {
  const f = setup(t),
    task = f.task();
  const ref = await f.prepare(task.id);
  const path = join(f.root, ref.runtime_id, "release-report.json");
  writeFileSync(path, "occupied");
  await f.engine.progress(f.token, task.id);
  await assert.rejects(f.release(ref), /EXECUTION_REPORT_WRITE_FAILED/);
  assert.equal(readFileSync(path, "utf8"), "occupied");
  await f.engine.progress(f.token, task.id);
  await f.engine.dispose();
  f.store.close();
  const store = new Store(f.db);
  const w = new WorkspaceService(store);
  recoverAttempts(w);
  const engine = new DesktopExecution(w, {
    root: f.root,
    clientsFile: f.clientsFile,
  });
  const session = w.auth.pair(w.auth.newPairing().code);
  try {
    const call = await consoleApi(t, { store, w, engine, ...session });
    const api = "execution/retry-report",
      body = { project_id: f.project_id, ...ref };
    const history = async () =>
      (await call(`projects/${f.project_id}/executions?history=1`)).data
        .items[0].report;
    const summary = await history();
    assert.equal(summary.can_retry, true);
    assert.equal(summary.pending, undefined);
    assert.equal((await call(api, body, "wrong")).status, 403);
    assert.equal(
      (await call(api, { ...body, project_id: randomUUID() })).status,
      404,
    );
    assert.equal((await call(api, { ...body, path })).status, 400);
    assert.equal((await call(api, body)).code, "EXECUTION_REPORT_WRITE_FAILED");
    assert.equal(readFileSync(path, "utf8"), "occupied");
    renameSync(path, path + ".fixture");
    const result = await call(api, body);
    assert.equal(result.status, 200);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(result.data.report, saved);
    assert.equal(saved.progress_queries, 1);
    assert.equal(saved.exit_observed, "UNKNOWN");
    assert.equal(saved.amount, "UNKNOWN");
    assert.equal(saved.launch_attempts, 0);
    assert.equal((await history()).file_saved, true);
    assert.equal((await history()).can_retry, false);
    assert.equal((await call(api, body)).status, 409);
    const row = attempt(store, ref.runtime_id)!;
    assert.equal(row.data.report!.pending, undefined);
    row.data.report!.file_saved = false;
    store.putResource(row);
    assert.equal((await history()).can_retry, false);
    const legacy = await call(
      `projects/${f.project_id}/executions?history=1&filter=pending`,
    );
    assert.equal(legacy.status, 200);
    assert.deepEqual(legacy.data.items, []);
    assert.equal((await call(api, body)).status, 409);
  } finally {
    await engine.dispose();
    store.close();
  }
});

test("retry confirms an already published report after SQLite confirmation failed", async (t) => {
  const f = setup(t);
  const ref = await f.prepare(f.task().id);
  const path = join(f.root, ref.runtime_id, "release-report.json");
  f.store.db
    .exec(`CREATE TEMP TRIGGER interrupt_confirmation BEFORE UPDATE ON resources
    WHEN NEW.kind='desktop_attempt' AND json_extract(NEW.data,'$.report.file_saved')=1
    BEGIN SELECT RAISE(ABORT, 'confirmation interrupted'); END`);
  await assert.rejects(f.release(ref), /EXECUTION_REPORT_WRITE_FAILED/);
  const initial = statSync(path, { bigint: true });
  assert.equal(
    attempt(f.store, ref.runtime_id)?.data.report?.file_saved,
    false,
  );
  f.store.db.exec("DROP TRIGGER interrupt_confirmation");
  const body = { project_id: f.project_id, ...ref };
  const retry = () => f.engine.retryReport(f.token, f.csrf, body);
  const first = retry();
  await assert.rejects(retry(), /EXECUTION_BUSY/);
  const saved = await first;
  assert.deepEqual(saved.report, JSON.parse(readFileSync(path, "utf8")));
  const final = statSync(path, { bigint: true });
  assert.equal(final.ino, initial.ino);
  assert.equal(final.mtimeNs, initial.mtimeNs);
  assert.equal(attempt(f.store, ref.runtime_id)?.data.report?.file_saved, true);
  assert.deepEqual(f.launches, []);
});

test("retrying a blocked report after restart leaves the task and assignee fenced", async (t) => {
  const f = setup(t);
  const task = f.task(),
    sibling = f.task();
  const ref = await f.prepare(task.id);
  await f.invite(ref);
  const id = ref.runtime_id;
  const path = join(f.root, id, "release-report.json");
  mkdirSync(path);
  const prepared = attempt(f.store, id)!.data;
  // Invitations reserve a read-grant ID. Issuance requires an approved turn.
  assert.equal(f.store.getGrant(prepared.readGrant), undefined);
  assert.equal(f.store.getGrant(prepared.grant)?.state, "active");
  // The run already lost its exit proof before the owner requested release.
  retireAttempt(f.w, id, "unknown");
  await assert.rejects(f.release(ref), /EXECUTION_REPORT_WRITE_FAILED/);
  const inconsistent = attempt(f.store, id)!;
  inconsistent.data.report!.release_completed = true;
  f.store.putResource(inconsistent);
  await assert.rejects(f.release(ref), /EXECUTION_REPORT_NOT_PENDING/);
  inconsistent.data.report!.release_completed = false;
  f.store.putResource(inconsistent);
  await f.engine.dispose();
  f.store.close();
  const store = new Store(f.db);
  const w = new WorkspaceService(store);
  recoverAttempts(w);
  const engine = new DesktopExecution(w, {
    root: f.root,
    clientsFile: f.clientsFile,
  });
  const session = w.auth.pair(w.auth.newPairing().code);
  try {
    const call = await consoleApi(t, { store, w, engine, ...session });
    const active = `projects/${f.project_id}/executions`;
    const retry = "execution/retry-report";
    const payload = { project_id: f.project_id, ...ref };
    const item = async () => (await call(active)).data.items[0];
    assert.equal((await item()).phase, "unknown");
    assert.equal((await item()).report.can_retry, true);
    assert.equal((await call(retry, payload, "invalid")).status, 403);
    assert.equal(
      (await call(retry, { ...payload, project_id: randomUUID() })).status,
      404,
    );
    const row = attempt(store, id)!;
    row.data.report!.release_completed = true;
    store.putResource(row);
    assert.equal((await item()).report.can_retry, false);
    assert.equal((await call(retry, payload)).status, 409);
    row.data.report!.release_completed = false;
    store.putResource(row);
    assert.equal(
      (await call(retry, payload)).code,
      "EXECUTION_REPORT_WRITE_FAILED",
    );
    renameSync(path, path + ".fixture");
    const result = await call(retry, payload);
    assert.equal(result.status, 200);
    assert.equal(result.data.state, "blocked");
    assert.equal(result.data.blocking_task_id, task.id);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(saved.release_completed, false);
    assert.equal(saved.exit_observed, "UNKNOWN");
    assert.equal(saved.launch_attempts, 0);
    assert.equal((await item()).report.file_saved, true);
    assert.equal((await item()).report.can_retry, false);
    assert.deepEqual((await call(active + "?history=1")).data.items, []);
    assert.equal((await call(retry, payload)).status, 409);
    recoverAttempts(w);
    assert.equal(store.getRun(row.data.run)?.state, "unknown");
    assert.equal(store.getGrant(row.data.grant)?.state, "revoked");
    assert.equal(store.getGrant(row.data.readGrant), undefined);
    for (const target of [task, sibling]) {
      const status = (await call("execution?task_id=" + target.id)).data;
      assert.equal(status.state, "blocked");
      assert.equal(status.blocking_task_id, task.id);
    }
    assert.deepEqual(f.launches, []);
  } finally {
    await engine.dispose();
    store.close();
  }
});

test("a repeated release cannot put a confirmed blocked report back into the retry state", async (t) => {
  const f = setup(t);
  const task = f.task();
  const ref = await f.prepare(task.id);
  retireAttempt(f.w, ref.runtime_id, "unknown");
  for (let i = 0; i < 2; i++) {
    await assert.rejects(f.release(ref), /EXECUTION_RELEASE_INCOMPLETE/);
    assert.equal(f.engine.view(f.token, task.id).state, "blocked");
    assert.equal(
      attempt(f.store, ref.runtime_id)?.data.report?.file_saved,
      true,
    );
  }
});

test("a cancelled draft can be prepared again with a new identity", async (t) => {
  const f = setup(t),
    task = f.task();
  const first = await f.prepare(task.id);
  await f.release(first);
  const second = await f.prepare(task.id);
  assert.notEqual(second.runtime_id, first.runtime_id);
  await assert.rejects(f.invite(first), /NOT_FOUND_OR_DENIED/);
  await assert.rejects(f.run(second), /CONNECTION_REQUIRED/);
});

test("parallel members use separate slots, a member never overlaps, and dispatch obeys the cap", async (t) => {
  const f = setup(t, 2),
    a = f.task(),
    b = f.task(),
    c = f.task(f.add("two").id),
    d = f.task(f.add("three").id);
  const first = await f.start(a.id);
  await f.start(b.id);
  await f.start(c.id);
  await f.start(d.id);
  assert.deepEqual(
    [a, b, c, d].map((x) => f.phase(x.id)),
    ["running", "queued", "running", "queued"],
  );
  assert.deepEqual(f.launches, [a.id, c.id]);
  assert.throws(() => f.engine.view(f.token), /TASK_ID_REQUIRED/);
  const progress = f.engine.progress(
    f.token,
    a.id,
    first.runtime_id + ":running",
  );
  f.barrier.resolve();
  const result = await progress;
  assert.ok(result.state === "started" && result.phase === "failed");
  await t.waitFor(() =>
    assert.deepEqual([f.phase(d.id), f.phase(b.id)], ["failed", "failed"]),
  );
  assert.deepEqual(f.launches, [a.id, c.id, b.id, d.id]);
  assert.equal((await f.release(first)).report.progress_writes, 0);
});

test("release, revocation and a changed assignee prevent dispatch from the queue", async (t) => {
  const f = setup(t),
    a = f.task(),
    b = f.task(),
    c = f.task(),
    d = f.task();
  await f.start(a.id);
  const cancel = await f.start(b.id),
    revoke = await f.start(c.id);
  await f.start(d.id);
  assert.equal((await f.release(cancel)).report.receipt.decision, "revoked");
  new OwnerTaskAuthorizations(f.w).revoke(f.token, f.csrf, {
    project_id: f.project_id,
    ...revoke,
  });
  f.cmd("update_draft", {
    project_id: f.project_id,
    task_id: d.id,
    expected_revision: d.revision,
    assignee_id: f.add("other").id,
    title: "updated",
    description: "",
    acceptance: "",
  });
  f.barrier.resolve();
  await t.waitFor(() => assert.equal(f.phase(d.id), "failed"));
  assert.equal(f.phase(c.id), "failed");
  assert.deepEqual(f.launches, [a.id]);
});

test("queued approval expires while another member still owns the slot", async (t) => {
  const f = setup(t),
    a = f.task(),
    b = f.task(f.add("second").id);
  await f.start(a.id);
  const waiting = await f.start(b.id);
  assert.equal(f.phase(b.id), "queued");
  f.advance(241000);
  await t.waitFor(() => assert.equal(f.phase(b.id), "failed"), {
    timeout: 3000,
  });
  assert.deepEqual(f.launches, [a.id]);
  assert.equal((await f.release(waiting)).report.receipt.decision, "expired");
});

test("a new attempt retains history and the project summary selects just the latest receipt", async (t) => {
  const f = setup(t),
    task = f.task();
  f.barrier.resolve();
  for (let i = 0; i < 2; i++) {
    const ref = await f.start(task.id);
    await t.waitFor(() => assert.equal(f.phase(task.id), "failed"));
    await f.release(ref);
  }
  const decisions = new OwnerTaskAuthorizations(f.w);
  const history = decisions.list(f.token, f.project_id);
  assert.equal(history.length, 2);
  assert.ok(
    history.every(
      (item) => item.outcome === "failed" && item.execution?.state === "failed",
    ),
  );
  assert.deepEqual(decisions.list(f.token, f.project_id, true), [history[0]]);
});

test("startup retires idle credentials and retains unconfirmed exit barriers", async (t) => {
  const f = setup(t),
    a = f.task(),
    b = f.task();
  const idle = await f.prepare(a.id),
    lost = await f.prepare(b.id);
  await f.invite(idle);
  await f.invite(lost);
  // Simulate the persisted boundary just before dispatch in a previous process.
  changePhase(f.store, lost.runtime_id, "queued", f.w.now());
  changePhase(f.store, lost.runtime_id, "running", f.w.now());
  recoverAttempts(f.w);
  recoverAttempts(f.w);
  for (const ref of [idle, lost]) {
    const record = attempt(f.store, ref.runtime_id)!.data;
    assert.equal(f.store.getGrant(record.grant)?.state, "revoked");
    assert.equal(
      f.store.getRun(record.run)?.state,
      ref === idle ? "closed" : "unknown",
    );
  }
  assert.ok(
    f.connections
      .list(f.token, f.project_id)
      .every((c) => c.state === "revoked"),
  );
  const next = await f.prepare(f.task().id);
  await f.invite(next);
  await assert.rejects(f.run(next), /EXECUTION_EXIT_UNKNOWN/);
  assert.deepEqual(f.launches, []);
});

test("after restart the owner sees which task blocks a member without restoring credentials", async (t) => {
  const f = setup(t),
    lost = f.task(),
    sibling = f.task(),
    other = f.task(f.add("other").id);
  const ref = await f.prepare(lost.id);
  await f.invite(ref);
  changePhase(f.store, ref.runtime_id, "queued", f.w.now());
  changePhase(f.store, ref.runtime_id, "running", f.w.now());
  recoverAttempts(f.w);
  await f.engine.dispose();
  const restarted = new DesktopExecution(f.w, {
    root: "unused",
    clientsFile: "unused",
  });
  const changes = () =>
    f.store.db.prepare("SELECT total_changes() AS n").get()!.n;
  const before = changes();
  for (const task of [lost, sibling]) {
    assert.deepEqual(await restarted.progress(f.token, task.id), {
      state: "blocked",
      phase: "unknown",
      project_id: f.project_id,
      task_id: task.id,
      blocking_task_id: lost.id,
    });
  }
  assert.deepEqual(await restarted.progress(f.token, other.id), {
    state: "idle",
  });
  await assert.rejects(
    restarted.progress("invalid", lost.id),
    /SESSION_REQUIRED/,
  );
  await assert.rejects(
    restarted.release(f.token, f.csrf, ref),
    /NOT_FOUND_OR_DENIED/,
  );
  assert.equal(changes(), before);
  assert.deepEqual(f.launches, []);
  await restarted.dispose();
});

test("archive after invite prevents approval and launch", async (t) => {
  const f = setup(t),
    task = f.task(),
    r = await f.prepare(task.id);
  await f.invite(r);
  f.cmd("archive_draft", {
    project_id: f.project_id,
    task_id: task.id,
    expected_revision: task.revision,
  });
  f.barrier.resolve();
  await assert.rejects(f.run(r), /EXECUTION_TASK_CHANGED/);
  assert.deepEqual(f.launches, []);
  assert.equal((await f.release(r)).report.receipt.decision, "none");
});

test("release retires only the owned connection and the next task can invite", async (t) => {
  const f = setup(t);
  const r = await f.prepare(f.task().id);
  await f.invite(r);
  const [c] = f.connections.list(f.token, f.project_id);
  await f.release(r);
  assert.equal(f.connections.registered(c!.connection_id), undefined);
  const manual = f.connections.invite(f.token, f.csrf, {
    project_id: f.project_id,
    member_id: f.member.id,
    action_id: randomUUID(),
    expected_member_revision: f.member.revision,
    configuration_fingerprint: "b".repeat(64),
  });
  const next = await f.prepare(f.task().id);
  await f.invite(next);
  await f.release(next);
  assert.equal(
    f.connections
      .list(f.token, f.project_id)
      .find((x) => x.connection_id === manual.connection_id)?.state,
    "pending",
  );
});
