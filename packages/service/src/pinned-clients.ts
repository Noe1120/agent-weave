import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { reject } from "./workspace-auth.ts";

export type PinState = "pinned_match" | "changed" | "missing" | "unsafe_path";
const targets = ["codex", "claude_desktop", "deepseek_harness"] as const;
interface PinnedFile {
  path: string;
  sha256: string;
}
interface PinnedClient {
  target: (typeof targets)[number];
  client_version: string;
  installation_root: string;
  files: PinnedFile[];
  route: string | null;
  model: string | null;
  /** Name of the provider block in the client's own config; an identifier, never a path. */
  provider_id: string | null;
}
const hex = /^[a-f0-9]{64}$/;
const label = /^[A-Za-z0-9_.:-]{1,128}$/;
const loopback =
  /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/[A-Za-z0-9._\-/]{0,64})?$/;
const invalid = (): never => reject(409, "CLIENTS_CONFIG_INVALID");
function record(v: unknown, keys: string[], optional: string[] = []) {
  if (!v || typeof v !== "object" || Array.isArray(v)) invalid();
  const o = v as Record<string, unknown>;
  if (
    !keys.every((k) => Object.hasOwn(o, k)) ||
    !Object.keys(o).every((k) => keys.includes(k) || optional.includes(k))
  )
    invalid();
  return o;
}
/**
 * The owner's pinned installs. Only identity facts are accepted: no token,
 * credential path or command line can be expressed in this file.
 */
export function parsePinnedClients(text: string): PinnedClient[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    invalid();
  }
  const root = record(doc, ["version", "clients"]);
  if (root.version !== 1 || !Array.isArray(root.clients)) invalid();
  const list = root.clients as unknown[];
  if (list.length > targets.length) invalid();
  const seen = new Set<string>();
  return list.map((value) => {
    const c = record(
      value,
      ["target", "client_version", "installation_root", "files"],
      ["route", "model", "provider_id"],
    );
    if (
      !targets.includes(c.target as PinnedClient["target"]) ||
      seen.has(c.target as string) ||
      typeof c.client_version !== "string" ||
      !label.test(c.client_version) ||
      typeof c.installation_root !== "string" ||
      !isAbsolute(c.installation_root) ||
      !Array.isArray(c.files) ||
      c.files.length < 1 ||
      c.files.length > 4 ||
      (c.route !== undefined &&
        (typeof c.route !== "string" ||
          !loopback.test(c.route) ||
          Number(c.route.split(":")[2]!.split("/")[0]) > 65535)) ||
      (c.model !== undefined &&
        (typeof c.model !== "string" || !label.test(c.model))) ||
      (c.provider_id !== undefined &&
        (typeof c.provider_id !== "string" ||
          !/^[A-Za-z0-9_.-]{1,32}$/.test(c.provider_id)))
    )
      invalid();
    seen.add(c.target as string);
    const files = (c.files as unknown[]).map((f) => {
      const p = record(f, ["path", "sha256"]);
      if (
        typeof p.path !== "string" ||
        p.path.length < 1 ||
        p.path.length > 260 ||
        isAbsolute(p.path) ||
        p.path.split(/[\\/]/).some((part) => part === ".." || part === "") ||
        typeof p.sha256 !== "string" ||
        !hex.test(p.sha256)
      )
        invalid();
      return { path: p.path as string, sha256: p.sha256 as string };
    });
    return {
      target: c.target as PinnedClient["target"],
      client_version: c.client_version as string,
      installation_root: resolve(c.installation_root as string),
      files,
      route: (c.route as string | undefined) ?? null,
      model: (c.model as string | undefined) ?? null,
      provider_id: (c.provider_id as string | undefined) ?? null,
    };
  });
}
export type { PinnedClient };
// Hashing a large client binary is slow; reuse a result while size and mtime hold.
const cache = new Map<string, string>();
async function digest(path: string) {
  const s = await stat(path);
  const key = `${path}|${s.size}|${s.mtimeMs}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk);
  const value = h.digest("hex");
  cache.set(key, value);
  return value;
}
async function check(c: PinnedClient): Promise<PinState> {
  let state: PinState = "pinned_match";
  for (const f of c.files) {
    const full = resolve(c.installation_root, f.path);
    if (!full.startsWith(c.installation_root + sep)) return "unsafe_path";
    try {
      for (let at = full; ; at = dirname(at)) {
        const s = await lstat(at);
        if (s.isSymbolicLink()) return "unsafe_path";
        if (at === full && (!s.isFile() || s.nlink !== 1)) return "unsafe_path";
        if (dirname(at) === at) break;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        state = "missing";
        continue;
      }
      return "unsafe_path";
    }
    if (state === "pinned_match" && (await digest(full)) !== f.sha256)
      state = "changed";
  }
  return state;
}
/** Trusted in-process read: each pin with its current install check. */
export async function loadPinned(
  file: string | undefined,
  target?: PinnedClient["target"],
) {
  if (!file) return [];
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return invalid();
  }
  return Promise.all(
    parsePinnedClients(text)
      .filter((c) => target === undefined || c.target === target)
      .map(async (c) => ({
        client: c,
        state: await check(c),
      })),
  );
}
/** Read-only owner view: never launches, never reads a credential. */
export async function pinnedClients(file: string | undefined) {
  const checkedAt = new Date().toISOString();
  return (await loadPinned(file)).map(({ client: c, state }) => ({
    target: c.target,
    client_version: c.client_version,
    route: c.route,
    model: c.model,
    files: c.files.map((f) => ({
      path: f.path,
      sha256_prefix: f.sha256.slice(0, 8),
    })),
    state,
    checked_at: checkedAt,
  }));
}
