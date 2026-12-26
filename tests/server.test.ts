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
});
