import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempWorkspace } from "./temp.ts";
import { listenLoopback } from "../packages/service/src/loopback-listener.ts";
import { Store } from "../packages/service/src/store.ts";
import { CoreService } from "../packages/service/src/service.ts";
import { WorkspaceService } from "../packages/service/src/workspace-service.ts";
import { createServer } from "../packages/service/src/http.ts";
import {
  loadPinned,
  parsePinnedClients,
  pinnedClients,
} from "../packages/service/src/pinned-clients.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function install(t: import("node:test").TestContext) {
  const temp = tempWorkspace();
  t.after(() => temp.dispose());
  const root = join(temp.directory, "codex");
  mkdirSync(root);
  writeFileSync(join(root, "codex.exe"), "synthetic binary");
  const file = join(temp.directory, "clients.json");
  const doc = (patch: Record<string, unknown> = {}) => ({
    version: 1,
    clients: [
      {
        target: "codex",
        client_version: "fixture-1",
        installation_root: root,
        files: [{ path: "codex.exe", sha256: sha("synthetic binary") }],
        route: "http://127.0.0.1:15721/v1",
        model: "fixture-model",
        ...patch,
      },
    ],
  });
  return { root, file, doc };
}

test("pinned clients accept identity facts only and refuse anything that could launch or leak", () => {
  const good = {
    version: 1,
    clients: [
      {
        target: "codex",
        client_version: "1",
        installation_root: "C:\\x",
        files: [{ path: "codex.exe", sha256: "a".repeat(64) }],
      },
    ],
  };
  assert.equal(parsePinnedClients(JSON.stringify(good)).length, 1);
  const bad: unknown[] = [
    "not json",
    { version: 2, clients: [] },
    { ...good, extra: 1 },
    { version: 1, clients: [{ ...good.clients[0], token: "secret" }] },
    { version: 1, clients: [{ ...good.clients[0], command: "cmd.exe" }] },
    { version: 1, clients: [{ ...good.clients[0], target: "other" }] },
    { version: 1, clients: [good.clients[0], good.clients[0]] },
    { version: 1, clients: [{ ...good.clients[0], installation_root: "rel" }] },
    {
      version: 1,
      clients: [{ ...good.clients[0], route: "https://api.example.com/v1" }],
    },
    { version: 1, clients: [{ ...good.clients[0], files: [] }] },
    {
      version: 1,
      clients: [
        {
          ...good.clients[0],
          files: [{ path: "..\\x.exe", sha256: "a".repeat(64) }],
        },
      ],
    },
    {
      version: 1,
      clients: [
        {
          ...good.clients[0],
          files: [{ path: "C:\\x.exe", sha256: "a".repeat(64) }],
        },
      ],
    },
    {
      version: 1,
      clients: [
        { ...good.clients[0], files: [{ path: "codex.exe", sha256: "short" }] },
      ],
    },
  ];
  for (const doc of bad)
    assert.throws(
      () =>
        parsePinnedClients(typeof doc === "string" ? doc : JSON.stringify(doc)),
      /CLIENTS_CONFIG_INVALID/,
    );
});

test("pinned install check reports match, change and missing without exposing full hashes", async (t) => {
  const f = install(t);
  assert.deepEqual(await pinnedClients(undefined), []);
  assert.deepEqual(await pinnedClients(f.file), []);
  writeFileSync(f.file, JSON.stringify(f.doc()));
  let [c] = await pinnedClients(f.file);
  assert.equal(c!.state, "pinned_match");
  assert.equal(c!.route, "http://127.0.0.1:15721/v1");
  assert.equal(c!.files[0]!.sha256_prefix.length, 8);
  assert.ok(!JSON.stringify(c).includes(sha("synthetic binary")));
  writeFileSync(join(f.root, "codex.exe"), "replaced binary!");
  [c] = await pinnedClients(f.file);
  assert.equal(c!.state, "changed");
  unlinkSync(join(f.root, "codex.exe"));
  [c] = await pinnedClients(f.file);
  assert.equal(c!.state, "missing");
});

test("single-client operations check only their target while validating the whole manifest", async (t) => {
  const f = install(t);
  const config = f.doc();
  config.clients.push({
    ...config.clients[0]!,
    target: "deepseek_harness",
    files: [{ path: "absent.exe", sha256: sha("other") }],
  });
  writeFileSync(f.file, JSON.stringify(config));
  const target = await loadPinned(f.file, "codex");
  assert.deepEqual(
    target.map((row) => [row.client.target, row.state]),
    [["codex", "pinned_match"]],
  );
  assert.deepEqual(await loadPinned(f.file, "claude_desktop"), []);
  assert.equal((await pinnedClients(f.file)).length, 2);
  writeFileSync(
    f.file,
    JSON.stringify({
      ...config,
      clients: [config.clients[0], { ...config.clients[1], unexpected: true }],
    }),
  );
  await assert.rejects(loadPinned(f.file, "codex"), /CLIENTS_CONFIG_INVALID/);
});

test("owner clients route needs the owner session and reads without writes", async (t) => {
  const f = install(t);
  writeFileSync(f.file, JSON.stringify(f.doc()));
  const s = new Store(),
    w = new WorkspaceService(s);
  w.clientsFile = f.file;
  const server = createServer(new CoreService(s), w);
  await listenLoopback(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    s.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  assert.equal((await fetch(origin + "/v1/console/clients")).status, 401);
  const session = w.auth.pair(w.auth.newPairing().code);
  const before = s.db.prepare("SELECT total_changes() n").get()!.n;
  const r = await fetch(origin + "/v1/console/clients", {
    headers: { cookie: "team_owner=" + session.token },
  });
  assert.equal(r.status, 200);
  const body = (await r.json()) as any;
  assert.equal(body.data[0].target, "codex");
  assert.equal(body.data[0].state, "pinned_match");
  assert.equal(s.db.prepare("SELECT total_changes() n").get()!.n, before);
  writeFileSync(f.file, "{ broken");
  const broken = await fetch(origin + "/v1/console/clients", {
    headers: { cookie: "team_owner=" + session.token },
  });
  assert.equal(broken.status, 409);
  assert.equal(((await broken.json()) as any).code, "CLIENTS_CONFIG_INVALID");
});
