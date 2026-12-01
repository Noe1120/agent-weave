import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { CoreService } from "./service.ts";
import type { WorkspaceService } from "./workspace-service.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import { OwnerTaskAuthorizations } from "./owner-task-authorizations.ts";
import {
  openOwnerCodexTask,
  type OwnerTaskBridge,
} from "./owner-codex-task.ts";
import { officialCodexRelayLauncher } from "./codex-relay-launcher.ts";
import type { CodexLauncher } from "./codex-app-server.ts";
import { loadPinned } from "./pinned-clients.ts";
import { reject } from "./workspace-auth.ts";
import { uuid } from "./adapter-contract.ts";
import type { Action, Grant, Policy, Resource } from "./domain.ts";

type Assembly = Awaited<ReturnType<typeof openOwnerCodexTask>>;
type LauncherFactory = (
  bridge: OwnerTaskBridge,
  dataRoot: string,
) => CodexLauncher;
interface Prepared {
  project: string;
  member: string;
  task: string;
  runtime: string;
  scope: string;
  token: string;
  readGrant: string;
  assembly: Assembly;
  connection?: { id: string; token: string };
  started: boolean;
  closing?: Promise<void>;
}
const controlActions: Action[] = [
  "adapter_configure",
  "adapter_read",
  "runtime_control",
  "read_resource",
];
function fields(value: unknown, keys: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(value, k))
  )
    reject(400, "INVALID_REQUEST");
  return value as Record<string, unknown>;
}

/**
 * Owner-initiated execution for one task at a time. Preparing opens the
 * trusted assembly (a loopback read gate) and launches nothing; only an
 * explicit approve-and-run starts the pinned client, once, with no retry.
 */
