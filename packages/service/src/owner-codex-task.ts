import { randomUUID } from "node:crypto";
import { CodexRuntimeController } from "./codex-runtime.ts";
import type { CodexLauncher } from "./codex-app-server.ts";
import { ownerTaskReadProvisioner } from "./owner-task-read.ts";
import { RuntimeGateway } from "./runtime-gateway.ts";
import { openTaskReadGate } from "./task-read-gate.ts";
import type { CoreService } from "./service.ts";
import type { WorkspaceService } from "./workspace-service.ts";

/** The single-task bridge configuration handed to the trusted launcher factory. */
export interface OwnerTaskBridge {
  dataRoot: string;
  config: {
    version: 1;
    target: "codex";
    service_origin: string;
    project_id: string;
    token: string;
    task_ids: [string];
    execution_ids: [];
    allow_message_poll: false;
    egress: {
      data_class: "synthetic_only";
      provider_fingerprint: string;
      expires_at: string;
    };
  };
}

/**
 * Explicit trusted assembly for one owner-approved Codex task. It is never
 * registered by the default service. The owner decision, controller start,
 * approved turn and receipt stay on the existing HTTP surfaces; this only wires
 * the single task read behind the consumed decision.
 */
export async function openOwnerCodexTask(options: {
  core: CoreService;
  workspace: WorkspaceService;
  project_id: string;
  task_id: string;
  readGrant: { id: string; resource_ids: string[] };
  connectionToken: () => string;
  bridgeDataRoot: string;
  egress: { provider_fingerprint: string; expires_at: string };
  launcher: (bridge: OwnerTaskBridge) => CodexLauncher;
  controller?: { now?: () => number; monitorMs?: number; turnMs?: number };
}) {
  const gate = await openTaskReadGate(
    options.core,
    options.project_id,
    options.task_id,
  );
  try {
    const launcher = options.launcher({
      dataRoot: options.bridgeDataRoot,
      config: {
        version: 1,
        target: "codex",
        service_origin: gate.origin,
        project_id: options.project_id,
        token: gate.entryToken,
        task_ids: [options.task_id],
        execution_ids: [],
        allow_message_poll: false,
        egress: { data_class: "synthetic_only", ...options.egress },
      },
    });
    const profile = launcher.taskProfile;
    if (
      launcher.source !== "official_codex" ||
      !profile ||
      profile.project_id !== options.project_id ||
      profile.task_id !== options.task_id
    )
      throw new Error("OWNER_TASK_LAUNCHER");
    const controller = new CodexRuntimeController(
      options.workspace.store,
      launcher,
      {
        ...options.controller,
        taskRead: ownerTaskReadProvisioner({
          workspace: options.workspace,
          connectionToken: options.connectionToken,
          readGrant: options.readGrant,
          activate: gate.activate,
        }),
      },
    );
    const gateway = new RuntimeGateway(
      options.workspace.store,
      { codex: controller },
      options.controller?.now ?? Date.now,
    );
    let closing: Promise<void> | undefined;
    return {
      target: "codex" as const,
      launcher,
      controller,
      gateway,
      reads: gate.stats,
      async execute(token: string, runtime: string, scope: string) {
        const project_id = options.project_id;
        await gateway.command(token, "codex", "start", {
          project_id,
          runtime_id: runtime,
          scope_id: scope,
          action_id: randomUUID(),
          expected_revision: "0",
          configuration_fingerprint: launcher.fingerprint,
        });
        const live = gateway.read(token, project_id, runtime);
        if (live.state !== "ready") return;
        await gateway.command(token, "codex", "approved-turn", {
          project_id,
          runtime_id: runtime,
          task_id: options.task_id,
          action_id: randomUUID(),
          expected_revision: live.revision,
          instruction_profile: "synthetic_task_get/1",
        });
        await controller.waitForExit(runtime);
      },
      close() {
        closing ??= (async () => {
          try {
            await controller.dispose();
          } finally {
            await gate.close();
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    await gate.close();
    throw error;
  }
}
