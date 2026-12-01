// Acceptance tooling only: never imported by the production service.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CodexAppServer } from "../dist/packages/service/src/codex-app-server.js";
import { createCodexRelayLifecycle } from "../dist/packages/service/src/codex-relay-launcher.js";
import { createOwnedBridgeFactory } from "../dist/packages/service/src/owned-bridge.js";

/**
 * Same bridge, relay and lifecycle composition as the trusted relay launcher;
 * only the host is the repository's Node relay fixture, never a vendor client.
 */
export function fixtureRelayLauncher(
  bridge,
  { clientData, route, model, hostMode = "success" },
) {
  const factory = createOwnedBridgeFactory(bridge);
  const facts = { launches: 0, home_config: null, relay_secret: null };
  const launcher = Object.freeze({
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
      facts.launches++;
      const prepared = await factory.prepareClient(allowed);
      try {
        const root = mkdtempSync(join(clientData, "codex-init-")),
          home = join(root, "home"),
          work = join(root, "work");
        mkdirSync(home);
        mkdirSync(work);
        facts.relay_secret = JSON.parse(prepared.launch.env.TEAM_RELAY).token;
        facts.home_config = join(home, "config.toml");
        writeFileSync(facts.home_config, prepared.launch.env.TEAM_RELAY, {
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
            resolve(import.meta.dirname, "fixtures/codex-relay-host.mjs"),
            prepared.launch.args[0],
            hostMode,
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
  return { launcher, facts };
}
