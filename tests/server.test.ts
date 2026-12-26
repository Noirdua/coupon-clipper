import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.js";
import { ClipperDatabase } from "../src/db/database.js";
import { seedDemoDatabase } from "../src/deals/demoData.js";
import { startWebServer } from "../src/web/server.js";

describe("Local Web Dashboard HTTP API", () => {
  it("serves /api/status, /api/deals, /api/items, /api/items/:key/history, and /api/runs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clipper-web-test-"));
    const config = resolveConfig({ dataDir: tmpDir });
    const db = new ClipperDatabase(config.dbPath);
    seedDemoDatabase(db);

    const started = await startWebServer({ config, db, port: 0, host: "127.0.0.1" });
    try {
      const statusRes = await fetch(`${started.url}/api/status`);
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        stats: { totalOffers: number; trackedItems: number };
        categories: string[];
      };
      expect(statusJson.stats.totalOffers).toBeGreaterThanOrEqual(12);
      expect(statusJson.categories.length).toBeGreaterThan(0);

      const dealsRes = await fetch(`${started.url}/api/deals?sortBy=discount_percent&limit=5`);
      expect(dealsRes.status).toBe(200);
      const dealsJson = (await dealsRes.json()) as { deals: Array<{ item_key: string }> };
      expect(dealsJson.deals).toHaveLength(5);

      const itemsRes = await fetch(`${started.url}/api/items`);
      expect(itemsRes.status).toBe(200);
      const itemsJson = (await itemsRes.json()) as { items: Array<{ item_key: string }> };
      expect(itemsJson.items.length).toBeGreaterThan(0);

      const firstKey = itemsJson.items[0].item_key;
      const histRes = await fetch(`${started.url}/api/items/${encodeURIComponent(firstKey)}/history`);
      expect(histRes.status).toBe(200);
      const histJson = (await histRes.json()) as { snapshots: unknown[] };
      expect(histJson.snapshots.length).toBeGreaterThanOrEqual(2);

      const missingHist = await fetch(`${started.url}/api/items/does-not-exist/history`);
      expect(missingHist.status).toBe(404);

      const runsRes = await fetch(`${started.url}/api/runs`);
      expect(runsRes.status).toBe(200);
      const runsJson = (await runsRes.json()) as { runs: unknown[] };
      expect(runsJson.runs.length).toBeGreaterThanOrEqual(2);
    } finally {
      await started.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("imports a valid session upload and lists it without echoing cookies", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clipper-import-test-"));
    const config = resolveConfig({ dataDir: tmpDir });
    const db = new ClipperDatabase(config.dbPath);
    const started = await startWebServer({ config, db, port: 0, host: "127.0.0.1" });
    const secret = "super-secret-cookie-value";
    try {
      const payload = {
        account: "default",
        adapter: "albertsons",
        banner: "safeway",
        storeId: "1524",
        userAgent: "TestAgent/1.0",
        cookies: {
          SWY_SHARED_SESSION: secret,
          SWY_SHARED_SESSION_INFO: "info-cookie",
        },
        capturedHeaders: { "x-swy_api_key": "emjou" },
        capturedAt: "2026-12-26T12:00:00.000Z",
        accessToken: "secret-access-token",
      };

      const res = await fetch(`${started.url}/api/sessions/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(secret);
      expect(text).not.toContain("secret-access-token");
      const json = JSON.parse(text) as {
        ok: boolean;
        account: string;
        banner: string;
        displayName: string;
        storeId: string;
        cookieCount: number;
      };
      expect(json.ok).toBe(true);
      expect(json.account).toBe("default");
      expect(json.banner).toBe("safeway");
      expect(json.displayName).toBe("Safeway");
      expect(json.storeId).toBe("1524");
      expect(json.cookieCount).toBe(2);

      const savedPath = path.join(config.sessionsDir, "default.json");
      expect(fs.existsSync(savedPath)).toBe(true);
      const saved = JSON.parse(fs.readFileSync(savedPath, "utf8")) as { cookies: Record<string, string>; storeId: string };
      expect(saved.storeId).toBe("1524");
      expect(saved.cookies["SWY_SHARED_SESSION"]).toBe(secret);
      if (process.platform !== "win32") {
        expect(fs.statSync(savedPath).mode & 0o777).toBe(0o600);
      }

      expect(db.getAccountByName("default")?.store_id).toBe("1524");

      const overview = await fetch(`${started.url}/api/overview`);
      expect(overview.status).toBe(200);
      const overviewJson = (await overview.json()) as {
        accounts: Array<{ name: string; hasSession: boolean; storeId: string; banner: string }>;
      };
      const account = overviewJson.accounts.find((a) => a.name === "default");
      expect(account?.hasSession).toBe(true);
      expect(account?.storeId).toBe("1524");
      expect(account?.banner).toBe("safeway");

      const wrapped = await fetch(`${started.url}/api/sessions/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: "pi-home", session: { ...payload, account: "default" } }),
      });
      expect(wrapped.status).toBe(200);
      const wrappedJson = (await wrapped.json()) as { account: string };
      expect(wrappedJson.account).toBe("pi-home");
      expect(fs.existsSync(path.join(config.sessionsDir, "pi-home.json"))).toBe(true);
    } finally {
      await started.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid session uploads with HTTP 400", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clipper-import-bad-"));
    const config = resolveConfig({ dataDir: tmpDir });
    const db = new ClipperDatabase(config.dbPath);
    const started = await startWebServer({ config, db, port: 0, host: "127.0.0.1" });
    const valid = {
      banner: "safeway",
      storeId: "1524",
      cookies: { SWY_SHARED_SESSION: "abc" },
    };
    const post = (body: string) =>
      fetch(`${started.url}/api/sessions/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });

    try {
      const invalidJson = await post("{not json");
      expect(invalidJson.status).toBe(400);

      const missingCookies = await post(JSON.stringify({ banner: "safeway", storeId: "1524" }));
      expect(missingCookies.status).toBe(400);

      const missingStore = await post(JSON.stringify({ banner: "safeway", cookies: { a: "b" } }));
      expect(missingStore.status).toBe(400);

      const badBanner = await post(JSON.stringify({ ...valid, banner: "kroger" }));
      expect(badBanner.status).toBe(400);
      const badBannerJson = (await badBanner.json()) as { error: string };
      expect(badBannerJson.error.toLowerCase()).toContain("banner");

      for (const account of ["../etc", "..", "foo/bar", "foo\\bar", "bad name"]) {
        const res = await post(JSON.stringify({ session: valid, account }));
        expect(res.status).toBe(400);
      }

      const sessionsDir = config.sessionsDir;
      if (fs.existsSync(sessionsDir)) {
        expect(fs.readdirSync(sessionsDir)).toEqual([]);
      }
    } finally {
      await started.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

});
