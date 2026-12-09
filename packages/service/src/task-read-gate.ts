import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { listenLoopback } from "./loopback-listener.ts";
import { TransportFault } from "./errors.ts";
import type { CoreService } from "./service.ts";

/**
 * Loopback entry for one owned bridge. The bridge holds only the entry token;
 * the task grant stays in this process and is installed once, after the owner
 * decision has been consumed and the controller has issued it.
 */
export async function openTaskReadGate(
  core: CoreService,
  project: string,
  task: string,
  maxReads = Infinity,
) {
  const entryToken = randomBytes(32).toString("base64url"),
    entry = Buffer.from("Bearer " + entryToken),
    path = `/v1/projects/${project}/task/${task}`;
  let grant: string | undefined,
    closed = false,
    reads = 0,
    denied = 0;
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(body));
    };
    const given = Buffer.from(req.headers.authorization ?? "");
    if (
      closed ||
      !grant ||
      reads >= maxReads ||
      req.url !== path ||
      req.method !== "GET" ||
      req.headers.host !== host ||
      req.headers.origin ||
      req.headers.cookie ||
      req.headers["transfer-encoding"] ||
      Number(req.headers["content-length"] ?? 0) !== 0 ||
      given.length !== entry.length ||
      !timingSafeEqual(given, entry)
    ) {
      denied++;
      send(404, { code: "NOT_FOUND_OR_DENIED" });
      return;
    }
    try {
      const body = core.readResource(grant, project, "task", task);
      reads++;
      send(200, body);
    } catch (error) {
      denied++;
      if (error instanceof TransportFault && error.status === 404)
        send(404, { code: "NOT_FOUND_OR_DENIED" });
      else send(500, { code: "TASK_READ_FAILED" });
    }
  });
  await listenLoopback(server);
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("TASK_GATE_LISTEN");
  const host = "127.0.0.1:" + address.port;
  return {
    origin: "http://" + host,
    entryToken,
    activate(token: string) {
      if (closed || grant || !token) throw new Error("TASK_GATE_STATE");
      grant = token;
    },
    stats: () => ({ activated: !!grant, reads, denied }),
    async close() {
      closed = true;
      grant = undefined;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
