// Compiled owner path with a repository-owned relay host, never a vendor client.
// Owner approval -> controlled start -> one approved turn -> the bridge really
// reads the granted task through the platform -> owner exit receipt.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { adapterFixture } from "./adapter-helpers.ts";
import { tempWorkspace } from "./temp.ts";
import { createServer } from "../dist/packages/service/src/http.js";
import { listenLoopback } from "../dist/packages/service/src/loopback-listener.js";
import { CodexAppServer } from "../dist/packages/service/src/codex-app-server.js";
import { createCodexRelayLifecycle } from "../dist/packages/service/src/codex-relay-launcher.js";
import { createOwnedBridgeFactory } from "../dist/packages/service/src/owned-bridge.js";
import { openOwnerCodexTask } from "../dist/packages/service/src/owner-codex-task.js";
import { WorkspaceService } from "../dist/packages/service/src/workspace-service.js";
import { authorizeGrant } from "../dist/packages/service/src/auth.js";
import { CoreService } from "../dist/packages/service/src/service.js";

const f = adapterFixture(),
  temp = tempWorkspace(),
  route = "http://127.0.0.1:15721/v1",
  model = "offline-fixture";
f.p.actions.push("runtime_control");
f.g.actions.push("runtime_control");
f.s.putPolicy(f.p);
f.s.updateGrant(f.g);
const clientData = join(temp.directory, "client-data"),
  bridgeData = join(temp.directory, "bridge-data");
mkdirSync(clientData);
mkdirSync(bridgeData);
let launches = 0,
  homeConfig,
  relaySecret;
// Same composition as the trusted relay launcher; only the host is a fixture.
function fixtureLauncher(bridge) {
  const factory = createOwnedBridgeFactory(bridge);
  return Object.freeze({
    taskProfile: Object.freeze({
      route,
      model,
      project_id: bridge.config.project_id,
      task_id: bridge.config.task_ids[0],
    }),
    fingerprint: createHash("sha256")
      .update("owner-fixture-relay-host/1:" + factory.fingerprint)
      .digest("hex"),
    clientVersion: "fixture-relay-host",
    source: "official_codex",
    async launch(allowed) {
      assert.equal(allowed(), true);
      launches++;
      const prepared = await factory.prepareClient(allowed);
      try {
        const root = mkdtempSync(join(clientData, "codex-init-")),
          home = join(root, "home"),
          work = join(root, "work");
        mkdirSync(home);
        mkdirSync(work);
        relaySecret = JSON.parse(prepared.launch.env.TEAM_RELAY).token;
        homeConfig = join(home, "config.toml");
        writeFileSync(homeConfig, prepared.launch.env.TEAM_RELAY, {
          flag: "wx",
        });
        const lifecycle = await createCodexRelayLifecycle(
          prepared,
          clientData,
          allowed,
        ).prepare(work);
        const child = spawn(
          process.execPath,
          [
            resolve("tests/fixtures/codex-relay-host.mjs"),
            prepared.launch.args[0],
          ],
          {
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
            env: {
              SystemRoot: process.env.SystemRoot,
              CODEX_HOME: home,
              ...prepared.launch.env,
            },
          },
        );
        return lifecycle.attach(
          new CodexAppServer(child, { workDirectory: work, requestMs: 5000 }),
          child,
        );
      } catch (error) {
        await prepared.abort();
        throw error;
      }
    },
  });
}
// Compiled service objects share the compiled connection guard registry.
const workspace = new WorkspaceService(f.s, Date.now),
  core = new CoreService(f.s, Date.now);
