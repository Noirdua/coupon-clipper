import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/config.js";
import { ClipperDatabase } from "../src/db/database.js";
import { startWebServer } from "../src/web/server.js";
import type { NormalizedOffer } from "../src/stores/types.js";

function sessionPayload(account: string) {
  return {
    account,
    adapter: "albertsons",
    banner: "safeway",
    storeId: "1524",
    userAgent: "TestAgent/1.0",
    cookies: { SWY_SHARED_SESSION: "cookie-" + account },
    capturedHeaders: {},
    capturedAt: "2026-12-26T12:00:00.000Z",
  };
}

function makeOffer(offerId: string, title: string): NormalizedOffer {
  return {
    offerId,
    storeId: "1524",
    banner: "safeway",
    title,
    description: "Reg. $4.99",
    brand: "Test",
    category: "Dairy",
    offerType: "SC",
    offerPriceText: "$1.99",
    regularPrice: 4.99,
    salePrice: 1.99,
    discountAmount: 3,
    discountPercent: 60,
    minQty: 1,
    dealScore: 80,
    itemKey: offerId,
    startDate: "2026-01-01T00:00:00.000Z",
    endDate: "2030-01-01T00:00:00.000Z",
    clipped: false,
    imageUrl: null,
    rawJson: "{}",
  };
}

