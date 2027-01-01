// Compiled desktop execution path with the repository's relay host, never a vendor client:
// owner creates project/member/task over HTTP -> prepare (no launch) -> invite ->
// approve-and-run once -> bridge reads the task -> receipt -> second run refused -> release.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tempWorkspace } from "./temp.ts";
import { fixtureRelayLauncher } from "./owner-codex-task-support.mjs";
import { Store } from "../dist/packages/service/src/store.js";
import { CoreService } from "../dist/packages/service/src/service.js";
import { WorkspaceService } from "../dist/packages/service/src/workspace-service.js";
import { createServer } from "../dist/packages/service/src/http.js";
import { listenLoopback } from "../dist/packages/service/src/loopback-listener.js";
import { DesktopExecution } from "../dist/packages/service/src/desktop-execution.js";
import {
  recoverAttempts,
  attempt,
  retireAttempt,
} from "../dist/packages/service/src/desktop-attempt.js";
import { OwnerTaskAuthorizations } from "../dist/packages/service/src/owner-task-authorizations.js";

const temp = tempWorkspace();
const store = new Store(join(temp.directory, "core.sqlite"));
const w = new WorkspaceService(store);
const install = join(temp.directory, "codex");
mkdirSync(install);
writeFileSync(join(install, "codex.exe"), "synthetic pinned binary");
w.clientsFile = join(temp.directory, "clients.json");
const pin = (sha) =>
  writeFileSync(
    w.clientsFile,
    JSON.stringify({
      version: 1,
      clients: [
        {
          target: "codex",
          client_version: "fixture-1",
          installation_root: install,
          files: [{ path: "codex.exe", sha256: sha }],
          route: "http://127.0.0.1:15721/v1",
          model: "offline-fixture",
        },
      ],
    }),
  );
const good = createHash("sha256")
  .update("synthetic pinned binary")
  .digest("hex");
