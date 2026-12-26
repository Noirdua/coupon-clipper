import { describe, expect, it } from "vitest";
import { ClipperDatabase } from "../src/db/database.js";
import { seedDemoDatabase } from "../src/deals/demoData.js";
import type { NormalizedOffer } from "../src/stores/types.js";

function makeOffer(overrides: Partial<NormalizedOffer>): NormalizedOffer {
  return {
    offerId: "off-1",
    storeId: "1524",
    banner: "safeway",
    title: "Tillamook Cheddar 8 oz",
    description: "Reg. $4.99",
    brand: "Tillamook",
    category: "Dairy",
    offerType: "SC",
    offerPriceText: "$1.99",
    regularPrice: 4.99,
    salePrice: 1.99,
    discountAmount: 3.0,
    discountPercent: 60.12,
    minQty: 1,
    dealScore: 88,
    itemKey: "tillamook-cheddar-8-oz",
    startDate: "2026-01-01T00:00:00.000Z",
    endDate: "2030-01-01T00:00:00.000Z",
    clipped: false,
    imageUrl: null,
    rawJson: "{}",
    ...overrides,
  };
}

describe("ClipperDatabase", () => {
  it("deduplicates same-day identical price snapshots and tracks multi-date history", () => {
    const db = new ClipperDatabase(":memory:");
    try {
      const acc = db.upsertAccount({
        name: "home",
        adapter: "albertsons",
        banner: "safeway",
        storeId: "1524",
      });

      const w1 = makeOffer({ salePrice: 3.99, discountAmount: 1.0, discountPercent: 20.04 });
      const w2 = makeOffer({ salePrice: 2.99, discountAmount: 2.0, discountPercent: 40.08 });
      const w3 = makeOffer({ salePrice: 1.99, discountAmount: 3.0, discountPercent: 60.12 });

      db.upsertOffer(acc.id, w3, "2026-12-20T10:00:00.000Z");

      // Week 1: same day duplicate should be skipped
      expect(db.recordPriceSnapshot(w1, "2026-12-06T08:00:00.000Z")).toBe(true);
      expect(db.recordPriceSnapshot(w1, "2026-12-06T18:00:00.000Z")).toBe(false);
      // Week 2 & Week 3: distinct dates/prices recorded
      expect(db.recordPriceSnapshot(w2, "2026-12-13T08:00:00.000Z")).toBe(true);
      expect(db.recordPriceSnapshot(w3, "2026-12-20T08:00:00.000Z")).toBe(true);

      const history = db.getPriceHistory("tillamook-cheddar-8-oz");
      expect(history).not.toBeNull();
      expect(history!.snapshots).toHaveLength(3);
      expect(history!.item.all_time_low).toBe(1.99);
      expect(history!.item.all_time_high).toBe(3.99);
      expect(history!.item.average_price).toBe(2.99);
      expect(history!.item.current_price).toBe(1.99);
      expect(history!.item.percent_below_average).toBe(33.44);

      const deals = db.getBiggestDeals({ sortBy: "discount_percent" });
      expect(deals).toHaveLength(1);
      expect(deals[0].is_all_time_low).toBe(true);
    } finally {
      db.close();
    }
  });

  it("ranks biggest deals accurately across sort modes and filters", () => {
    const db = new ClipperDatabase(":memory:");
    try {
      seedDemoDatabase(db);

      const byPct = db.getBiggestDeals({ sortBy: "discount_percent", limit: 5 });
      expect(byPct.length).toBe(5);
      for (let i = 1; i < byPct.length; i++) {
        expect((byPct[i - 1].discount_percent ?? 0) >= (byPct[i].discount_percent ?? 0)).toBe(true);
      }

      const byPrice = db.getBiggestDeals({ sortBy: "sale_price", limit: 5 });
      for (let i = 1; i < byPrice.length; i++) {
        expect((byPrice[i - 1].sale_price ?? 999) <= (byPrice[i].sale_price ?? 999)).toBe(true);
      }

      const dairyOnly = db.getBiggestDeals({ category: "Dairy & Eggs" });
      expect(dairyOnly.length).toBeGreaterThan(0);
      expect(dairyOnly.every((d) => d.category === "Dairy & Eggs")).toBe(true);

      const items = db.listTrackedItems({ minSnapshots: 5 });
      expect(items.length).toBeGreaterThanOrEqual(10);
    } finally {
      db.close();
    }
  });
});