async function withServer(fn: (ctx: {
  url: string;
  config: ReturnType<typeof resolveConfig>;
  db: ClipperDatabase;
}) => Promise<void>) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clipper-multi-"));
  const config = resolveConfig({ dataDir: tmpDir });
  const db = new ClipperDatabase(config.dbPath);
  const started = await startWebServer({ config, db, port: 0, host: "127.0.0.1" });
  try {
    await fn({ url: started.url, config, db });
  } finally {
    await started.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function importSession(url: string, body: unknown) {
  return fetch(url + "/api/sessions/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("multi-account support", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uploads default.json under a custom account name without overwriting default", async () => {
    await withServer(async ({ url, config, db }) => {
      const first = await importSession(url, sessionPayload("default"));
      expect(first.status).toBe(200);

      const second = await importSession(url, {
        session: sessionPayload("default"),
        account: "mom",
      });
      expect(second.status).toBe(200);
      const secondJson = (await second.json()) as { account: string };
      expect(secondJson.account).toBe("mom");

      const defaultPath = path.join(config.sessionsDir, "default.json");
      const momPath = path.join(config.sessionsDir, "mom.json");
      expect(fs.existsSync(defaultPath)).toBe(true);
      expect(fs.existsSync(momPath)).toBe(true);
      const defaultSession = JSON.parse(fs.readFileSync(defaultPath, "utf8")) as { account: string };
      const momSession = JSON.parse(fs.readFileSync(momPath, "utf8")) as { account: string };
      expect(defaultSession.account).toBe("default");
      expect(momSession.account).toBe("mom");
      expect(db.getAccountByName("default")).not.toBeNull();
      expect(db.getAccountByName("mom")).not.toBeNull();

      const status = (await (await fetch(url + "/api/status")).json()) as {
        accounts: Array<{ name: string; activeOffers: number; clippedOffers: number }>;
      };
      expect(status.accounts.map((a) => a.name).sort()).toEqual(["default", "mom"]);
      expect(status.accounts.every((a) => typeof a.activeOffers === "number" && typeof a.clippedOffers === "number")).toBe(true);
    });
  });

  it("filters GET /api/deals by account and includes account_name", async () => {
    await withServer(async ({ url, db }) => {
      const home = db.upsertAccount({ name: "default", adapter: "albertsons", banner: "safeway", storeId: "1" });
      const mom = db.upsertAccount({ name: "mom", adapter: "albertsons", banner: "safeway", storeId: "2" });
      db.upsertOffer(home.id, makeOffer("home-offer", "Home deal"));
      db.upsertOffer(mom.id, makeOffer("mom-offer", "Mom deal"));

      const all = (await (await fetch(url + "/api/deals?limit=20")).json()) as {
        deals: Array<{ offer_id: string; account_name: string }>;
      };
      expect(all.deals.map((d) => d.account_name).sort()).toEqual(["default", "mom"]);

      const filtered = (await (await fetch(url + "/api/deals?account=mom&limit=20")).json()) as {
        deals: Array<{ offer_id: string; account_name: string }>;
      };
      expect(filtered.deals).toHaveLength(1);
      expect(filtered.deals[0].offer_id).toBe("mom-offer");
      expect(filtered.deals[0].account_name).toBe("mom");
    });
  });

  it("renames an account while preserving the session file and linked offers and runs", async () => {
    await withServer(async ({ url, config, db }) => {
      expect((await importSession(url, { session: sessionPayload("default"), account: "mom" })).status).toBe(200);
      expect((await importSession(url, sessionPayload("default"))).status).toBe(200);
      const mom = db.getAccountByName("mom")!;
      db.upsertOffer(mom.id, makeOffer("mom-offer", "Mom deal"));
      const runId = db.startClipRun(mom.id);
      db.finishClipRun(runId, {
        offersSeen: 1,
        newlyClipped: 1,
        alreadyClipped: 0,
        failed: 0,
        status: "success",
      });

      const invalid = await fetch(url + "/api/accounts/mom/rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newName: "../bad" }),
      });
      expect(invalid.status).toBe(400);

      const duplicate = await fetch(url + "/api/accounts/mom/rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newName: "default" }),
      });
      expect(duplicate.status).toBe(409);

      const renamed = await fetch(url + "/api/accounts/mom/rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newName: "audrion-safeway" }),
      });
      expect(renamed.status).toBe(200);

      expect(fs.existsSync(path.join(config.sessionsDir, "mom.json"))).toBe(false);
      const nextPath = path.join(config.sessionsDir, "audrion-safeway.json");
      expect(fs.existsSync(nextPath)).toBe(true);
      const saved = JSON.parse(fs.readFileSync(nextPath, "utf8")) as { account: string };
      expect(saved.account).toBe("audrion-safeway");
      expect(fs.existsSync(path.join(config.sessionsDir, "default.json"))).toBe(true);

      const renamedAccount = db.getAccountByName("audrion-safeway");
      expect(renamedAccount?.id).toBe(mom.id);
      expect(db.getAccountByName("mom")).toBeNull();
      const deals = db.getBiggestDeals({ account: "audrion-safeway" });
      expect(deals).toHaveLength(1);
      expect(deals[0].account_id).toBe(mom.id);
      const runs = db.listClipRuns(10).filter((r) => r.account_name === "audrion-safeway");
      expect(runs).toHaveLength(1);
    });
  });

  it("deletes an account, its session file, offers, and clip runs while keeping price snapshots", async () => {
    await withServer(async ({ url, config, db }) => {
      expect((await importSession(url, { session: sessionPayload("default"), account: "mom" })).status).toBe(200);
      expect((await importSession(url, sessionPayload("default"))).status).toBe(200);
      const mom = db.getAccountByName("mom")!;
      const offer = makeOffer("mom-offer", "Mom deal");
      db.upsertOffer(mom.id, offer);
      db.recordPriceSnapshot(offer, "2026-12-20T08:00:00.000Z");
      const runId = db.startClipRun(mom.id);
      db.finishClipRun(runId, {
        offersSeen: 1,
        newlyClipped: 0,
        alreadyClipped: 0,
        failed: 0,
        status: "success",
      });
      const snapshotsBefore = db.getOverviewStats().totalSnapshots;
      expect(snapshotsBefore).toBeGreaterThan(0);

      const bad = await fetch(url + "/api/accounts/" + encodeURIComponent("../x"), { method: "DELETE" });
      expect(bad.status).toBe(400);

      const deleted = await fetch(url + "/api/accounts/mom", { method: "DELETE" });
      expect(deleted.status).toBe(200);
      expect(fs.existsSync(path.join(config.sessionsDir, "mom.json"))).toBe(false);
      expect(fs.existsSync(path.join(config.sessionsDir, "default.json"))).toBe(true);
      expect(db.getAccountByName("mom")).toBeNull();
      expect(db.getAccountByName("default")).not.toBeNull();
      expect(db.getBiggestDeals({ account: "mom" })).toHaveLength(0);
      expect(db.listClipRuns(10).some((r) => r.account_name === "mom")).toBe(false);
      expect(db.getOverviewStats().totalSnapshots).toBe(snapshotsBefore);
    });
  });

  it("clips one account or every saved account via POST /api/clip", async () => {
    await withServer(async ({ url, db }) => {
      expect((await importSession(url, sessionPayload("default"))).status).toBe(200);
      expect((await importSession(url, { session: sessionPayload("default"), account: "mom" })).status).toBe(200);

      const originalFetch = globalThis.fetch;
      const storeCalls: string[] = [];
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (target.includes("companiongalleryoffer") || target.includes("/offers/clip")) {
          storeCalls.push(target);
          if (target.includes("companiongalleryoffer")) {
            return new Response(
              JSON.stringify({
                companionGalleryOfferList: [
                  {
                    offerId: "o1",
                    status: "C",
                    name: "Already Clipped Item",
                    offerPrice: "$1.00",
                    offerPgm: "SC",
                    category: "Pantry",
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) {
          return originalFetch(input, init);
        }
        storeCalls.push(target);
        return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
      });

      const waitForJob = async () => {
        for (let i = 0; i < 40; i++) {
          const status = (await originalFetch(url + "/api/status")).json() as Promise<{
            activeJob: { running: boolean; results?: Array<{ accountName: string }> } | null;
          }>;
          const json = await status;
          if (json.activeJob && !json.activeJob.running) return json.activeJob;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error("clip job did not finish");
      };

      const one = await originalFetch(url + "/api/clip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: "mom" }),
      });
      expect(one.status).toBe(202);
      const oneJob = await waitForJob();
      expect(oneJob.results?.map((r) => r.accountName)).toEqual(["mom"]);

      const all = await originalFetch(url + "/api/clip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(all.status).toBe(202);
      const allJob = await waitForJob();
      expect(allJob.results?.map((r) => r.accountName).sort()).toEqual(["default", "mom"]);
      expect(db.listClipRuns(20).length).toBeGreaterThanOrEqual(3);
      expect(storeCalls.length).toBeGreaterThan(0);
    });
  });
});
