import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AlbertsonsAdapter,
  ALBERTSONS_BANNERS,
  resolveAlbertsonsBanner,
} from "../src/stores/albertsons.js";
import { RateLimitError, SessionExpiredError, type SessionData } from "../src/stores/types.js";
import { ClipperDatabase } from "../src/db/database.js";
import { clipAccount } from "../src/clipper/runner.js";
import { getSessionPath, resolveConfig } from "../src/config.js";
import { saveSession } from "../src/auth/sessionStore.js";

function makeSession(overrides?: Partial<SessionData>): SessionData {
  const swySession = encodeURIComponent(JSON.stringify({ accessToken: "tok-abc-123" }));
  const swyInfo = encodeURIComponent(JSON.stringify({ info: { J4U: { storeId: "1524" } } }));
  return {
    account: "test-safeway",
    adapter: "albertsons",
    banner: "safeway",
    storeId: "1524",
    accessToken: "tok-abc-123",
    userAgent: "TestAgent/1.0",
    cookies: {
      SWY_SHARED_SESSION: swySession,
      SWY_SHARED_SESSION_INFO: swyInfo,
    },
    capturedHeaders: {
      "x-ibm-client-id": "ibm-id-xyz",
      "x-ibm-client-secret": "ibm-sec-xyz",
    },
    capturedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("AlbertsonsAdapter", () => {
  it("resolves all 19 Albertsons banners and aliases", () => {
    expect(ALBERTSONS_BANNERS.length).toBeGreaterThanOrEqual(19);
    expect(resolveAlbertsonsBanner("safeway").origin).toBe("https://www.safeway.com");
    expect(resolveAlbertsonsBanner("acme").origin).toBe("https://www.acmemarkets.com");
    expect(resolveAlbertsonsBanner("Jewel-Osco").domain).toBe("jewelosco");
    expect(resolveAlbertsonsBanner("carrs").domain).toBe("carrsqc");
    expect(() => resolveAlbertsonsBanner("unknown-store")).toThrow(/Unknown Albertsons banner/);
  });

  it("fetches and normalizes companionGalleryOffer map format and rotates Set-Cookie", async () => {
    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toContain("https://www.safeway.com/abs/pub/xapi/offers/companiongalleryoffer");
      expect(String(url)).toContain("storeId=1524");
      const headers = init?.headers as Record<string, string>;
      expect(headers["Authorization"]).toBe("Bearer tok-abc-123");
      expect(headers["X-SWY_API_KEY"]).toBe("emjou");
      expect(headers["x-ibm-client-id"]).toBe("ibm-id-xyz");

      const resHeaders = new Headers({ "Content-Type": "application/json" });
      resHeaders.append("Set-Cookie", "SWY_ROTATED=fresh-cookie-val; Path=/; Secure");
      return new Response(
        JSON.stringify({
          companionGalleryOffer: {
            "99901": {
              offerId: "99901",
              status: "U",
              name: "Tillamook Cheddar 8 oz",
              description: "Reg. $4.99",
              offerPrice: "$1.99",
              offerPgm: "SC",
              category: "Dairy",
              startDate: "1735689600000",
              endDate: "1893456000000",
            },
          },
        }),
        { status: 200, headers: resHeaders },
      );
    });

    const adapter = new AlbertsonsAdapter({ fetchFn: mockFetch as typeof fetch });
    const result = await adapter.fetchOffers(makeSession());
    expect(result.offers).toHaveLength(1);
    expect(result.offers[0].offerId).toBe("99901");
    expect(result.offers[0].salePrice).toBe(1.99);
    expect(result.offers[0].regularPrice).toBe(4.99);
    expect(result.offers[0].clipped).toBe(false);
    expect(result.updatedSession.cookies["SWY_ROTATED"]).toBe("fresh-cookie-val");
  });

  it("also supports companionGalleryOfferList array format", async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          companionGalleryOfferList: [
            {
              offerId: "77701",
              status: "C",
              name: "Chobani Greek Yogurt",
              offerPrice: "5 for $5",
              offerPgm: "MF",
              categoryType: "Dairy",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const adapter = new AlbertsonsAdapter({ fetchFn: mockFetch as typeof fetch });
    const result = await adapter.fetchOffers(makeSession());
    expect(result.offers).toHaveLength(1);
    expect(result.offers[0].clipped).toBe(true);
    expect(result.offers[0].salePrice).toBe(1);
    expect(result.offers[0].minQty).toBe(5);
  });

  it("clips offers with C + L payload and verifies status === 1", async () => {
    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://www.safeway.com/abs/pub/web/j4u/api/offers/clip?storeId=1524");
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({
        items: [
          { clipType: "C", itemId: "99901", itemType: "SC" },
          { clipType: "L", itemId: "99901", itemType: "SC" },
        ],
      });
      return new Response(
        JSON.stringify({
          items: [
            { clipType: "C", itemId: "99901", itemType: "SC", status: 1, clipId: "c1", checked: true },
            { clipType: "L", itemId: "99901", itemType: "SC", status: 1, clipId: "c2", checked: true },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const adapter = new AlbertsonsAdapter({ fetchFn: mockFetch as typeof fetch });
    const sess = makeSession();
    const res = await adapter.clipOffer(sess, {
      offerId: "99901",
      storeId: "1524",
      banner: "safeway",
      title: "Tillamook",
      description: "",
      brand: "Tillamook",
      category: "Dairy",
      offerType: "SC",
      offerPriceText: "$1.99",
      regularPrice: 4.99,
      salePrice: 1.99,
      discountAmount: 3,
      discountPercent: 60.12,
      minQty: 1,
      dealScore: 80,
      itemKey: "tillamook",
      startDate: null,
      endDate: null,
      clipped: false,
      imageUrl: null,
      rawJson: "{}",
    });
    expect(res.clipped).toBe(true);
    expect(res.clipId).toBe("c1");
  });

  it("throws SessionExpiredError on 401/403 and RateLimitError on 429", async () => {
    const expiredAdapter = new AlbertsonsAdapter({
      fetchFn: (async () => new Response("Unauthorized", { status: 401 })) as typeof fetch,
    });
    await expect(expiredAdapter.fetchOffers(makeSession())).rejects.toThrow(SessionExpiredError);

    const rateLimitAdapter = new AlbertsonsAdapter({
      fetchFn: (async () =>
        new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "2" },
        })) as typeof fetch,
    });
    await expect(rateLimitAdapter.fetchOffers(makeSession())).rejects.toThrow(RateLimitError);
  });

  it("retries 429 during clipAccount runner and records clip_runs + price_snapshots", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clipper-test-"));
    const config = resolveConfig({ dataDir: tmpDir });
    const db = new ClipperDatabase(config.dbPath);

    try {
      const sess = makeSession({ account: "runner-acct" });
      saveSession(getSessionPath(config, "runner-acct"), sess);

      let clipCalls = 0;
      const mockFetch = vi.fn(async (url: string | URL) => {
        if (String(url).includes("companiongalleryoffer")) {
          return new Response(
            JSON.stringify({
              companionGalleryOfferList: [
                {
                  offerId: "o1",
                  status: "U",
                  name: "Lucerne Eggs 12ct",
                  description: "Reg. $4.49",
                  offerPrice: "$2.29",
                  offerPgm: "SC",
                  category: "Dairy",
                },
                {
                  offerId: "o2",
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
        clipCalls++;
        if (clipCalls === 1) {
          return new Response("Slow down", { status: 429, headers: { "Retry-After": "0.01" } });
        }
        return new Response(
          JSON.stringify({
            items: [
              { clipType: "C", itemId: "o1", itemType: "SC", status: 1, clipId: "99", checked: true },
              { clipType: "L", itemId: "o1", itemType: "SC", status: 1, clipId: "100", checked: true },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });

      const adapter = new AlbertsonsAdapter({ fetchFn: mockFetch as typeof fetch });
      const res = await clipAccount(config, db, {
        accountName: "runner-acct",
        adapterOverride: adapter,
        minDelayMs: 0,
        maxDelayMs: 0,
      });

      expect(res.status).toBe("success");
      expect(res.offersSeen).toBe(2);
      expect(res.newlyClipped).toBe(1);
      expect(res.alreadyClipped).toBe(1);
      expect(res.failed).toBe(0);
      expect(res.snapshotsRecorded).toBe(2);
      expect(clipCalls).toBe(2);
      expect(db.listClipRuns(5)).toHaveLength(1);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
