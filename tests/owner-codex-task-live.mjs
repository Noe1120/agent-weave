// W38 single attempt through the owner product path. Fixture mode by default;
// vendor mode only with every pin given explicitly and a fresh output directory.
// One instance, one turn, no retries. The report never contains model text,
// configuration contents or tokens.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { adapterFixture } from "./adapter-helpers.ts";
import { fixtureRelayLauncher } from "./owner-codex-task-support.mjs";
import { cleanCredentials, jointVerdict } from "./codex-joint-support.mjs";
import { tomlSectionValue } from "../dist/packages/service/src/codex-app-server.js";
import { officialCodexRelayLauncher } from "../dist/packages/service/src/codex-relay-launcher.js";
import { createServer } from "../dist/packages/service/src/http.js";
import { listenLoopback } from "../dist/packages/service/src/loopback-listener.js";
import { openOwnerCodexTask } from "../dist/packages/service/src/owner-codex-task.js";
import { WorkspaceService } from "../dist/packages/service/src/workspace-service.js";
import { CoreService } from "../dist/packages/service/src/service.js";
import { authorizeGrant } from "../dist/packages/service/src/auth.js";

const { values } = parseArgs({
  options: {
    fixture: { type: "boolean" },
    "allow-once-vendor": { type: "boolean" },
    output: { type: "string" },
    "installation-root": { type: "string" },
    "executable-sha256": { type: "string" },
    "client-version": { type: "string" },
    "provider-config": { type: "string" },
    "provider-id": { type: "string" },
    model: { type: "string" },
    route: { type: "string" },
    "soft-tokens": { type: "string" },
    "fixture-host": { type: "string" },
  },
  strict: true,
});
const synthetic = values.fixture === true;
assert.ok(
  synthetic !== (values["allow-once-vendor"] === true),
  "Choose --fixture OR --allow-once-vendor",
);
assert.ok(values.output && isAbsolute(values.output), "absolute output");
const root = resolve(values.output);
assert.ok(!existsSync(root), "Output exists: refusing reuse");
const softTokens = Number(values["soft-tokens"] ?? 30000);
assert.ok(
  Number.isSafeInteger(softTokens) && softTokens >= 1 && softTokens <= 30000,
);
assert.ok(
  values["fixture-host"] === undefined ||
    (synthetic && ["success", "turn-fail"].includes(values["fixture-host"])),
);
const vendor = !synthetic && {
  installation_root: resolve(values["installation-root"]),
  executable_sha256: values["executable-sha256"],
  client_version: values["client-version"],
  provider_config: resolve(values["provider-config"]),
  provider_id: values["provider-id"],
  model: values.model,
  route: values.route,
};
if (vendor) {
  assert.ok(
    Object.values(vendor).every((v) => typeof v === "string" && v),
    "vendor mode requires every pin",
  );
  assert.match(vendor.executable_sha256, /^[a-f0-9]{64}$/);
  assert.equal(
    vendor.provider_config,
    resolve(process.env.USERPROFILE, ".codex/config.toml"),
  );
}
mkdirSync(root);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const report = {
  stage: "W38",
  mode: synthetic ? "SYNTHETIC_ONLY" : "REAL_VENDOR",
  path: "owner_http_approval",
  started_at: new Date().toISOString(),
  checks: [],
  facts: {},
  cost: "UNKNOWN",
  soft_token_threshold: softTokens,
  limit_is_hard: false,
};
const check = (name, passed) =>
  report.checks.push({ name, passed: passed === true });
const inventory = () =>
  synthetic
    ? []
    : JSON.parse(
        execFileSync(
          "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "@(Get-CimInstance Win32_Process -Filter \"Name = 'ChatGPT.exe' OR Name = 'codex.exe'\" | Select-Object ProcessId,ParentProcessId,CreationDate,ExecutablePath | Sort-Object ProcessId) | ConvertTo-Json -Compress",
          ],
          { encoding: "utf8", windowsHide: true },
        ).trim() || "[]",
      );
const f = adapterFixture();
const clientData = join(root, "client-data"),
  bridgeData = join(root, "bridge-reports");
mkdirSync(clientData);
mkdirSync(bridgeData);
let assembly,
  server,
  fixtureFacts,
  before,
  sourceHash,
  secret = "",
  connectionToken = "",
  startAttempted = false;
const route = vendor ? vendor.route : "http://127.0.0.1:15721/v1",
  model = vendor ? vendor.model : "offline-fixture";