export class DesktopExecution {
  private readonly w: WorkspaceService;
  private readonly core: CoreService;
  private readonly root: string;
  private readonly clientsFile: string;
  private readonly factory: LauncherFactory;
  private prepared: Prepared | undefined;
  private busy = false;
  constructor(
    w: WorkspaceService,
    options: { root: string; clientsFile: string; launcher?: LauncherFactory },
  ) {
    this.w = w;
    this.core = new CoreService(w.store, w.now);
    this.root = resolve(options.root);
    this.clientsFile = options.clientsFile;
    this.factory = options.launcher ?? officialLauncher(options.clientsFile);
  }
  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy) reject(409, "EXECUTION_BUSY");
    this.busy = true;
    try {
      return await work();
    } finally {
      this.busy = false;
    }
  }
  view(owner: string) {
    this.w.auth.authorize(owner);
    const p = this.prepared;
    if (!p) return { state: "idle" as const };
    // Until the owner approves there is no decision record, which is not an error.
    const receipt = p.started
      ? new OwnerTaskAuthorizations(this.w).read(owner, p.project, p.runtime)
      : null;
    return {
      state: p.started ? ("started" as const) : ("prepared" as const),
      project_id: p.project,
      task_id: p.task,
      member_id: p.member,
      runtime_id: p.runtime,
      configuration_fingerprint: p.assembly.launcher.fingerprint,
      route: p.assembly.launcher.taskProfile?.route ?? null,
      model: p.assembly.launcher.taskProfile?.model ?? null,
      connection_id: p.connection?.id ?? null,
      reads: p.assembly.reads(),
      receipt,
    };
  }
  prepare(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    const q = fields(value, ["project_id", "task_id"]);
    if (!uuid(q.project_id) || !uuid(q.task_id)) reject(400, "INVALID_REQUEST");
    return this.exclusive(async () => {
      if (this.prepared) reject(409, "EXECUTION_ALREADY_PREPARED");
      const project = q.project_id as string,
        task = q.task_id as string;
      const draft = this.w.store.db
        .prepare(
          "SELECT d.assignee_id member, d.title, d.description, d.state, m.client, m.state member_state FROM workspace_drafts d LEFT JOIN workspace_members m ON m.id=d.assignee_id WHERE d.id=? AND d.project_id=?",
        )
        .get(task, project) as
        | {
            member: string | null;
            title: string;
            description: string;
            state: string;
            client: string | null;
            member_state: string | null;
          }
        | undefined;
      if (!draft || draft.state !== "draft") reject(404, "NOT_FOUND_OR_DENIED");
      if (!draft.member || draft.member_state !== "active")
        reject(409, "TASK_NEEDS_ACTIVE_ASSIGNEE");
      if (draft.client !== "codex") reject(409, "CLIENT_NOT_SUPPORTED");
      const pins = await loadPinned(this.clientsFile);
      const pin = pins.find((x) => x.client.target === "codex");
      if (!pin) reject(409, "CLIENT_NOT_PINNED");
      if (pin.state !== "pinned_match") reject(409, "CLIENT_PIN_MISMATCH");
      const ids = this.provision(project, draft.member, task, draft);
      const dataRoot = join(this.root, ids.runtime);
      await mkdir(join(dataRoot, "client"), { recursive: true });
      await mkdir(join(dataRoot, "bridge"), { recursive: true });
      let assembly: Assembly;
      try {
        assembly = await openOwnerCodexTask({
          core: this.core,
          workspace: this.w,
          project_id: project,
          task_id: task,
          readGrant: {
            id: ids.readGrant,
            resource_ids: [task, ids.acceptance],
          },
          connectionToken: () => this.prepared?.connection?.token ?? "",
          bridgeDataRoot: join(dataRoot, "bridge"),
          egress: {
            provider_fingerprint: "a".repeat(64),
            expires_at: new Date(this.w.now() + 300000).toISOString(),
          },
          launcher: (bridge) => this.factory(bridge, join(dataRoot, "client")),
          controller: { now: this.w.now, monitorMs: 250, turnMs: 150000 },
        });
      } catch (error) {
        this.retire(ids);
        throw error;
      }
      this.prepared = {
        project,
        member: draft.member,
        task,
        ...ids,
        assembly,
        started: false,
      };
      return this.view(owner);
    });
  }
  /**
   * The control identity is the desktop service's own, in its own database:
   * one active run, a policy and a grant scoped to this runtime, its scope and
   * this one task. It never reaches the client; the bridge holds only the gate.
   */
  private provision(
    project: string,
    member: string,
    task: string,
    draft: { title: string; description: string },
  ) {
    const s = this.w.store,
      runtime = randomUUID(),
      scope = randomUUID(),
      run = randomUUID(),
      policy = randomUUID(),
      grant = randomUUID(),
      readGrant = randomUUID(),
      domain = project + ":desktop-execution";
    const acceptance = randomUUID();
    const resources = [task, acceptance, scope, runtime];
    return s.transaction(() => {
      s.putRun({
        id: run,
        project_id: project,
        epoch: "1",
        native_binding: "desktop/" + runtime,
        state: "active",
      });
      const p: Policy = {
        id: policy,
        project_id: project,
        member_id: member,
        revision: "1",
        active: true,
        actions: controlActions,
        resource_ids: resources,
      };
      s.putPolicy(p);
      const g: Grant = {
        id: grant,
        project_id: project,
        member_id: member,
        policy_id: policy,
        policy_revision: "1",
        run_id: run,
        run_epoch: "1",
        native_binding: "desktop/" + runtime,
        domain,
        actions: controlActions,
        resource_ids: resources,
        state: "active",
        expires_at: new Date(this.w.now() + 900000).toISOString(),
      };
      const token = s.issueGrant(g);
      const existing = s.getResource(task);
      if (existing) reject(409, "TASK_ALREADY_PREPARED");
      // The resource projection carries only status and references, never the draft's text.
      s.putResource({
        id: acceptance,
        project_id: project,
        kind: "acceptance",
        revision: "1",
        domain,
        acl: [grant, readGrant],
        dependencies: [],
        data: { state: "confirmed", criteria_refs: [] },
      });
      const taskResource: Resource = {
        id: task,
        project_id: project,
        kind: "task",
        revision: "1",
        domain,
        acl: [grant, readGrant],
        dependencies: [acceptance],
        data: {
          status: "draft",
          candidate_ref: null,
          inputs_valid: true,
          acceptance_ref: { id: acceptance, revision: "1" },
        },
      };
      s.putResource(taskResource);
      s.putResource({
        id: scope,
        project_id: project,
        kind: "scope",
        revision: "1",
        domain,
        acl: [grant],
        dependencies: [task, acceptance],
        data: { task_ids: [task], evidence_ids: [] },
      });
      void draft;
      return {
        runtime,
        scope,
        token,
        readGrant,
        run,
        grant,
        policy,
        acceptance,
      };
    });
  }
  private retire(ids: { run: string; grant: string; policy: string }) {
    const s = this.w.store;
    try {
      s.transaction(() => {
        const g = s.getGrant(ids.grant);
        if (g) s.updateGrant({ ...g, state: "revoked" });
        const r = s.getRun(ids.run);
        if (r) s.putRun({ ...r, state: "closed" });
      });
    } catch {
      /* A failed retirement leaves a grant that the closed assembly can no longer use. */
    }
  }
  invite(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    fields(value, ["runtime_id"]);
    return this.exclusive(async () => {
      const p = this.current(value);
      if (p.connection) reject(409, "CONNECTION_EXISTS");
      const reg = new ConnectionRegistry(this.w);
      const member = this.w.store.db
        .prepare(
          "SELECT revision FROM workspace_members WHERE id=? AND project_id=?",
        )
        .get(p.member, p.project) as { revision: string } | undefined;
      if (!member) reject(404, "NOT_FOUND_OR_DENIED");
      const fp = p.assembly.launcher.fingerprint;
      const invite = reg.invite(owner, csrf, {
        project_id: p.project,
        member_id: p.member,
        action_id: randomUUID(),
        expected_member_revision: member.revision,
        configuration_fingerprint: fp,
      });
      // The platform redeems for its own owned instance; the invitation never leaves this process.
      const redeemed = reg.redeem(invite.invitation_token, {
        connection_id: invite.connection_id,
        action_id: randomUUID(),
        configuration_fingerprint: fp,
      });
      p.connection = {
        id: redeemed.connection_id,
        token: redeemed.connection_token,
      };
      return this.view(owner);
    });
  }
  run(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    const q = fields(value, ["runtime_id", "soft_tokens"]);
    if (
      typeof q.soft_tokens !== "number" ||
      !Number.isSafeInteger(q.soft_tokens) ||
      q.soft_tokens < 1 ||
      q.soft_tokens > 30000
    )
      reject(400, "INVALID_REQUEST");
    return this.exclusive(async () => {
      const p = this.current(value);
      if (!p.connection) reject(409, "CONNECTION_REQUIRED");
      if (p.started) reject(409, "EXECUTION_ALREADY_STARTED");
      const profile = p.assembly.launcher.taskProfile;
      if (!profile) reject(409, "CLIENT_NOT_PINNED");
      new OwnerTaskAuthorizations(this.w).approve(owner, csrf, {
        project_id: p.project,
        runtime_id: p.runtime,
        task_id: p.task,
        connection_id: p.connection.id,
        target: "codex",
        configuration_fingerprint: p.assembly.launcher.fingerprint,
        route: profile.route,
        model: profile.model,
        soft_tokens: q.soft_tokens,
        expires_at: new Date(this.w.now() + 240000).toISOString(),
      });
      // Marked before start: a failed launch consumes the approval and is never retried.
      p.started = true;
      const gw = p.assembly.gateway;
      try {
        await gw.command(p.token, "codex", "start", {
          project_id: p.project,
          runtime_id: p.runtime,
          scope_id: p.scope,
          action_id: randomUUID(),
          expected_revision: "0",
          configuration_fingerprint: p.assembly.launcher.fingerprint,
        });
        const live = gw.read(p.token, p.project, p.runtime);
        if (live.state === "ready")
          await gw.command(p.token, "codex", "approved-turn", {
            project_id: p.project,
            runtime_id: p.runtime,
            task_id: p.task,
            action_id: randomUUID(),
            expected_revision: live.revision,
            instruction_profile: "synthetic_task_get/1",
          });
      } catch {
        /* The receipt shows the outcome; nothing is retried. */
      }
      return this.view(owner);
    });
  }
  release(owner: string, csrf: string, value: unknown) {
    this.w.auth.authorize(owner, csrf);
    fields(value, ["runtime_id"]);
    return this.exclusive(async () => {
      const p = this.current(value);
      await this.close(p);
      return { state: "idle" as const };
    });
  }
  private current(value: unknown) {
    const id = (value as { runtime_id: unknown }).runtime_id;
    if (!uuid(id) || this.prepared?.runtime !== id)
      reject(404, "NOT_FOUND_OR_DENIED");
    return this.prepared!;
  }
  private close(p: Prepared) {
    p.closing ??= (async () => {
      try {
        await p.assembly.close();
      } finally {
        const grant = this.w.store.grantForToken(p.token);
        if (grant)
          this.retire({
            run: grant.run_id,
            grant: grant.id,
            policy: grant.policy_id,
          });
        if (this.prepared === p) this.prepared = undefined;
      }
    })();
    return p.closing;
  }
  /** Service shutdown: release whatever is prepared; never leaves an owned client running. */
  async dispose() {
    if (this.prepared) await this.close(this.prepared);
  }
}

