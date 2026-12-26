import fs from "node:fs";
import path from "node:path";
import type { SessionData } from "../stores/types.js";

export function decodeJsonCookie(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    return JSON.parse(decodeURIComponent(raw)) as Record<string, unknown>;
  } catch {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
}

export function extractAlbertsonsAccessToken(cookies: Record<string, string>): string | undefined {
  const shared = decodeJsonCookie(cookies["SWY_SHARED_SESSION"]);
  if (shared && typeof shared["accessToken"] === "string" && shared["accessToken"].length > 0) {
    return shared["accessToken"];
  }
  if (cookies["SWY_ACCESS_TOKEN"]) return cookies["SWY_ACCESS_TOKEN"];
  return undefined;
}

export function extractAlbertsonsStoreId(cookies: Record<string, string>): string | undefined {
  const info = decodeJsonCookie(cookies["SWY_SHARED_SESSION_INFO"]);
  const j4u = (info?.["info"] as Record<string, unknown> | undefined)?.["J4U"] as
    | Record<string, unknown>
    | undefined;
  if (j4u && (typeof j4u["storeId"] === "string" || typeof j4u["storeId"] === "number")) {
    return String(j4u["storeId"]);
  }
  if (cookies["swy_store_id"]) return cookies["swy_store_id"];
  return undefined;
}

export function loadSession(sessionPath: string): SessionData | null {
  if (!fs.existsSync(sessionPath)) return null;
  const raw = fs.readFileSync(sessionPath, "utf8");
  const parsed = JSON.parse(raw) as SessionData;
  if (!parsed || typeof parsed !== "object" || typeof parsed.cookies !== "object") {
    throw new Error(`Malformed session file at ${sessionPath}`);
  }
  return parsed;
}

export function saveSession(sessionPath: string, session: SessionData): void {
  const dir = path.dirname(sessionPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${sessionPath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(session, null, 2) + "\n";
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Windows does not enforce POSIX chmod modes; ignore cleanly.
  }
  fs.renameSync(tmpPath, sessionPath);
}

export function formatCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([k, v]) => k.length > 0 && v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/**
 * Parse Set-Cookie response headers and merge updated cookie values into the session jar.
 */
export function mergeSetCookies(
  existing: Record<string, string>,
  setCookieHeaders: string[],
): { cookies: Record<string, string>; changed: boolean } {
  const next: Record<string, string> = { ...existing };
  let changed = false;

  for (const header of setCookieHeaders) {
    const firstPart = header.split(";")[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const value = firstPart.slice(eqIdx + 1).trim();
    if (!name) continue;
    if (next[name] !== value) {
      next[name] = value;
      changed = true;
    }
  }

  return { cookies: next, changed };
}

export function getResponseSetCookies(headers: Headers): string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") {
    return anyHeaders.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

export function listSessionFiles(sessionsDir: string): string[] {
  if (!fs.existsSync(sessionsDir)) return [];
  return fs
    .readdirSync(sessionsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => path.join(sessionsDir, f));
}