let launcherFacts;
const execution = new DesktopExecution(w, {
  root: join(temp.directory, "execution"),
  clientsFile: w.clientsFile,
  dshHost: (cwd) =>
    spawn(process.execPath, [resolve("tests/fixtures/dsh-acp-task-host.mjs")], {
      cwd,
      env: { SystemRoot: process.env.SystemRoot },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    }),
  launcher: (bridge, dataRoot) => {
    const built = fixtureRelayLauncher(bridge, {
      clientData: dataRoot,
      route: "http://127.0.0.1:15721/v1",
      model: "offline-fixture",
    });
    launcherFacts = built.facts;
    return built.launcher;
  },
});
w.execution = execution;
const server = createServer(new CoreService(store), w);
const report = { qualification: "COMPILED_SYNTHETIC_DESKTOP_EXECUTION" };
// Snapshot the synthetic receipts at the boundary between the adapter's
// durable close and the scheduler's final outcome, leaving the live DB alone.
async function checkRestart(view, fault) {
  const file = join(temp.directory, randomUUID() + ".sqlite");
  store.db.prepare("VACUUM INTO ?").run(file);
  const snapshot = new Store(file);
  const id = view.runtime_id;
  const row = attempt(snapshot, id);
  row.data.phase = "running";
  delete row.data.outcome;
  snapshot.putResource(row);
  if (fault) {
    const decision = snapshot.getResource("owner-task:" + id);
    if (fault === "fingerprint")
      decision.data.request.configuration_fingerprint = "0".repeat(64);
    if (fault === "instance") decision.data.instance_id = randomUUID();
    if (fault === "legacy") delete decision.data.dsh_exit;
    if (fault === "forced") {
      if (view.target === "codex") {
        const runtime = snapshot.getResource(id);
        runtime.data.exit.forced = true;
        snapshot.putResource(runtime);
      } else decision.data.dsh_exit.forced = true;
    }
    if (fault === "epoch") {
      const grant = snapshot.getGrant(row.data.readGrant);
      snapshot.updateGrant({ ...grant, run_epoch: "2" });
    }
    snapshot.putResource(decision);
  }
  snapshot.close();
  const reopened = new Store(file);
  const workspace = new WorkspaceService(reopened);
  const engine = new DesktopExecution(workspace, {
    root: join(temp.directory, "recovered"),
    clientsFile: w.clientsFile,
  });
  try {
    recoverAttempts(workspace);
    const { token } = workspace.auth.pair(workspace.auth.newPairing().code);
    const changes = () =>
      reopened.db.prepare("SELECT total_changes() n").get().n;
    const before = changes();
    recoverAttempts(workspace);
    const status = await engine.progress(token, view.task_id);
    const decision = new OwnerTaskAuthorizations(workspace).read(
      token,
      view.project_id,
      id,
    );
    assert.equal(changes(), before);
    assert.equal(reopened.getGrant(row.data.grant).state, "revoked");
    assert.equal(reopened.getGrant(row.data.readGrant).state, "revoked");
    assert.equal(
      reopened.getRun(row.data.run).state,
      fault ? "unknown" : "closed",
      fault,
    );
    assert.equal(status.state, fault ? "blocked" : "idle", fault);
    assert.equal(decision.outcome, fault ? "unknown" : "interrupted", fault);
    if (!fault) assert.equal(decision.execution.exit_observed, true);
    assert.ok(!existsSync(join(temp.directory, "recovered")));
  } finally {
    await engine.dispose();
    reopened.close();
  }
}
try {
  await listenLoopback(server);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const pair = await fetch(origin + "/v1/console/pair", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ code: w.auth.newPairing().code }),
  });
  const cookie = pair.headers.get("set-cookie").split(";")[0];
  const csrf = (await pair.json()).data.csrf;
  const call = async (path, body) => {
    const r = await fetch(origin + "/v1/console/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        cookie,
        ...(body
          ? { origin, "content-type": "application/json", "x-csrf-token": csrf }
          : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: await r.json() };
  };
  const cmd = async (kind, extra) =>
    (await call("commands", { kind, action_id: randomUUID(), ...extra })).body
      .data;
  const project = await cmd("create_project", {
    name: "执行演练",
    description: "",
  });
  const member = await cmd("add_member", {
    project_id: project.id,
    client: "codex",
    name: "Codex",
    role: "开发",
  });
  const unassigned = await cmd("create_draft", {
    project_id: project.id,
    title: "未分配",
    description: "",
    acceptance: "",
    assignee_id: null,
  });
  const task = await cmd("create_draft", {
    project_id: project.id,
    title: "读取一次任务",
    description: "合成",
    acceptance: "",
    assignee_id: member.id,
  });
  assert.equal((await call("execution")).body.data.state, "idle");
  const prepare = (task_id) =>
    call("execution/prepare", { project_id: project.id, task_id });
  assert.equal(
    (await prepare(unassigned.id)).body.code,
    "TASK_NEEDS_ACTIVE_ASSIGNEE",
  );
  assert.equal((await prepare(task.id)).body.code, "CLIENT_NOT_PINNED");
  pin("0".repeat(64));
  assert.equal((await prepare(task.id)).body.code, "CLIENT_PIN_MISMATCH");
  pin(good);
  // Exercise the shipped launcher factory on synthetic files, only through prepare/release.
  const preflightTask = await cmd("create_draft", {
    project_id: project.id,
    title: "准备核对",
    description: "",
    acceptance: "",
    assignee_id: member.id,
  });
  const previousProfile = process.env.USERPROFILE;
  const fixtureHome = join(temp.directory, "operator");
  mkdirSync(join(fixtureHome, ".codex"), { recursive: true });
  const configured = JSON.parse(readFileSync(w.clientsFile, "utf8"));
  configured.clients[0].provider_id = "fixture";
  writeFileSync(w.clientsFile, JSON.stringify(configured));
  const official = new DesktopExecution(w, {
    root: join(temp.directory, "preflight"),
    clientsFile: w.clientsFile,
  });
  try {
    process.env.USERPROFILE = fixtureHome;
    w.execution = official;
    const source = join(fixtureHome, ".codex", "config.toml");
    const route = configured.clients[0].route;
    const model = configured.clients[0].model;
    for (const [active, selectedModel, url] of [
      ["fixture", "different-model", route],
      ["other", model, route],
      ["fixture", model, "http://127.0.0.1:1/v1"],
      ["fixture", model, route],
    ]) {
      const config = [
        "model_provider = " + JSON.stringify(active),
        "model = " + JSON.stringify(selectedModel),
        "[model_providers.fixture]",
        "base_url = " + JSON.stringify(url),
        'wire_api = "responses"',
        "requires_openai_auth = false",
      ].join("\n");
      writeFileSync(source, config);
      const result = await prepare(preflightTask.id);
      if (active !== "fixture" || selectedModel !== model || url !== route) {
        assert.equal(
          result.body.code,
          "CLIENT_PROFILE_MISMATCH",
          "prepare accepted a mismatched provider, model or route",
        );
        assert.equal((await call("execution")).body.data.state, "idle");
        assert.equal(store.getResource(preflightTask.id), undefined);
        continue;
      }
      assert.equal(result.status, 200, JSON.stringify(result.body.code));
      assert.equal(result.body.data.client_version, "fixture-1");
      assert.equal(result.body.data.route, route);
      assert.equal(result.body.data.model, model);
      const released = (
        await call("execution/release", {
          runtime_id: result.body.data.runtime_id,
        })
      ).body.data.report;
      assert.equal(released.launch_attempts, 0);
      assert.equal(released.receipt.decision, "none");
      assert.equal(readFileSync(source, "utf8"), config);
    }
    report.shipped_prepare_profile_checked = true;
  } finally {
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    w.execution = execution;
    try {
      await official.dispose();
    } finally {
      pin(good);
    }
  }
  const prepared = await prepare(task.id);
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const view = prepared.body.data;
  assert.equal(view.state, "prepared");
  assert.match(view.configuration_fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(view.route, "http://127.0.0.1:15721/v1");
  assert.equal(launcherFacts.launches, 0);
  report.launches_after_prepare = launcherFacts.launches;
  assert.equal(
    (await prepare(task.id)).body.code,
    "EXECUTION_ALREADY_PREPARED",
  );
  const runtime = view.runtime_id;
  assert.equal(
    (await call(`execution?task_id=${task.id}`)).body.data.runtime_id,
    runtime,
  );
  assert.equal(
    (await call(`execution?task_id=${task.id}&task_id=${task.id}`)).status,
    400,
  );
  assert.equal(
    (await call(`execution?task_id=${task.id}&since=bad`)).status,
    400,
  );
  const run = () =>
    call("execution/run", { runtime_id: runtime, soft_tokens: 1000 });
  assert.equal((await run()).body.code, "CONNECTION_REQUIRED");
  assert.equal(launcherFacts.launches, 0);
  const invited = await call("execution/invite", { runtime_id: runtime });
  assert.equal(invited.status, 200, JSON.stringify(invited.body));
  assert.ok(invited.body.data.connection_id);
  assert.ok(!JSON.stringify(invited.body).includes('token":'));
  const connections = (await call(`projects/${project.id}/connections`)).body
    .data;
  assert.equal(connections[0].state, "registered");
  const before = store.db.prepare("SELECT total_changes() n").get().n;
  for (let i = 0; i < 50; i++)
    assert.equal((await call("execution")).status, 200);
  report.read_mutations =
    store.db.prepare("SELECT total_changes() n").get().n - before;
  assert.equal(report.read_mutations, 0);
  const ran = await run();
  assert.equal(ran.status, 200, JSON.stringify(ran.body));
  const deadline = Date.now() + 20000;
  let current = ran.body.data;
  while (
    current.receipt.execution?.state !== "closed" ||
    current.phase !== "finished"
  ) {
    assert.ok(
      Date.now() < deadline,
      "receipt deadline: " + JSON.stringify(current.receipt),
    );
    await new Promise((r) => setTimeout(r, 50));
    current = (await call("execution")).body.data;
  }
  report.receipt = {
    state: current.receipt.state,
    turn_state: current.receipt.execution.turn_state,
    exit_observed: current.receipt.execution.exit_observed,
    tokens: current.receipt.execution.tokens,
  };
  assert.deepEqual(report.receipt, {
    state: "consumed",
    turn_state: "completed",
    exit_observed: true,
    tokens: 64,
  });
  report.task_reads = current.reads.reads;
  assert.equal(report.task_reads, 1);
  report.launches = launcherFacts.launches;
  assert.equal(launcherFacts.launches, 1);
  await checkRestart(current);
  for (const fault of ["fingerprint", "instance", "forced", "epoch"])
    await checkRestart(current, fault);
  assert.equal((await run()).body.code, "EXECUTION_ALREADY_STARTED");
  const listed = (await call(`projects/${project.id}/task-authorizations`)).body
    .data;
  assert.equal(listed[0].task_id, task.id);
  assert.equal(listed[0].execution.turn_state, "completed");
  assert.deepEqual(
    (await call(`projects/${project.id}/task-authorizations?latest=1`)).body
      .data,
    [listed[0]],
  );
  const released = (await call("execution/release", { runtime_id: runtime }))
    .body.data;
  assert.equal(released.state, "idle");
  const saved = JSON.parse(
    readFileSync(
      join(temp.directory, "execution", runtime, "release-report.json"),
      "utf8",
    ),
  );
  assert.equal(saved.release_completed, true);
  assert.equal(saved.launch_attempts_after_prepare, 0);
  assert.equal(saved.launch_attempts, 1);
  assert.equal(saved.task_reads, 1);
  assert.equal(saved.turns, 1);
  assert.equal(saved.rejected_repeat_runs, 1);
  assert.ok(saved.progress_queries >= 50);
  assert.equal(saved.progress_writes, 0);
  assert.equal(saved.receipt.turn_state, "completed");
  assert.equal(saved.exit_observed, true);
  assert.equal(saved.exit_code, 0);
  assert.equal(saved.forced_exit, false);
  assert.equal(saved.reply_matches, true);
  assert.equal(saved.residual_config_files, 0);
  assert.equal(saved.original_processes_unchanged, "UNKNOWN");
  assert.equal(saved.source_config_unchanged, "UNKNOWN");
  assert.deepEqual(released.report, saved);
  const center = await call(`projects/${project.id}/executions?history=1`);
  assert.equal(center.status, 200);
  const historyItem = center.body.data.items.find(
    (x) => x.runtime_id === runtime,
  );
  assert.equal(historyItem.phase, "finished");
  assert.equal(historyItem.report.task_reads, 1);
  assert.equal(historyItem.report.tokens, 64);
  assert.equal(historyItem.report.exit_observed, true);
  assert.equal(historyItem.report.reply_matches, true);
  assert.ok(historyItem.duration_ms >= 0);
  assert.equal(
    (await call(`projects/${project.id}/executions`)).body.data.items.length,
    0,
  );
  const serialized = JSON.stringify(saved);
  for (const forbidden of [
    launcherFacts.relay_secret,
    view.configuration_fingerprint,
    view.route,
    view.model,
    task.id,
    install,
    "draft",
    cookie,
    csrf,
  ])
    assert.ok(!serialized.includes(forbidden));
  assert.equal((await call("execution")).body.data.state, "idle");
  assert.equal(launcherFacts.launches, 1);
  assert.equal(existsSync(launcherFacts.home_config), false);
  report.home_config_removed = true;
  const bridgeRoot = join(temp.directory, "execution", runtime, "bridge");
  assert.ok(
    readdirSync(bridgeRoot).every(
      (n) => !existsSync(join(bridgeRoot, n, "bridge.json")),
    ),
  );
  const dsh = await cmd("add_member", {
    project_id: project.id,
    client: "deepseek_harness",
    name: "DSH",
    role: "开发",
  });
  const dshTask = await cmd("create_draft", {
    project_id: project.id,
    title: "DSH 只读",
    description: "",
    acceptance: "",
    assignee_id: dsh.id,
  });
  mkdirSync(join(install, "resources"));
  for (const file of ["DeepSeek Harness.exe", "resources/app.asar"])
    writeFileSync(join(install, file), "synthetic pinned binary");
  writeFileSync(
    w.clientsFile,
    JSON.stringify({
      version: 1,
      clients: [
        {
          target: "deepseek_harness",
          client_version: "fixture-1",
          installation_root: install,
          files: ["DeepSeek Harness.exe", "resources/app.asar"].map((path) => ({
            path,
            sha256: good,
          })),
          route: view.route,
          model: "offline-fixture",
        },
      ],
    }),
  );
  const preparedDsh = await prepare(dshTask.id);
  assert.equal(preparedDsh.status, 200, JSON.stringify(preparedDsh.body));
  const dshId = { runtime_id: preparedDsh.body.data.runtime_id };
  assert.equal(preparedDsh.body.data.target, "deepseek_harness");
  const runDsh = () => call("execution/run", { ...dshId, soft_tokens: 30000 });
  assert.equal((await runDsh()).body.code, "CONNECTION_REQUIRED");
  assert.equal((await call("execution/invite", dshId)).status, 200);
  await call("execution");
  const dshRan = await runDsh();
  assert.equal(dshRan.status, 200, JSON.stringify(dshRan.body));
  assert.equal((await runDsh()).body.code, "EXECUTION_ALREADY_STARTED");
  let dshView = dshRan.body.data;
  const dshDeadline = Date.now() + 20000;
  while (["queued", "running"].includes(dshView.phase)) {
    assert.ok(Date.now() < dshDeadline, "DSH receipt deadline");
    dshView = (
      await call(
        `execution?task_id=${dshTask.id}&since=${dshId.runtime_id}:${dshView.phase}`,
      )
    ).body.data;
  }
  assert.equal(dshView.phase, "finished");
  await checkRestart(dshView);
  for (const fault of ["fingerprint", "instance", "forced", "legacy", "epoch"])
    await checkRestart(dshView, fault);
  report.restart_checks = ["codex", "deepseek_harness"];
  const dshPath = join(
    temp.directory,
    "execution",
    dshId.runtime_id,
    "release-report.json",
  );
  writeFileSync(dshPath, "fixture");
  assert.equal(
    (await call("execution/release", dshId)).body.code,
    "EXECUTION_REPORT_WRITE_FAILED",
  );
  assert.equal(readFileSync(dshPath, "utf8"), "fixture");
  const pending = (await call(`projects/${project.id}/executions?history=1`))
    .body.data.items[0];
  assert.equal(pending.runtime_id, dshId.runtime_id);
  assert.equal(pending.report.can_retry, true);
  const search = `projects/${project.id}/executions?history=1&q=${encodeURIComponent("dsh 只读")}`;
  const pendingPath = search + "&filter=pending";
  const changes = () => store.db.prepare("SELECT total_changes() n").get().n;
  const beforeSearch = changes();
  const matching = await call(pendingPath);
  assert.equal(matching.status, 200);
  assert.deepEqual(matching.body.data.items, [pending]);
  assert.equal(changes(), beforeSearch);
  assert.equal(
    (await call(`execution?task_id=${dshTask.id}`)).body.data.phase,
    "report_pending",
  );
  renameSync(dshPath, dshPath + ".fixture");
  const retry = await call("execution/retry-report", {
    project_id: project.id,
    ...dshId,
  });
  assert.equal(retry.status, 200);
  const dshDone = retry.body.data.report;
  assert.deepEqual(JSON.parse(readFileSync(dshPath, "utf8")), dshDone);
  const afterRetry = changes();
  assert.deepEqual((await call(pendingPath)).body.data.items, []);
  const completed = (await call(search + "&filter=finished")).body.data.items;
  assert.equal(completed.length, 1);
  assert.equal(completed[0].runtime_id, dshId.runtime_id);
  assert.equal(completed[0].report.file_saved, true);
  assert.equal(changes(), afterRetry);
  report.history_search = { pending_before: 1, pending_after: 0, writes: 0 };
  assert.equal(
    (await call(`execution?task_id=${dshTask.id}`)).body.data.state,
    "idle",
  );
  report.dsh_report_recovered = true;
  const releasedDsh = attempt(store, dshId.runtime_id).data;
  for (const grant of [releasedDsh.grant, releasedDsh.readGrant])
    assert.equal(store.getGrant(grant)?.state, "revoked");
  assert.equal(dshDone.launch_attempts_after_prepare, 0);
  assert.equal(dshDone.launch_attempts, 1);
  assert.equal(dshDone.task_reads, 1);
  assert.equal(dshDone.progress_writes, 0);
  assert.equal(dshDone.turns, 1);
  assert.equal(dshDone.rejected_repeat_runs, 1);
  assert.equal(dshDone.receipt.decision, "consumed");
  assert.equal(dshDone.receipt.turn_state, "completed");
  assert.equal(dshDone.receipt.tokens, "UNKNOWN");
  assert.equal(dshDone.reply_matches, true);
  assert.equal(dshDone.exit_observed, true);
  assert.equal(dshDone.residual_config_files, 0);
  report.dsh = dshDone;
  const unused = await cmd("create_draft", {
    project_id: project.id,
    title: "未执行",
    description: "",
    acceptance: "",
    assignee_id: dsh.id,
  });
  const unusedPrep = (await prepare(unused.id)).body.data;
  const unusedReport = (
    await call("execution/release", { runtime_id: unusedPrep.runtime_id })
  ).body.data.report;
  assert.equal(unusedReport.receipt.decision, "none");
  assert.equal(unusedReport.launch_attempts, 0);
  for (const key of ["exit_observed", "reply_matches", "progress_writes"])
    assert.equal(unusedReport[key], "UNKNOWN");
  const memberInvite = await cmd("add_member", {
    project_id: project.id,
    name: "登记演练",
    role: "审阅",
    client: "deepseek_harness",
  });
  const listMember = async () =>
    (await call("projects/" + project.id + "/connections")).body.data.find(
      (c) => c.member_id === memberInvite.id && !c.replaced_by_connection_id,
    );
  const invitedMember = await call("connections/invite", {
    project_id: project.id,
    member_id: memberInvite.id,
    use_pinned_installation: true,
    expected_member_revision: memberInvite.revision,
    action_id: randomUUID(),
  });
  assert.equal(
    invitedMember.status,
    200,
    JSON.stringify(invitedMember.body.code),
  );
  const invitation = invitedMember.body.data;
  assert.ok(invitation.invitation_token);
  assert.equal((await listMember()).state, "pending");
  const replacement = (
    await call("connections/reinvite", {
      project_id: project.id,
      connection_id: invitation.connection_id,
      use_pinned_installation: true,
      expected_member_revision: memberInvite.revision,
      expected_revision: invitation.revision,
      action_id: randomUUID(),
    })
  ).body.data;
  assert.equal((await listMember()).connection_id, replacement.connection_id);
  assert.equal(
    (
      await call("connections/revoke", {
        project_id: project.id,
        connection_id: replacement.connection_id,
        expected_revision: replacement.revision,
        action_id: randomUUID(),
      })
    ).status,
    200,
  );
  assert.equal((await listMember()).state, "revoked");
  for (const obsolete of [invitation, replacement]) {
    const redeem = await fetch(origin + "/v1/connections/redeem", {
      method: "POST",
      headers: {
        authorization: "Bearer " + obsolete.invitation_token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        connection_id: obsolete.connection_id,
        action_id: randomUUID(),
        configuration_fingerprint: obsolete.configuration_fingerprint,
      }),
    });
    assert.equal(redeem.status, 401);
  }
  report.member_invite_reinvite_revoke = true;
  // Simulate the persisted unknown-exit boundary on a fresh, unapproved task.
  const blockedId = (await prepare(unused.id)).body.data.runtime_id;
  const blockedRef = { runtime_id: blockedId };
  const blockedPath = join(
    temp.directory,
    "execution",
    blockedId,
    "release-report.json",
  );
  writeFileSync(blockedPath, "occupied");
  retireAttempt(w, blockedId, "unknown");
  assert.equal(
    (await call("execution/release", blockedRef)).body.code,
    "EXECUTION_REPORT_WRITE_FAILED",
  );
  const currentPath = `projects/${project.id}/executions`;
  const blockedItem = (await call(currentPath)).body.data.items[0];
  assert.equal(blockedItem.phase, "unknown");
  assert.equal(blockedItem.report.can_retry, true);
  renameSync(blockedPath, blockedPath + ".fixture");
  const recovered = await call("execution/retry-report", {
    project_id: project.id,
    ...blockedRef,
  });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.data.state, "blocked");
  const file = JSON.parse(readFileSync(blockedPath, "utf8"));
  assert.equal(file.release_completed, false);
  assert.equal(file.exit_observed, "UNKNOWN");
  assert.equal(file.launch_attempts, 0);
  const blocker = attempt(store, blockedId).data;
  assert.equal(store.getRun(blocker.run).state, "unknown");
  assert.equal(store.getGrant(blocker.grant).state, "revoked");
  assert.equal(store.getGrant(blocker.readGrant), undefined);
  const beforeBlockedReads = changes();
  assert.equal(
    (await call(`execution?task_id=${unused.id}`)).body.data.state,
    "blocked",
  );
  assert.equal(
    (await call(currentPath)).body.data.items[0].report.can_retry,
    false,
  );
  assert.ok(
    !(await call(currentPath + "?history=1")).body.data.items.some(
      (x) => x.runtime_id === blockedId,
    ),
  );
  assert.equal(changes(), beforeBlockedReads);
  report.blocked_report_saved = true;
  report.native_clients_started = 0;
  report.model_calls = 0;
  console.log(JSON.stringify(report, null, 2));
} finally {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await execution.dispose();
  store.close();
  temp.dispose();
}
