import { parseDealPricing, normalizeItemKey } from "./parser.js";
import type { ClipperDatabase } from "../db/database.js";
import type { NormalizedOffer } from "../stores/types.js";

interface DemoItemSpec {
  offerId: string;
  brand: string;
  title: string;
  description: string;
  category: string;
  offerType: string;
  offerPriceText: string;
  regularPrice: number;
  clipped: boolean;
  daysLeft: number;
  historyPrices: number[]; // oldest -> newest (current)
}

const DEMO_ITEMS: DemoItemSpec[] = [
  {
    offerId: "demo-1001",
    brand: "Tillamook",
    title: "Tillamook Medium Cheddar Cheese Block 8 oz",
    description: "for U digital coupon. Limit 4. Reg. $4.99",
    category: "Dairy & Eggs",
    offerType: "SC",
    offerPriceText: "$1.99",
    regularPrice: 4.99,
    clipped: true,
    daysLeft: 4,
    historyPrices: [4.49, 3.99, 3.49, 2.99, 3.79, 1.99],
  },
  {
    offerId: "demo-1002",
    brand: "Lucerne",
    title: "Lucerne Large Grade AA Eggs 12 ct",
    description: "Member price with digital coupon. Reg. $4.49",
    category: "Dairy & Eggs",
    offerType: "SC",
    offerPriceText: "$2.29",
    regularPrice: 4.49,
    clipped: true,
    daysLeft: 3,
    historyPrices: [3.99, 3.49, 3.29, 2.99, 2.79, 2.29],
  },
  {
    offerId: "demo-1003",
    brand: "Signature SELECT",
    title: "Signature SELECT Fresh Boneless Chicken Breasts",
    description: "Value Pack, per lb. Reg. $4.99/lb",
    category: "Meat & Seafood",
    offerType: "SC",
    offerPriceText: "$1.97/lb",
    regularPrice: 4.99,
    clipped: true,
    daysLeft: 2,
    historyPrices: [3.99, 3.49, 2.99, 2.49, 2.99, 1.97],
  },
  {
    offerId: "demo-1004",
    brand: "O Organics",
    title: "O Organics Hass Avocados 4 ct Bag",
    description: "USDA Organic Hass Avocados. Reg. $5.99",
    category: "Produce",
    offerType: "PD",
    offerPriceText: "$2.99",
    regularPrice: 5.99,
    clipped: false,
    daysLeft: 5,
    historyPrices: [5.49, 4.99, 3.99, 4.49, 3.49, 2.99],
  },
  {
    offerId: "demo-1005",
    brand: "Peet's Coffee",
    title: "Peet's Major Dickason's Blend Ground Coffee 10.5 oz",
    description: "Save $4.50 with for U digital coupon. Reg. $11.99",
    category: "Beverages",
    offerType: "MF",
    offerPriceText: "$7.49",
    regularPrice: 11.99,
    clipped: true,
    daysLeft: 6,
    historyPrices: [10.99, 9.99, 8.99, 9.49, 7.99, 7.49],
  },
  {
    offerId: "demo-1006",
    brand: "Dave's Killer Bread",
    title: "Dave's Killer Bread 21 Whole Grains & Seeds 27 oz",
    description: "Organic whole grain loaf. Reg. $6.99",
    category: "Bakery & Bread",
    offerType: "SC",
    offerPriceText: "$4.49",
    regularPrice: 6.99,
    clipped: true,
    daysLeft: 4,
    historyPrices: [6.49, 5.99, 5.49, 4.99, 5.29, 4.49],
  },
  {
    offerId: "demo-1007",
    brand: "Chobani",
    title: "Chobani Greek Yogurt 5.3 oz Cup",
    description: "Selected varieties. Reg. $1.79",
    category: "Dairy & Eggs",
    offerType: "MF",
    offerPriceText: "5 for $5",
    regularPrice: 1.79,
    clipped: true,
    daysLeft: 7,
    historyPrices: [1.59, 1.33, 1.25, 1.49, 1.25, 1.0],
  },
  {
    offerId: "demo-1008",
    brand: "Ben & Jerry's",
    title: "Ben & Jerry's Ice Cream Pint 16 oz",
    description: "Buy 1 Get 1 Free with digital coupon. Reg. $6.49",
    category: "Frozen",
    offerType: "SC",
    offerPriceText: "BOGO",
    regularPrice: 6.49,
    clipped: false,
    daysLeft: 3,
    historyPrices: [5.99, 4.99, 4.49, 3.99, 4.49, 3.25],
  },
  {
    offerId: "demo-1009",
    brand: "LaCroix",
    title: "LaCroix Sparkling Water 12-Pack Cans",
    description: "Selected varieties. Reg. $6.99",
    category: "Beverages",
    offerType: "SC",
    offerPriceText: "2 for $7",
    regularPrice: 6.99,
    clipped: true,
    daysLeft: 5,
    historyPrices: [5.99, 4.99, 4.5, 3.99, 4.25, 3.5],
  },
  {
    offerId: "demo-1010",
    brand: "Kettle Brand",
    title: "Kettle Brand Potato Chips 7.5 oz",
    description: "Save $2.00 when you buy 2. Reg. $4.79",
    category: "Snacks",
    offerType: "MF",
    offerPriceText: "$2.49",
    regularPrice: 4.79,
    clipped: true,
    daysLeft: 1,
    historyPrices: [4.29, 3.99, 3.49, 2.99, 3.29, 2.49],
  },
  {
    offerId: "demo-1011",
    brand: "Honeycrisp",
    title: "Washington Honeycrisp Apples",
    description: "Crisp & sweet, per lb. Reg. $3.49/lb",
    category: "Produce",
    offerType: "SC",
    offerPriceText: "$1.47/lb",
    regularPrice: 3.49,
    clipped: true,
    daysLeft: 2,
    historyPrices: [2.99, 2.49, 2.29, 1.99, 2.49, 1.47],
  },
  {
    offerId: "demo-1012",
    brand: "Tide",
    title: "Tide Liquid Laundry Detergent 84 oz",
    description: "Save $3.00 with manufacturer digital coupon. Reg. $13.99",
    category: "Household",
    offerType: "MF",
    offerPriceText: "$9.99",
    regularPrice: 13.99,
    clipped: false,
    daysLeft: 8,
    historyPrices: [12.99, 11.99, 10.99, 11.49, 10.49, 9.99],
  },
];