/** The pinned Codex install as a trusted relay launcher; reads the provider block only at launch. */
function officialLauncher(clientsFile: string): LauncherFactory {
  return (bridge, dataRoot) => {
    const pins = loadPinnedSync(clientsFile);
    const pin = pins.find((x) => x.target === "codex");
    if (!pin) throw new Error("CLIENT_NOT_PINNED");
    const exe = pin.files.find((f) => /(^|[\\/])codex\.exe$/i.test(f.path));
    if (!exe) throw new Error("CLIENT_NOT_PINNED");
    const installation = dirname(resolve(pin.installation_root, exe.path));
    const providerConfig = join(
      process.env.USERPROFILE ?? "",
      ".codex",
      "config.toml",
    );
    return officialCodexRelayLauncher(
      {
        installation_root: installation,
        data_root: dataRoot,
        client_version: pin.client_version,
        executable_sha256: exe.sha256,
        ...(pin.provider_id
          ? {
              provider_reuse: {
                source_config: providerConfig,
                provider_id: pin.provider_id,
                ...(pin.model ? { model: pin.model } : {}),
              },
            }
          : {}),
        code_mode: { direct_only_tool_namespaces: ["mcp__agent_weave_probe"] },
      },
      bridge,
    );
  };
}
import { readFileSync } from "node:fs";
import { parsePinnedClients, type PinnedClient } from "./pinned-clients.ts";
function loadPinnedSync(file: string): PinnedClient[] {
  return parsePinnedClients(readFileSync(file, "utf8"));
}
