import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AlbertsonsAdapter } from "../src/stores/albertsons.js";
import { SessionExpiredError, type SessionData } from "../src/stores/types.js";
import {
  decodeJwtExpMs,
  isAccessTokenNearExpiry,
  ALBERTSONS_TOKEN_ENDPOINT,
} from "../src/auth/tokenRefresh.js";
import { decodeJsonCookie } from "../src/auth/sessionStore.js";
import { normalizeImportedSession } from "../src/auth/sessionImport.js";
import { resolveConfig, getSessionPath } from "../src/config.js";
import { ClipperDatabase } from "../src/db/database.js";
import { clipAccount } from "../src/clipper/runner.js";
import { loadSession, saveSession } from "../src/auth/sessionStore.js";
import { startWebServer } from "../src/web/server.js";

function jwtWithExp(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url");
  return header + "." + payload + ".sig";
}

function makeSession(overrides?: Partial<SessionData>): SessionData {
  const token = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
  return {
    account: "default",
    adapter: "albertsons",
    banner: "safeway",
    storeId: "1524",
    accessToken: token,
    userAgent: "TestAgent/1.0",
    cookies: {
      SWY_SHARED_SESSION: encodeURIComponent(JSON.stringify({ accessToken: token })),
      SWY_SHARED_SESSION_INFO: encodeURIComponent(JSON.stringify({ info: { J4U: { storeId: "1524" } } })),
    },
    capturedHeaders: {},
    capturedAt: new Date().toISOString(),
    ...overrides,
  };
}

const offersBody = {
  companionGalleryOfferList: [
    {
      offerId: "o1",
      status: "C",
      name: "Already clipped",
      offerPrice: "$1.00",
      offerPgm: "SC",
      category: "Pantry",
    },
  ],
};