try {
  before = inventory();
  if (vendor) {
    const bytes = readFileSync(vendor.provider_config);
    sourceHash = hash(bytes);
    const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
    assert.equal(
      tomlSectionValue(text, null, "model_provider"),
      vendor.provider_id,
    );
    assert.equal(tomlSectionValue(text, null, "model"), vendor.model);
    assert.equal(
      tomlSectionValue(
        text,
        "model_providers." + vendor.provider_id,
        "base_url",
      ),
      vendor.route,
    );
    secret =
      tomlSectionValue(
        text,
        "model_providers." + vendor.provider_id,
        "experimental_bearer_token",
      ) ?? "";
    assert.ok(secret);
    report.facts.source_config_sha256 = sourceHash;
    report.facts.executable_sha256 = vendor.executable_sha256;
    report.facts.client_version = vendor.client_version;
  }
  f.p.actions.push("runtime_control");
  f.g.actions.push("runtime_control");
  f.g.expires_at = new Date(Date.now() + 900000).toISOString();
  f.s.putPolicy(f.p);
  f.s.updateGrant(f.g);
  const workspace = new WorkspaceService(f.s, Date.now),
    core = new CoreService(f.s, Date.now);
  f.s.db
    .prepare("INSERT INTO workspace_projects VALUES(?,?,?,?,?,?)")
    .run(
      f.ids.project,
      "W38 synthetic",
      "",
      randomUUID(),
      "1",
      new Date().toISOString(),
    );
  f.s.db
    .prepare("INSERT INTO workspace_members VALUES(?,?,?,?,?,?,?,?)")
    .run(
      f.ids.member,
      f.ids.project,
      "codex",
      "Codex",
      "read",
      "active",
      "1",
      new Date().toISOString(),
    );
  const readGrant = {
    id: randomUUID(),
    resource_ids: [f.ids.task, f.ids.acceptance],
  };
  for (const rid of readGrant.resource_ids) {
    const r = f.s.getResource(rid);
    r.acl.push(readGrant.id);
    f.s.putResource(r);
  }
  assembly = await openOwnerCodexTask({
    core,
    workspace,
    project_id: f.ids.project,
    task_id: f.ids.task,
    readGrant,
    connectionToken: () => connectionToken,
    bridgeDataRoot: bridgeData,
    egress: {
      provider_fingerprint: "a".repeat(64),
      expires_at: new Date(Date.now() + 300000).toISOString(),
    },
    launcher: (bridge) => {
      if (synthetic) {
        const built = fixtureRelayLauncher(bridge, {
          clientData,
          route,
          model,
          hostMode: values["fixture-host"] ?? "success",
        });
        fixtureFacts = built.facts;
        return built.launcher;
      }
      return officialCodexRelayLauncher(
        {
          installation_root: vendor.installation_root,
          data_root: clientData,
          client_version: vendor.client_version,
          executable_sha256: vendor.executable_sha256,
          provider_reuse: {
            source_config: vendor.provider_config,
            provider_id: vendor.provider_id,
            model: vendor.model,
          },
          code_mode: {
            direct_only_tool_namespaces: ["mcp__agent_weave_probe"],
          },
        },
        bridge,
      );
    },
    controller: { monitorMs: 250, turnMs: 150000 },
  });
  const profile = assembly.launcher.taskProfile;
  assert.equal(profile.route, route);
  assert.equal(profile.model, model);
  report.facts.configuration_fingerprint = assembly.launcher.fingerprint;
  server = createServer(core, workspace, assembly.gateway);
  await listenLoopback(server);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (
    path,
    body,
    headers = { authorization: "Bearer " + f.token },
  ) => {
    const response = await fetch(origin + path, {
      method: body ? "POST" : "GET",
      headers: { ...headers, origin, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000),
    });
    return {
      status: response.status,
      headers: response.headers,
      data: await response.json(),
    };
  };
  const pair = await call(
    "/v1/console/pair",
    { code: workspace.auth.newPairing().code },
    {},
  );
  assert.equal(pair.status, 200);
  const owner = {
    cookie: pair.headers.get("set-cookie").split(";")[0],
    "x-csrf-token": pair.data.data.csrf,
  };
  const fp = assembly.launcher.fingerprint;
  const invite = await call(
    "/v1/console/connections/invite",
    {
      project_id: f.ids.project,
      member_id: f.ids.member,
      action_id: randomUUID(),
      expected_member_revision: "1",
      configuration_fingerprint: fp,
    },
    owner,
  );
  assert.equal(invite.status, 200);
  const { connection_id, invitation_token } = invite.data.data;
  const redeem = await call(
    "/v1/connections/redeem",
    { connection_id, action_id: randomUUID(), configuration_fingerprint: fp },
    { authorization: "Bearer " + invitation_token },
  );
  assert.equal(redeem.status, 200);
  connectionToken = redeem.data.data.connection_token;
  const start = {
    project_id: f.ids.project,
    runtime_id: f.binding,
    scope_id: f.ids.scope,
    action_id: randomUUID(),
    expected_revision: "0",
    configuration_fingerprint: fp,
  };
  const unapproved = await call("/v1/runtimes/codex/start", start);
  check(
    "unapproved_refused",
    unapproved.status === 404 &&
      readdirSync(clientData).length === 0 &&
      readdirSync(bridgeData).length === 0,
  );
  const approve = {
    project_id: f.ids.project,
    runtime_id: f.binding,
    task_id: f.ids.task,
    connection_id,
    target: "codex",
    configuration_fingerprint: fp,
    route,
    model,
    soft_tokens: softTokens,
    expires_at: new Date(Date.now() + 240000).toISOString(),
  };
  const approved = await call(
    "/v1/console/task-authorizations/approve",
    approve,
    owner,
  );
  assert.equal(approved.status, 200);
  assert.equal(approved.data.data.state, "approved");
  const receipt = async () =>
    (
      await call(
        `/v1/console/projects/${f.ids.project}/task-authorizations/${f.binding}`,
        undefined,
        owner,
      )
    ).data.data;
  // The one start of this attempt. Claim the attempt before it, never after.
  if (vendor)
    writeFileSync(
      join(root, "../authorization-used.json"),
      JSON.stringify({
        stage: "W38",
        at: new Date().toISOString(),
        max_instances: 1,
        max_turns: 1,
        soft_tokens: softTokens,
        cost: "UNKNOWN",
      }),
      { flag: "wx" },
    );
  startAttempted = true;
  const started = await call("/v1/runtimes/codex/start", start);
  report.facts.start_status = started.status;
  report.facts.start_code = started.data.code ?? null;
  const progress = () =>
    call(`/v1/projects/${f.ids.project}/runtimes/${f.binding}`);
  const ready = (await progress()).data.data;
  report.facts.ready_state = ready.state;
  check("native", started.status === 200 && ready.state === "ready");
  assert.equal(ready.state, "ready", "NATIVE_NOT_READY");
  const changes = () =>
    Number(f.s.db.prepare("SELECT total_changes() n").get().n);
  const baseline = changes();
  for (let i = 0; i < 100; i++) {
    assert.equal((await progress()).status, 200);
    assert.equal((await receipt()).state, "consumed");
  }
  report.facts.progress_queries = 200;
  report.facts.progress_mutations = changes() - baseline;
  report.facts.turns_before_dispatch = assembly.controller.read(
    f.token,
    f.ids.project,
    f.binding,
  ).statistics.generation;
  check(
    "read_only_progress",
    report.facts.progress_mutations === 0 &&
      report.facts.turns_before_dispatch === 0 &&
      assembly.reads().activated === false,
  );
  const taskBefore = f.s.getResource(f.ids.task),
    runBefore = f.s.getRun(f.ids.run);
  writeFileSync(
    join(root, "turn-attempt.json"),
    JSON.stringify({ at: new Date().toISOString(), turns: 1 }),
    { flag: "wx" },
  );
  const sent = await call("/v1/runtimes/codex/approved-turn", {
    project_id: f.ids.project,
    runtime_id: f.binding,
    task_id: f.ids.task,
    expected_revision: (await progress()).data.data.revision,
    action_id: randomUUID(),
    instruction_profile: "synthetic_task_get/1",
  });
  report.facts.turn_status = sent.status;
  report.facts.turn_code = sent.data.code ?? null;
  // The controller closes the owned instance after the single turn; the
  // receipt is only read here, never used to prompt, resume or cancel.
  const deadline = Date.now() + 170000;
  let final = await receipt();
  while (final.execution?.state === "unknown" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    final = await receipt();
  }
  const live = assembly.controller.read(f.token, f.ids.project, f.binding);
  report.facts.receipt = {
    state: final.state,
    execution_state: final.execution?.state ?? null,
    turn_state: final.execution?.turn_state ?? null,
    tokens: final.execution?.tokens ?? null,
    exit_observed: final.execution?.exit_observed ?? false,
    fault: final.execution?.fault ?? null,
  };
  report.facts.native_reply_matches =
    !!live.last_agent_message?.includes(f.ids.task) &&
    /\bdraft\b/.test(live.last_agent_message);
  report.facts.task_reads = assembly.reads().reads;
  report.facts.gate_denied = assembly.reads().denied;
  report.facts.exit = live.exit && {
    code: live.exit.code,
    exit_observed: live.exit.exit_observed,
    forced: live.exit.forced,
    fault: live.exit.fault,
  };
  check(
    "turn",
    sent.status === 200 &&
      final.execution?.turn_state === "completed" &&
      (synthetic || (final.execution?.tokens ?? 0) > 0),
  );
  check(
    "task",
    report.facts.task_reads === 1 && report.facts.native_reply_matches === true,
  );
  check(
    "read_only",
    JSON.stringify(f.s.getResource(f.ids.task)) ===
      JSON.stringify(taskBefore) &&
      JSON.stringify(f.s.getRun(f.ids.run)) === JSON.stringify(runBefore),
  );
  check(
    "exit",
    final.execution?.state === "closed" &&
      final.execution.exit_observed === true &&
      live.exit?.code === 0 &&
      live.exit.forced === false &&
      final.execution.fault === null,
  );
  const again = await call("/v1/runtimes/codex/approved-turn", {
    project_id: f.ids.project,
    runtime_id: f.binding,
    task_id: f.ids.task,
    expected_revision: (await progress()).data.data.revision,
    action_id: randomUUID(),
    instruction_profile: "synthetic_task_get/1",
  });
  const restart = await call("/v1/runtimes/codex/start", {
    ...start,
    action_id: randomUUID(),
  });
  let readGrantRejected = false;
  try {
    authorizeGrant(
      f.s,
      f.s.getGrant(readGrant.id),
      f.ids.project,
      "read_resource",
      Date.now(),
    );
  } catch (error) {
    readGrantRejected = /GRANT_REVOKED/.test(String(error?.code ?? error));
  }
  report.facts.second_turn_status = again.status;
  report.facts.restart_status = restart.status;
  check(
    "revoke",
    again.status === 404 && restart.status === 409 && readGrantRejected,
  );
  const reports = readdirSync(bridgeData).map((name) =>
    JSON.parse(readFileSync(join(bridgeData, name, "report.json"), "utf8")),
  );
  report.facts.bridge = reports.map((r) => ({
    initialized: r.initialized,
    tool_calls: r.tool_calls,
    tool_errors: r.tool_errors,
    fault: r.fault ?? null,
    stdin_eof: r.stdin_eof ?? null,
  }));
  check(
    "bridge",
    reports.length === 1 &&
      reports[0].initialized &&
      !reports[0].fault &&
      reports[0].tool_errors === 0 &&
      reports[0].tool_calls === 1 &&
      reports[0].stdin_eof === true,
  );
} catch (error) {
  report.error = {
    name: error?.name ?? "Error",
    code: /^[A-Z_]+$/.test(error?.code ?? "")
      ? error.code
      : "OWNER_PATH_ASSERTION_OR_IO",
    message_sha256: hash(String(error?.message ?? error)),
  };
  check("execution", false);
  if (synthetic) console.error(error);
} finally {
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  try {
    await assembly?.close();
  } catch {
    check("dispose", false);
  }
  try {
    const exit = f.s.getResource(f.binding)?.data.exit;
    report.facts.exit_confirmed_before_cleanup = exit?.exit_observed === true;
    assert.ok(
      !startAttempted || exit?.exit_observed === true || !exit,
      "OWNED_EXIT_NOT_CONFIRMED",
    );
    const files = [];
    for (const name of readdirSync(clientData)) {
      if (!/^codex-init-/.test(name))
        throw new Error("UNEXPECTED_DATA_ROOT_ENTRY");
      const config = join(clientData, name, "home", "config.toml");
      if (existsSync(config)) files.push(config);
    }
    report.facts.residual_config_files = files.length;
    report.facts.cleanup = cleanCredentials(
      root,
      [],
      [secret, connectionToken, fixtureFacts?.relay_secret],
    );
    check(
      "cleanup",
      files.length === 0 &&
        report.facts.cleanup.residual_files === 0 &&
        readdirSync(bridgeData).every(
          (name) => !existsSync(join(bridgeData, name, "bridge.json")),
        ),
    );
  } catch (error) {
    report.facts.cleanup_error_sha256 = hash(String(error));
    check("cleanup", false);
  }
  try {
    const after = inventory();
    report.facts.original_process_count = before?.length ?? null;
    report.facts.original_processes_unchanged =
      JSON.stringify(before) === JSON.stringify(after);
    report.facts.source_config_unchanged =
      synthetic || sourceHash === hash(readFileSync(vendor.provider_config));
    check(
      "preserved",
      report.facts.original_processes_unchanged &&
        report.facts.source_config_unchanged,
    );
  } catch {
    check("preserved", false);
  }
  report.facts.controller_start_attempted = startAttempted;
  report.facts.launches = synthetic ? (fixtureFacts?.launches ?? 0) : null;
  f.close();
  const verdict = jointVerdict(report.checks);
  report.status =
    synthetic && verdict === "PASSED_FIXED_CONFIG"
      ? "SYNTHETIC_REHEARSAL_PASS"
      : verdict;
  report.finished_at = new Date().toISOString();
  writeFileSync(
    join(root, "report.json"),
    JSON.stringify(report, null, 2) + "\n",
    {
      flag: "wx",
    },
  );
  console.log(JSON.stringify(report, null, 2));
  if (verdict !== "PASSED_FIXED_CONFIG") process.exitCode = 1;
}
