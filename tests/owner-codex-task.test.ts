import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { adapterFixture } from "./adapter-helpers.ts";
import { id } from "./helpers.ts";
import {
  CodexAppServer,
  type CodexLauncher,
} from "../packages/service/src/codex-app-server.ts";
import {
  CodexRuntimeController,
  type OwnerTaskReadRequest,
} from "../packages/service/src/codex-runtime.ts";
import { RuntimeGateway } from "../packages/service/src/runtime-gateway.ts";
import { WorkspaceService } from "../packages/service/src/workspace-service.ts";
import { ConnectionRegistry } from "../packages/service/src/connection-registry.ts";
import { OwnerTaskAuthorizations } from "../packages/service/src/owner-task-authorizations.ts";
import { ownerTaskReadProvisioner } from "../packages/service/src/owner-task-read.ts";
import { openTaskReadGate } from "../packages/service/src/task-read-gate.ts";

const route = "http://127.0.0.1:15721/v1",
  model = "offline-fixture";
async function until(condition: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("condition timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}
function setup(
  t: TestContext,
  taskRead: (request: OwnerTaskReadRequest) => void,
) {
  const f = adapterFixture();
  f.p.actions.push("runtime_control");
  f.g.actions.push("runtime_control");
  f.s.putPolicy(f.p);
  f.s.updateGrant(f.g);
  let launched = 0;
  const launcher: CodexLauncher = {
    fingerprint: "c".repeat(64),
    clientVersion: "fixture-1",
    source: "official_codex",
    taskProfile: {
      project_id: f.ids.project,
      task_id: f.ids.task,
      route,
      model,
    },
    async launch(allowed) {
      assert.equal(allowed(), true);
      launched++;
      return new CodexAppServer(
        spawn(
          process.execPath,
          [resolve("tests/fixtures/codex-app-server-fixture.mjs"), "success"],
          { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
        ),
        {
          requestMs: 5000,
          closeMs: 1500,
          workDirectory: resolve("tests/fixtures"),
        },
      );
    },
  };
  const c = new CodexRuntimeController(f.s, launcher, {
    now: f.now,
    monitorMs: 0,
    turnMs: 2000,
    taskRead,
  });
  const gateway = new RuntimeGateway(f.s, { codex: c }, f.now);
  t.after(async () => {
    await c.dispose();
    f.close();
  });
  const w = new WorkspaceService(f.s, f.now),
    owner = w.auth.pair(w.auth.newPairing().code),
    reg = new ConnectionRegistry(w);
  for (const [table, row] of [
    [
      "workspace_projects",
      [
        f.ids.project,
        "fixture",
        "",
        id(),
        "1",
        new Date(f.now()).toISOString(),
      ],
    ],
    [
      "workspace_members",
      [
        f.ids.member,
        f.ids.project,
        "codex",
        "Codex",
        "read",
        "active",
        "1",
        new Date(f.now()).toISOString(),
      ],
    ],
  ] as const)
    f.s.db
      .prepare(`INSERT INTO ${table} VALUES(${row.map(() => "?").join(",")})`)
      .run(...row);
  const invite = reg.invite(owner.token, owner.csrf, {
    project_id: f.ids.project,
    member_id: f.ids.member,
    action_id: id(),
    expected_member_revision: "1",
    configuration_fingerprint: launcher.fingerprint,
  });
  const connection = reg.redeem(invite.invitation_token, {
    connection_id: invite.connection_id,
    action_id: id(),
    configuration_fingerprint: launcher.fingerprint,
  });
  new OwnerTaskAuthorizations(w).approve(owner.token, owner.csrf, {
    project_id: f.ids.project,
    runtime_id: f.binding,
    task_id: f.ids.task,
    connection_id: invite.connection_id,
    target: "codex",
    configuration_fingerprint: launcher.fingerprint,
    route,
    model,
    soft_tokens: 1000,
    expires_at: new Date(f.now() + 120000).toISOString(),
  });
  const view = () => c.read(f.token, f.ids.project, f.binding);
  const start = () =>
    gateway.command(f.token, "codex", "start", {
      project_id: f.ids.project,
      runtime_id: f.binding,
      scope_id: f.ids.scope,
      action_id: id(),
      expected_revision: "0",
      configuration_fingerprint: launcher.fingerprint,
    });
  const turn = (task = f.ids.task) =>
    gateway.command(f.token, "codex", "approved-turn", {
      project_id: f.ids.project,
      runtime_id: f.binding,
      task_id: task,
      action_id: id(),
      expected_revision: view().revision,
      instruction_profile: "synthetic_task_get/1",
    });
  return {
    ...f,
    w,
    c,
    view,
    start,
    turn,
    connection,
    launched: () => launched,
  };
}

test("approved turn provisions the read grant once, bound to the consumed decision", async (t) => {
  const requests: OwnerTaskReadRequest[] = [];
  const f = setup(t, (request) => requests.push(request));
  await f.start();
  assert.equal(requests.length, 0, "start alone never issues a task read");
  await assert.rejects(f.turn(id()), /NOT_FOUND_OR_DENIED/);
  assert.equal(requests.length, 0, "a different task never provisions");
  await f.turn();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.task_id, f.ids.task);
  assert.equal(requests[0]!.connection_id, f.connection.connection_id);
  assert.equal(
    requests[0]!.observe(f.connection.connection_id)?.task_id,
    f.ids.task,
  );
  await until(() => f.view().state === "closed");
  await assert.rejects(f.turn(), /NOT_FOUND_OR_DENIED/);
  assert.equal(requests.length, 1);
  assert.equal(f.launched(), 1);
});

test("failed task-read provisioning stops the owned instance and is never retried", async (t) => {
  let attempts = 0;
  const f = setup(t, () => {
    attempts++;
    throw new Error("synthetic provisioning failure");
  });
  await f.start();
  await assert.rejects(f.turn(), /CODEX_TASK_ACCESS/);
  await until(() => f.view().state === "closed");
  assert.equal(f.view().fault, "CODEX_TASK_ACCESS");
  assert.equal(f.view().turn, null, "no native turn after failed provisioning");
  await assert.rejects(f.turn());
  await assert.rejects(f.start());
  assert.equal(attempts, 1);
  assert.equal(f.launched(), 1);
});

test("provisioner issues a real constrained read grant and refuses a second issue", async (t) => {
  const f = setup(t, () => {});
  await f.start();
  const readGrant = { id: id(), resource_ids: [f.ids.task, f.ids.acceptance] };
  for (const rid of readGrant.resource_ids) {
    const r = f.s.getResource(rid)!;
    r.acl.push(readGrant.id);
    f.s.putResource(r);
  }
  let token = "";
  const provision = ownerTaskReadProvisioner({
    workspace: f.w,
    connectionToken: () => f.connection.connection_token,
    readGrant,
    activate: (value) => (token = value),
  });
  const observe = f.c.connectionObserver(
    f.token,
    f.ids.project,
    f.binding,
    f.connection.connection_id,
    {
      connection_id: f.connection.connection_id,
      task_id: f.ids.task,
      configuration_fingerprint: "c".repeat(64),
      expires_at: new Date(f.now() + 60000).toISOString(),
      data_class: "synthetic_only",
      max_turns: 1,
    },
  );
  const request = {
    project_id: f.ids.project,
    runtime_id: f.binding,
    task_id: f.ids.task,
    connection_id: f.connection.connection_id,
    expires_at: new Date(f.now() + 60000).toISOString(),
    control_grant: f.g,
    observe,
  };
  provision(request);
  const grant = f.s.getGrant(readGrant.id)!;
  assert.deepEqual(grant.actions, ["read_resource"]);
  assert.equal(grant.connection_constraint?.task_id, f.ids.task);
  assert.equal(
    (f.service.readResource(token, f.ids.project, "task", f.ids.task) as any)
      .data.status,
    "draft",
  );
  assert.throws(() => provision(request), /TASK_READ_ALREADY_PROVISIONED/);
});

test("trusted relay launcher composes into the owner assembly and stays inert unapproved", async (t) => {
  const { mkdirSync, readdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tempWorkspace } = await import("./temp.ts");
  const { officialCodexRelayLauncher } =
    await import("../packages/service/src/codex-relay-launcher.ts");
  const { openOwnerCodexTask } =
    await import("../packages/service/src/owner-codex-task.ts");
  const f = adapterFixture(),
    temp = tempWorkspace();
  f.p.actions.push("runtime_control");
  f.g.actions.push("runtime_control");
  f.s.putPolicy(f.p);
  f.s.updateGrant(f.g);
  const [install, data, bridge] = ["install", "data", "bridge"].map((n) => {
    const p = join(temp.directory, n);
    mkdirSync(p);
    return p;
  }) as [string, string, string];
  const provider = join(temp.directory, "provider.toml");
  writeFileSync(
    provider,
    'model_provider = "test"\nmodel = "fixture-model"\n[model_providers.test]\nbase_url = "http://127.0.0.1:15721/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nexperimental_bearer_token = "synthetic-local-only"',
  );
  const assembly = await openOwnerCodexTask({
    core: f.service,
    workspace: new WorkspaceService(f.s, f.now),
    project_id: f.ids.project,
    task_id: f.ids.task,
    readGrant: { id: id(), resource_ids: [f.ids.task, f.ids.acceptance] },
    connectionToken: () => "",
    bridgeDataRoot: bridge,
    egress: {
      provider_fingerprint: "a".repeat(64),
      expires_at: new Date(Date.now() + 60000).toISOString(),
    },
    launcher: (b) =>
      officialCodexRelayLauncher(
        {
          installation_root: install,
          data_root: data,
          client_version: "synthetic",
          executable_sha256: "a".repeat(64),
          provider_reuse: { source_config: provider, provider_id: "test" },
        },
        b,
      ),
    controller: { now: f.now, monitorMs: 0 },
  });
  t.after(async () => {
    await assembly.close();
    f.close();
    temp.dispose();
  });
  assert.deepEqual(assembly.launcher.taskProfile, {
    route: "http://127.0.0.1:15721/v1",
    model: "fixture-model",
    project_id: f.ids.project,
    task_id: f.ids.task,
  });
  await assert.rejects(
    assembly.gateway.command(f.token, "codex", "start", {
      project_id: f.ids.project,
      runtime_id: f.binding,
      scope_id: f.ids.scope,
      action_id: id(),
      expected_revision: "0",
      configuration_fingerprint: assembly.launcher.fingerprint,
    }),
    /NOT_FOUND_OR_DENIED/,
  );
  assert.deepEqual(readdirSync(data), []);
  assert.deepEqual(readdirSync(bridge), []);
  assert.equal(f.s.getResource(f.binding), undefined);
});

test("task read gate refuses before activation, wrong entry token and after close", async (t) => {
  const f = setup(t, () => {});
  const gate = await openTaskReadGate(f.service, f.ids.project, f.ids.task);
  t.after(() => gate.close());
  const path = `/v1/projects/${f.ids.project}/task/${f.ids.task}`;
  const get = (token: string, at = path) =>
    fetch(gate.origin + at, { headers: { authorization: "Bearer " + token } });
  assert.equal((await get(gate.entryToken)).status, 404);
  gate.activate(f.token);
  assert.throws(() => gate.activate(f.token), /TASK_GATE_STATE/);
  assert.equal((await get("x".repeat(43))).status, 404);
  assert.equal(
    (
      await get(
        gate.entryToken,
        `/v1/projects/${f.ids.project}/task/${f.ids.acceptance}`,
      )
    ).status,
    404,
  );
  const ok = await get(gate.entryToken);
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as any).data.status, "draft");
  assert.deepEqual(gate.stats(), { activated: true, reads: 1, denied: 3 });
  assert.equal((await get(gate.entryToken)).status, 404);
  assert.deepEqual(gate.stats(), { activated: true, reads: 1, denied: 4 });
  await gate.close();
  await assert.rejects(get(gate.entryToken));
});