f.s.db
  .prepare("INSERT INTO workspace_projects VALUES(?,?,?,?,?,?)")
  .run(
    f.ids.project,
    "fixture",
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
f.g.expires_at = new Date(Date.now() + 900000).toISOString();
f.s.updateGrant(f.g);
// Trusted provisioning of the read grant's ACL; the assembly never widens it.
const readGrant = {
  id: randomUUID(),
  resource_ids: [f.ids.task, f.ids.acceptance],
};
for (const rid of readGrant.resource_ids) {
  const r = f.s.getResource(rid);
  r.acl.push(readGrant.id);
  f.s.putResource(r);
}
let connectionToken = "";
const assembly = await openOwnerCodexTask({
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
  launcher: fixtureLauncher,
  controller: { monitorMs: 100, turnMs: 10000 },
});
const server = createServer(core, workspace, assembly.gateway);
const report = { qualification: "COMPILED_SYNTHETIC_OWNER_TASK_PATH" };
try {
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
  // Not approved: no launch, and the registration credential is not control.
  assert.equal((await call("/v1/runtimes/codex/start", start)).status, 404);
  assert.equal(
    (
      await call("/v1/runtimes/codex/start", start, {
        authorization: "Bearer " + connectionToken,
      })
    ).status,
    401,
  );
  assert.equal(launches, 0);
  const approval = {
    project_id: f.ids.project,
    runtime_id: f.binding,
    task_id: f.ids.task,
    connection_id,
    target: "codex",
    configuration_fingerprint: fp,
    route,
    model,
    soft_tokens: 1000,
    expires_at: new Date(Date.now() + 120000).toISOString(),
  };
  const approved = await call(
    "/v1/console/task-authorizations/approve",
    approval,
    owner,
  );
  assert.equal(approved.status, 200);
  assert.equal(approved.data.data.state, "approved");
  assert.equal(launches, 0);
  const receipt = async () =>
    (
      await call(
        `/v1/console/projects/${f.ids.project}/task-authorizations/${f.binding}`,
        undefined,
        owner,
      )
    ).data.data;
  const first = await call("/v1/runtimes/codex/start", start);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.deepEqual(await call("/v1/runtimes/codex/start", start), first);
  assert.equal(launches, 1);
  const progress = () =>
    call(`/v1/projects/${f.ids.project}/runtimes/${f.binding}`);
  assert.equal((await progress()).data.data.state, "ready");
  const changes = () =>
    Number(f.s.db.prepare("SELECT total_changes() n").get().n);
  const before = changes();
  for (let i = 0; i < 100; i++) {
    assert.equal((await progress()).status, 200);
    assert.equal((await receipt()).state, "consumed");
  }
  report.progress_queries = 200;
  report.read_mutations = changes() - before;
  assert.equal(report.read_mutations, 0);
  assert.equal(
    assembly.controller.read(f.token, f.ids.project, f.binding).turn,
    null,
  );
  assert.equal(assembly.reads().activated, false);
  const taskBefore = f.s.getResource(f.ids.task);
  const turn = {
    project_id: f.ids.project,
    runtime_id: f.binding,
    task_id: f.ids.task,
    expected_revision: (await progress()).data.data.revision,
    action_id: randomUUID(),
    instruction_profile: "synthetic_task_get/1",
  };
  const sent = await call("/v1/runtimes/codex/approved-turn", turn);
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const deadline = Date.now() + 20000;
  while ((await receipt()).execution?.state !== "closed") {
    assert.ok(Date.now() < deadline, "owner exit receipt deadline");
    await new Promise((r) => setTimeout(r, 25));
  }
  const final = await receipt();
  assert.equal(final.state, "consumed");
  assert.equal(final.execution.turn_state, "completed");
  assert.equal(final.execution.exit_observed, true);
  assert.equal(final.execution.fault, null);
  assert.ok(!JSON.stringify(final).includes(": draft"));
  const live = assembly.controller.read(f.token, f.ids.project, f.binding);
  report.native_reply_matches =
    live.last_agent_message === `${f.ids.task}: draft`;
  assert.equal(report.native_reply_matches, true);
  assert.equal(live.exit.code, 0);
  assert.equal(live.exit.forced, false);
  report.task_reads = assembly.reads().reads;
  assert.equal(report.task_reads, 1);
  assert.deepEqual(f.s.getResource(f.ids.task), taskBefore);
  const bridges = readdirSync(bridgeData);
  assert.equal(bridges.length, 1);
  const bridgeReport = JSON.parse(
    readFileSync(join(bridgeData, bridges[0], "report.json"), "utf8"),
  );
  report.bridge = {
    tool_calls: bridgeReport.tool_calls,
    tool_errors: bridgeReport.tool_errors,
    stdin_eof: bridgeReport.stdin_eof,
  };
  assert.deepEqual(report.bridge, {
    tool_calls: 1,
    tool_errors: 0,
    stdin_eof: true,
  });
  // No second execution: the decision stays consumed and nothing relaunches.
  assert.equal(
    (
      await call("/v1/runtimes/codex/approved-turn", {
        ...turn,
        action_id: randomUUID(),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call("/v1/runtimes/codex/start", {
        ...start,
        action_id: randomUUID(),
      })
    ).status,
    409,
  );
  assert.equal(
    (await call("/v1/console/task-authorizations/approve", approval, owner))
      .data.data.state,
    "consumed",
  );
  assert.equal(launches, 1);
  report.tokens = final.execution.tokens;
  assert.equal(report.tokens, 64);
  // The read grant ends with the instance: its observation no longer holds.
  assert.throws(
    () =>
      authorizeGrant(
        f.s,
        f.s.getGrant(readGrant.id),
        f.ids.project,
        "read_resource",
        Date.now(),
      ),
    /GRANT_REVOKED/,
  );
  report.read_grant_after_exit = "REJECTED";
  report.exit_observed = final.execution.exit_observed;
  report.fixture_launches = launches;
  // Credential copies: home config and bridge config removed, no residue.
  assert.equal(existsSync(homeConfig), false);
  assert.equal(existsSync(join(bridgeData, bridges[0], "bridge.json")), false);
  let scanned = 0,
    residual = 0;
  const visit = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name),
        stat = lstatSync(path);
      if (stat.isDirectory()) visit(path);
      else if (stat.isFile()) {
        scanned++;
        const bytes = readFileSync(path);
        if (
          [relaySecret, connectionToken].some(
            (s) => s && bytes.includes(Buffer.from(s)),
          )
        )
          residual++;
      }
    }
  };
  visit(temp.directory);
  report.credential_scan = { scanned, residual_files: residual };
  assert.equal(residual, 0);
  report.native_clients_started = 0;
  report.model_calls = 0;
  report.windows_isolation = "UNVERIFIED";
  console.log(JSON.stringify(report, null, 2));
} finally {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await assembly.close();
  f.close();
  temp.dispose();
}
