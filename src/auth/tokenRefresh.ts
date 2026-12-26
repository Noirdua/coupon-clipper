import { decodeJsonCookie } from "./sessionStore.js";
import type { SessionData } from "../stores/types.js";

/** Verified from Safeway's live Okta config (initOktaConfig) and public Albertsons clippers. */
export const ALBERTSONS_TOKEN_ENDPOINT =
  "https://ciam.albertsons.com/oauth2/ausp6soxrIyPrm8rS2p6/v1/token";
export const ALBERTSONS_WEB_CLIENT_ID = "0oap6ku01XJqIRdl42p6";
export const ALBERTSONS_TOKEN_SCOPE = "openid profile email offline_access used_credentials";
export const ALBERTSONS_OKTA_SESSION_REFRESH =
  "https://ciam.albertsons.com/api/v1/sessions/me/lifecycle/refresh";
export const USER_SESSION_SUBSCRIPTION_KEY = "ff362360575d44b8b461fcaa988ec1ee";

export const REFRESH_SKEW_MS = 5 * 60 * 1000;

export function decodeJwtExpMs(token: string | undefined): number | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
    if (typeof payload.exp === "string" && payload.exp.trim() !== "") {
      const n = Number(payload.exp);
      if (Number.isFinite(n)) return n * 1000;
    }
  } catch {
    return null;
  }
  return null;
}

export function tokenExpiryMs(session: SessionData): number | null {
  const jwtExp = decodeJwtExpMs(session.accessToken);
  if (jwtExp !== null) return jwtExp;
  if (session.tokenExpiresAt) {
    const parsed = Date.parse(session.tokenExpiresAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

export function isAccessTokenNearExpiry(session: SessionData, now = Date.now(), skewMs = REFRESH_SKEW_MS): boolean {
  const exp = tokenExpiryMs(session);
  if (exp === null) return false;
  return exp - now <= skewMs;
}

export function extractRefreshTokenFromCookies(cookies: Record<string, string>): string | undefined {
  const shared = decodeJsonCookie(cookies["SWY_SHARED_SESSION"]);
  if (!shared) return undefined;
  for (const key of ["refreshToken", "refresh_token"]) {
    const value = shared[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

export function updateSharedSessionCookie(
  cookies: Record<string, string>,
  patch: { accessToken?: string; refreshToken?: string },
): Record<string, string> {
  const existing = decodeJsonCookie(cookies["SWY_SHARED_SESSION"]) ?? {};
  const next: Record<string, unknown> = { ...existing };
  if (patch.accessToken) next["accessToken"] = patch.accessToken;
  if (patch.refreshToken) {
    if ("refresh_token" in existing && !("refreshToken" in existing)) {
      next["refresh_token"] = patch.refreshToken;
    } else {
      next["refreshToken"] = patch.refreshToken;
    }
  }
  return {
    ...cookies,
    SWY_SHARED_SESSION: encodeURIComponent(JSON.stringify(next)),
  };
}

export interface OktaStorageCapture {
  refreshToken?: string;
  accessToken?: string;
  clientId?: string;
  tokenEndpoint?: string;
  tokenScope?: string;
  expiresAtMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readTokenString(value: unknown, keys: string[]): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  const rec = asRecord(value);
  if (!rec) return undefined;
  for (const key of keys) {
    if (typeof rec[key] === "string" && (rec[key] as string).length > 0) {
      return rec[key] as string;
    }
  }
  return undefined;
}

export function parseOktaTokenStorage(raw: string | null | undefined): OktaStorageCapture {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  const root = asRecord(parsed);
  if (!root) return {};
  const out: OktaStorageCapture = {};
  const refresh = readTokenString(root["refreshToken"], ["refreshToken", "refresh_token"]);
  const access = readTokenString(root["accessToken"], ["accessToken", "access_token"]);
  if (refresh) out.refreshToken = refresh;
  if (access) out.accessToken = access;

  const accessObj = asRecord(root["accessToken"]);
  if (accessObj) {
    if (typeof accessObj["expiresAt"] === "number") out.expiresAtMs = accessObj["expiresAt"] * 1000;
    const scopes = accessObj["scopes"];
    if (Array.isArray(scopes) && scopes.every((s) => typeof s === "string")) {
      out.tokenScope = scopes.join(" ");
    }
  }
  if (typeof root["clientId"] === "string") out.clientId = root["clientId"];
  const tokenUrl = root["tokenUrl"] ?? root["issuer"];
  if (typeof tokenUrl === "string" && tokenUrl.length > 0) {
    out.tokenEndpoint = tokenUrl.endsWith("/v1/token") ? tokenUrl : tokenUrl.replace(/\/$/, "") + "/v1/token";
  }
  return out;
}

export function expiryIsoFromToken(accessToken: string | undefined, expiresIn?: number): string | undefined {
  const jwt = decodeJwtExpMs(accessToken);
  if (jwt !== null) return new Date(jwt).toISOString();
  if (typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0) {
    return new Date(Date.now() + expiresIn * 1000).toISOString();
  }
  return undefined;
}
