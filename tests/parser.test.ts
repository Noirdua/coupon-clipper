import { describe, expect, it } from "vitest";
import { normalizeItemKey, parseDealPricing } from "../src/deals/parser.js";

describe("parseDealPricing", () => {
  it("parses direct sale price with regular price hint in description", () => {
    const res = parseDealPricing({
      offerPrice: "$1.99",
      title: "Tillamook Cheddar 8 oz",
      description: "for U digital coupon. Reg. $4.99",
    });
    expect(res.salePrice).toBe(1.99);
    expect(res.regularPrice).toBe(4.99);
    expect(res.discountAmount).toBe(3);
    expect(res.discountPercent).toBe(60.12);
    expect(res.minQty).toBe(1);
    expect(res.dealScore).toBeGreaterThan(60);
  });

  it("parses multi-buy deals like '2 for $5' and '3/$10'", () => {
    const twoForFive = parseDealPricing({
      offerPrice: "2 for $5",
      title: "LaCroix 12 Pack",
      description: "Regularly $4.99",
    });
    expect(twoForFive.minQty).toBe(2);
    expect(twoForFive.salePrice).toBe(2.5);
    expect(twoForFive.regularPrice).toBe(4.99);
    expect(twoForFive.discountPercent).toBe(49.9);

    const threeForTen = parseDealPricing({
      offerPrice: "3/$10",
      title: "Frozen Pizza",
    });
    expect(threeForTen.minQty).toBe(3);
    expect(threeForTen.salePrice).toBe(3.33);
  });

  it("parses per-pound and cent prices", () => {
    const perLb = parseDealPricing({
      offerPrice: "$3.99/lb",
      title: "Boneless Ribeye",
    });
    expect(perLb.salePrice).toBe(3.99);

    const cents = parseDealPricing({
      offerPrice: "88¢/lb",
      title: "Gala Apples",
    });
    expect(cents.salePrice).toBe(0.88);
  });

  it("parses dollar savings and minimum buy quantities", () => {
    const res = parseDealPricing({
      offerPrice: "Save $5.00",
      title: "Tide Pods",
      description: "Save $5.00 when you buy 2. Reg. $12.99",
    });
    expect(res.discountAmount).toBe(5);
    expect(res.minQty).toBe(2);
    expect(res.regularPrice).toBe(12.99);
    expect(res.salePrice).toBe(7.99);
  });

  it("parses BOGO and Buy X Get Y offers", () => {
    const bogo = parseDealPricing({
      offerPrice: "BOGO",
      title: "Ben & Jerry's Ice Cream",
      description: "Buy 1 Get 1 Free. Reg. $6.49",
    });
    expect(bogo.discountPercent).toBe(50);
    expect(bogo.minQty).toBe(2);
    expect(bogo.salePrice).toBe(3.25);

    const b2g1 = parseDealPricing({
      offerPrice: "Buy 2 Get 1 Free",
      title: "Sparkling Water",
    });
    expect(b2g1.discountPercent).toBe(33.33);
    expect(b2g1.minQty).toBe(3);

    const b1g1Half = parseDealPricing({
      offerPrice: "Buy 1 Get 1 50% Off",
      title: "Vitamins",
    });
    expect(b1g1Half.discountPercent).toBe(25);
    expect(b1g1Half.minQty).toBe(2);
  });

  it("parses percent off and spend-threshold coupons", () => {
    const pct = parseDealPricing({
      offerPrice: "25% off",
      title: "Signature SELECT Pasta",
    });
    expect(pct.discountPercent).toBe(25);

    const threshold = parseDealPricing({
      offerPrice: "Save $10 on $50",
      title: "Grocery Purchase",
    });
    expect(threshold.discountAmount).toBe(10);
    expect(threshold.discountPercent).toBe(20);
  });

  it("normalizes item keys stably across promo wording variations", () => {
    const k1 = normalizeItemKey("Tillamook", "Tillamook Medium Cheddar 8 oz $2.00 off");
    const k2 = normalizeItemKey("Tillamook", "Medium Cheddar 8 oz for U digital coupon");
    expect(k1).toBe(k2);
    expect(k1).toBe("tillamook-medium-cheddar-8-oz");
  });
});