describe("token refresh", () => {
  it("parses JWT exp and detects near-expiry", () => {
    const exp = Math.floor(Date.now() / 1000) + 120;
    const token = jwtWithExp(exp);
    expect(decodeJwtExpMs(token)).toBe(exp * 1000);
    expect(decodeJwtExpMs("not-a-jwt")).toBeNull();

    const soon = makeSession({ accessToken: token });
    expect(isAccessTokenNearExpiry(soon)).toBe(true);

    const later = makeSession({ accessToken: jwtWithExp(Math.floor(Date.now() / 1000) + 3600) });
    expect(isAccessTokenNearExpiry(later)).toBe(false);
  });

  it("proactively refreshes with the Okta refresh token before fetchOffers", async () => {
    const expired = jwtWithExp(Math.floor(Date.now() / 1000) - 30);
    const fresh = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    const calls: string[] = [];

    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      calls.push(href);
      if (href.startsWith(ALBERTSONS_TOKEN_ENDPOINT)) {
        expect(init?.method).toBe("POST");
        const body = String(init?.body);
        expect(body).toContain("grant_type=refresh_token");
        expect(body).toContain("refresh_token=refresh-old");
        expect(body).toContain("client_id=");
        return new Response(
          JSON.stringify({
            access_token: fresh,
            refresh_token: "refresh-new",
            expires_in: 3600,
            token_type: "Bearer",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (href.includes("companiongalleryoffer")) {
        const headers = init?.headers as Record<string, string>;
        expect(headers["Authorization"]).toBe("Bearer " + fresh);
        return new Response(JSON.stringify(offersBody), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected " + href, { status: 500 });
    });

    const adapter = new AlbertsonsAdapter({ fetchFn: mockFetch as typeof fetch });
    const result = await adapter.fetchOffers(
      makeSession({
        accessToken: expired,
        refreshToken: "refresh-old",
        cookies: {
          SWY_SHARED_SESSION: encodeURIComponent(JSON.stringify({ accessToken: expired, refreshToken: "refresh-old" })),
        },
      }),
    );
    expect(result.offers).toHaveLength(1);
    expect(result.updatedSession.accessToken).toBe(fresh);
    expect(result.updatedSession.refreshToken).toBe("refresh-new");
    const cookie = decodeJsonCookie(result.updatedSession.cookies["SWY_SHARED_SESSION"]);
    expect(cookie?.["accessToken"]).toBe(fresh);
    expect(cookie?.["refreshToken"]).toBe("refresh-new");
    expect(calls[0]).toContain("/v1/token");
  });

  it("reactively refreshes and retries once after HTTP 401, and persists rotated tokens", async () => {
    const live = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    const refreshed = jwtWithExp(Math.floor(Date.now() / 1000) + 7200);
    let offerCalls = 0;

    const mockFetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.startsWith(ALBERTSONS_TOKEN_ENDPOINT)) {
        return new Response(
          JSON.stringify({ access_token: refreshed, refresh_token: "refresh-rotated", expires_in: 3600 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (href.includes("companiongalleryoffer")) {
        offerCalls++;
        if (offerCalls === 1) return new Response("nope", { status: 401 });
        return new Response(JSON.stringify(offersBody), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clipper-refresh-"));
    const config = resolveConfig({ dataDir: tmpDir });
    const db = new ClipperDatabase(config.dbPath);
    try {
      const session = makeSession({
        accessToken: live,
        refreshToken: "refresh-old",
      });
      saveSession(getSessionPath(config, "default"), session);
      const adapter = new AlbertsonsAdapter({ fetchFn: mockFetch as typeof fetch });
      const result = await clipAccount(config, db, {
        accountName: "default",
        adapterOverride: adapter,
        minDelayMs: 0,
        maxDelayMs: 0,
      });
      expect(result.status).toBe("success");
      expect(offerCalls).toBe(2);
      const saved = loadSession(getSessionPath(config, "default"));
      expect(saved?.accessToken).toBe(refreshed);
      expect(saved?.refreshToken).toBe("refresh-rotated");
      const cookie = decodeJsonCookie(saved?.cookies["SWY_SHARED_SESSION"]);
      expect(cookie?.["accessToken"]).toBe(refreshed);
      expect(cookie?.["refreshToken"]).toBe("refresh-rotated");
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws a clear SessionExpiredError when refresh fails or no refresh path works", async () => {
    const expired = jwtWithExp(Math.floor(Date.now() / 1000) - 10);
    const mockFetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/v1/token")) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      return new Response("expired", { status: 401 });
    });
    const adapter = new AlbertsonsAdapter({ fetchFn: mockFetch as typeof fetch });

    await expect(
      adapter.fetchOffers(
        makeSession({
          accessToken: expired,
          refreshToken: "revoked",
          cookies: {
            SWY_SHARED_SESSION: encodeURIComponent(JSON.stringify({ accessToken: expired })),
          },
        }),
      ),
    ).rejects.toThrow(SessionExpiredError);

    await expect(
      adapter.fetchOffers(
        makeSession({
          accessToken: expired,
          refreshToken: "revoked",
          cookies: {
            SWY_SHARED_SESSION: encodeURIComponent(JSON.stringify({ accessToken: expired })),
          },
        }),
      ),
    ).rejects.toThrow(/Automatic token refresh failed/);

    const noRefresh = new AlbertsonsAdapter({
      fetchFn: (async () => new Response("expired", { status: 401 })) as typeof fetch,
    });
    await expect(
      noRefresh.fetchOffers(
        makeSession({
          accessToken: expired,
          cookies: {
            SWY_SHARED_SESSION: encodeURIComponent(JSON.stringify({ accessToken: expired })),
          },
        }),
      ),
    ).rejects.toThrow(/No refresh token was saved/);
  });

  it("preserves refresh fields on session import without echoing them", async () => {
    const imported = normalizeImportedSession({
      banner: "safeway",
      storeId: "1524",
      cookies: { SWY_SHARED_SESSION: "cookie-secret" },
      refreshToken: "refresh-secret",
      tokenEndpoint: ALBERTSONS_TOKEN_ENDPOINT,
      clientId: "client-abc",
      tokenScope: "openid offline_access",
      tokenExpiresAt: "2026-12-26T20:00:00.000Z",
    });
    expect(imported.session.refreshToken).toBe("refresh-secret");
    expect(imported.session.clientId).toBe("client-abc");
    expect(imported.session.tokenEndpoint).toBe(ALBERTSONS_TOKEN_ENDPOINT);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clipper-import-refresh-"));
    const config = resolveConfig({ dataDir: tmpDir });
    const db = new ClipperDatabase(config.dbPath);
    const started = await startWebServer({ config, db, port: 0, host: "127.0.0.1" });
    try {
      const res = await fetch(started.url + "/api/sessions/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          banner: "safeway",
          storeId: "1524",
          cookies: { SWY_SHARED_SESSION: "cookie-secret" },
          refreshToken: "refresh-secret",
          tokenEndpoint: ALBERTSONS_TOKEN_ENDPOINT,
          clientId: "client-abc",
          tokenScope: "openid offline_access",
          tokenExpiresAt: "2026-12-26T20:00:00.000Z",
        }),
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("refresh-secret");
      expect(text).not.toContain("cookie-secret");
      const saved = loadSession(getSessionPath(config, "default"));
      expect(saved?.refreshToken).toBe("refresh-secret");
      expect(saved?.tokenExpiresAt).toBe("2026-12-26T20:00:00.000Z");

      const status = await fetch(started.url + "/api/status");
      const statusJson = (await status.json()) as {
        accounts: Array<{ name: string; hasRefreshToken?: boolean; tokenExpiresAt?: string | null }>;
      };
      const account = statusJson.accounts.find((a) => a.name === "default");
      expect(account?.hasRefreshToken).toBe(true);
      expect(account?.tokenExpiresAt).toBe("2026-12-26T20:00:00.000Z");
    } finally {
      await started.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
