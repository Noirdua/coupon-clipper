import { sanitizeAccountName } from "../config.js";
import { resolveAdapterForBanner } from "../stores/index.js";
import type { SessionData } from "../stores/types.js";

export class SessionImportError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "SessionImportError";
    this.statusCode = statusCode;
  }
}

const ACCOUNT_RE = /^[a-zA-Z0-9._-]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertStringMap(value: unknown, field: string, allowEmpty: boolean): Record<string, string> {
  if (!isPlainObject(value)) {
    throw new SessionImportError(field + " must be an object of string key-value pairs.");
  }
  const entries = Object.entries(value);
  if (!allowEmpty && entries.length === 0) {
    throw new SessionImportError(field + " must be a non-empty object of string key-value pairs.");
  }
  const out: Record<string, string> = {};
  for (const [key, val] of entries) {
    if (typeof val !== "string") {
      throw new SessionImportError(field + " values must all be strings.");
    }
    out[key] = val;
  }
  return out;
}

export function validateAccountName(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new SessionImportError("account must be a non-empty string.");
  }
  const name = raw.trim();
  if (!ACCOUNT_RE.test(name) || name.includes("..") || name === "." || name.includes("/") || name.includes("\\")) {
    throw new SessionImportError(
      'Invalid account name. Use only letters, numbers, ".", "_", and "-", and do not use ".." or path separators.',
    );
  }
  // getSessionPath lowercases and strips unsafe characters; require the name to already be stable.
  if (sanitizeAccountName(name) !== name.toLowerCase()) {
    throw new SessionImportError("Invalid account name.");
  }
  return name;
}

export interface ImportedSession {
  account: string;
  session: SessionData;
  displayName: string;
}

/**
 * Accept either a SessionData object or { session: SessionData, account?: string }.
 */
export function normalizeImportedSession(body: unknown): ImportedSession {
  if (!isPlainObject(body)) {
    throw new SessionImportError("Request body must be a JSON object.");
  }

  const wrapped = isPlainObject(body["session"]);
  const source = wrapped ? (body["session"] as Record<string, unknown>) : body;

  const bannerRaw = source["banner"];
  if (typeof bannerRaw !== "string" || bannerRaw.trim() === "") {
    throw new SessionImportError("banner is required and must be a supported store banner.");
  }

  let adapter;
  let bannerInfo;
  try {
    adapter = resolveAdapterForBanner(bannerRaw);
    bannerInfo = adapter.resolveBanner(bannerRaw);
  } catch {
    throw new SessionImportError('Unsupported banner "' + bannerRaw + '".');
  }

  const storeIdRaw = source["storeId"];
  if (typeof storeIdRaw !== "string" || storeIdRaw.trim() === "") {
    throw new SessionImportError("storeId must be a non-empty string.");
  }

  if (source["cookies"] === undefined) {
    throw new SessionImportError("cookies must be a non-empty object of string key-value pairs.");
  }
  const cookies = assertStringMap(source["cookies"], "cookies", false);

  const accountSource =
    body["account"] !== undefined
      ? body["account"]
      : typeof source["account"] === "string" && source["account"].trim() !== ""
        ? source["account"]
        : "default";
  const account = validateAccountName(accountSource);

  const capturedHeaders =
    source["capturedHeaders"] === undefined
      ? {}
      : assertStringMap(source["capturedHeaders"], "capturedHeaders", true);

  let userAgent = "";
  if (source["userAgent"] !== undefined) {
    if (typeof source["userAgent"] !== "string") {
      throw new SessionImportError("userAgent must be a string.");
    }
    userAgent = source["userAgent"];
  }

  let capturedAt = new Date().toISOString();
  if (source["capturedAt"] !== undefined) {
    if (typeof source["capturedAt"] !== "string" || Number.isNaN(Date.parse(source["capturedAt"]))) {
      throw new SessionImportError("capturedAt must be an ISO date string.");
    }
    capturedAt = source["capturedAt"];
  }

  let accessToken: string | undefined;
  if (source["accessToken"] !== undefined) {
    if (typeof source["accessToken"] !== "string") {
      throw new SessionImportError("accessToken must be a string.");
    }
    accessToken = source["accessToken"];
  }

  const session: SessionData = {
    account,
    adapter: adapter.id,
    banner: bannerInfo.id,
    storeId: storeIdRaw.trim(),
    userAgent,
    cookies,
    capturedHeaders,
    capturedAt,
  };
  if (accessToken !== undefined) session.accessToken = accessToken;

  for (const key of ["refreshToken", "tokenEndpoint", "clientId", "tokenScope", "tokenExpiresAt"] as const) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      throw new SessionImportError(key + " must be a string.");
    }
    if (value.length > 0) session[key] = value;
  }

  return { account, session, displayName: bannerInfo.displayName };
}