export function seedDemoDatabase(db: ClipperDatabase): {
  accountName: string;
  offersSeeded: number;
  snapshotsSeeded: number;
} {
  const now = Date.now();
  const account = db.upsertAccount({
    name: "demo-safeway",
    adapter: "albertsons",
    banner: "safeway",
    storeId: "1524",
    lastLoginAt: new Date(now - 2 * 3600_000).toISOString(),
  });

  let snapshotsSeeded = 0;

  for (const item of DEMO_ITEMS) {
    const pricing = parseDealPricing({
      offerPrice: item.offerPriceText,
      title: item.title,
      description: item.description,
      regularPriceHint: item.regularPrice,
    });
    const itemKey = normalizeItemKey(item.brand, item.title);
    const startDate = new Date(now - 2 * 86_400_000).toISOString();
    const endDate = new Date(now + item.daysLeft * 86_400_000).toISOString();

    const offer: NormalizedOffer = {
      offerId: item.offerId,
      storeId: account.store_id,
      banner: account.banner,
      title: item.title,
      description: item.description,
      brand: item.brand,
      category: item.category,
      offerType: item.offerType,
      offerPriceText: item.offerPriceText,
      regularPrice: pricing.regularPrice,
      salePrice: pricing.salePrice ?? item.historyPrices[item.historyPrices.length - 1],
      discountAmount: pricing.discountAmount,
      discountPercent: pricing.discountPercent,
      minQty: pricing.minQty,
      dealScore: pricing.dealScore,
      itemKey,
      startDate,
      endDate,
      clipped: item.clipped,
      imageUrl: null,
      rawJson: JSON.stringify(item),
    };

    db.upsertOffer(account.id, offer, new Date(now).toISOString());

    // Seed multi-week historical price snapshots (1 week apart)
    const weeks = item.historyPrices.length;
    for (let i = 0; i < weeks; i++) {
      const daysAgo = (weeks - 1 - i) * 7;
      const capturedAt = new Date(now - daysAgo * 86_400_000).toISOString();
      const histPrice = item.historyPrices[i];
      const histDiscount = Math.max(0, Math.round((item.regularPrice - histPrice) * 100) / 100);
      const histPct =
        item.regularPrice > 0 ? Math.round((histDiscount / item.regularPrice) * 10000) / 100 : null;

      const added = db.recordPriceSnapshot(
        {
          ...offer,
          salePrice: histPrice,
          discountAmount: histDiscount,
          discountPercent: histPct,
        },
        capturedAt,
      );
      if (added) snapshotsSeeded++;
    }
  }

  // Record two sample clip runs
  const run1 = db.startClipRun(account.id, new Date(now - 7 * 86_400_000).toISOString());
  db.finishClipRun(run1, {
    offersSeen: 118,
    newlyClipped: 42,
    alreadyClipped: 76,
    failed: 0,
    status: "success",
    finishedAt: new Date(now - 7 * 86_400_000 + 28_000).toISOString(),
  });

  const run2 = db.startClipRun(account.id, new Date(now - 3600_000).toISOString());
  db.finishClipRun(run2, {
    offersSeen: DEMO_ITEMS.length,
    newlyClipped: DEMO_ITEMS.filter((i) => i.clipped).length,
    alreadyClipped: 0,
    failed: 0,
    status: "success",
    finishedAt: new Date(now - 3600_000 + 8_400).toISOString(),
  });
  db.updateAccountLastClip(account.id, new Date(now - 3600_000 + 8_400).toISOString());

  return {
    accountName: account.name,
    offersSeeded: DEMO_ITEMS.length,
    snapshotsSeeded,
  };
}
