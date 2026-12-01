import { ConnectionTaskAccess } from "./connection-task-access.ts";
import type { OwnerTaskReadRequest } from "./codex-runtime.ts";
import type { WorkspaceService } from "./workspace-service.ts";

/**
 * Trusted assembly for the owner-approved task read. The caller provisions the
 * read grant id and its resource ACL in advance; this function never widens an
 * ACL, and it issues at most one grant for the one consumed owner decision.
 */
export function ownerTaskReadProvisioner(options: {
  workspace: WorkspaceService;
  connectionToken: () => string;
  readGrant: { id: string; resource_ids: string[] };
  activate: (token: string) => void;
}) {
  let used = false;
  const read = structuredClone(options.readGrant);
  return (request: OwnerTaskReadRequest) => {
    if (used) throw new Error("TASK_READ_ALREADY_PROVISIONED");
    used = true;
    const { connection_constraint: _, ...control } = request.control_grant;
    const access = new ConnectionTaskAccess(options.workspace, request.observe);
    const issued = access.issue(
      options.connectionToken(),
      request.connection_id,
      {
        ...control,
        id: read.id,
        actions: ["read_resource"],
        resource_ids: [...read.resource_ids],
        expires_at: request.expires_at,
      },
      request.task_id,
    );
    options.activate(issued.token);
    return { grant_id: issued.grant_id, expires_at: issued.expires_at };
  };
}
