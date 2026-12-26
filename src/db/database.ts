import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NormalizedOffer } from "../stores/types.js";

export interface AccountRecord {
  id: number;
  name: string;
  adapter: string;
  banner: string;
  store_id: string;
  created_at: string;
  last_login_at: string | null;
  last_clip_at: string | null;
}

export interface OfferRecord {
  offer_id: string;
  account_id: number;
  banner: string;
  title: string;
  description: string;
  brand: string;
  category: string;
  offer_type: string;
  offer_price_text: string;
  sale_price: number | null;
  regular_price: number | null;
  discount_amount: number | null;
  discount_percent: number | null;
  min_qty: number;
  deal_score: number;
  item_key: string;
  start_date: string | null;
  end_date: string | null;
  clipped: number;
  clipped_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  image_url: string | null;
}

export interface RankedDeal extends OfferRecord {
  account_name?: string;
  clippedBool: boolean;
  min_historical_price: number | null;
  avg_historical_price: number | null;
  snapshot_count: number;
  is_all_time_low: boolean;
  percent_below_avg: number | null;
}

export interface PriceSnapshotRecord {
  id: number;
  item_key: string;
  normalized_name: string;
  brand: string;
  category: string;
  banner: string;
  store_id: string;
  offer_id: string;
  price: number | null;
  regular_price: number | null;
  discount_amount: number | null;
  discount_percent: number | null;
  captured_at: string;
}

export interface TrackedItemSummary {
  item_key: string;
  normalized_name: string;
  brand: string;
  category: string;
  banner: string;
  snapshot_count: number;
  all_time_low: number | null;
  all_time_high: number | null;
  average_price: number | null;
  current_price: number | null;
  percent_below_average: number | null;
  last_captured_at: string;
}

export interface PriceHistoryDetail {
  item: TrackedItemSummary;
  snapshots: PriceSnapshotRecord[];
}

export interface ClipRunRecord {
  id: number;
  account_id: number;
  account_name?: string;
  banner?: string;
  started_at: string;
  finished_at: string | null;
  offers_seen: number;
  newly_clipped: number;
  already_clipped: number;
  failed: number;
  status: string;
  error_message: string | null;
}

export type DealSortBy =
  | "deal_score"
  | "discount_percent"
  | "discount_amount"
  | "sale_price"
  | "expiring_soon";

export interface BiggestDealsQuery {
  sortBy?: DealSortBy;
  category?: string;
  search?: string;
  banner?: string;
  account?: string;
  onlyActive?: boolean;
  clippedFilter?: "all" | "clipped" | "unclipped";
  limit?: number;
}

export interface TrackedItemsQuery {
  search?: string;
  category?: string;
  minSnapshots?: number;
  limit?: number;
}

export interface OverviewStats {
  totalAccounts: number;
  activeOffers: number;
  totalOffers: number;
  clippedOffers: number;
  unclippedOffers: number;
  trackedItems: number;
  totalSnapshots: number;
  totalRuns: number;
  lastRun: ClipRunRecord | null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export class ClipperDatabase {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        adapter TEXT NOT NULL,
        banner TEXT NOT NULL,
        store_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_login_at TEXT,
        last_clip_at TEXT
      );

      CREATE TABLE IF NOT EXISTS offers (
        offer_id TEXT NOT NULL,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        banner TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        brand TEXT NOT NULL,
        category TEXT NOT NULL,
        offer_type TEXT NOT NULL,
        offer_price_text TEXT NOT NULL,
        sale_price REAL,
        regular_price REAL,
        discount_amount REAL,
        discount_percent REAL,
        min_qty INTEGER NOT NULL DEFAULT 1,
        deal_score INTEGER NOT NULL DEFAULT 0,
        item_key TEXT NOT NULL,
        start_date TEXT,
        end_date TEXT,
        clipped INTEGER NOT NULL DEFAULT 0,
        clipped_at TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        image_url TEXT,
        PRIMARY KEY (offer_id, account_id)
      );

      CREATE INDEX IF NOT EXISTS idx_offers_item_key ON offers(item_key);
      CREATE INDEX IF NOT EXISTS idx_offers_category ON offers(category);
      CREATE INDEX IF NOT EXISTS idx_offers_end_date ON offers(end_date);
      CREATE INDEX IF NOT EXISTS idx_offers_deal_score ON offers(deal_score DESC);

      CREATE TABLE IF NOT EXISTS price_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_key TEXT NOT NULL,
        normalized_name TEXT NOT NULL,
        brand TEXT NOT NULL,
        category TEXT NOT NULL,
        banner TEXT NOT NULL,
        store_id TEXT NOT NULL,
        offer_id TEXT NOT NULL,
        price REAL,
        regular_price REAL,
        discount_amount REAL,
        discount_percent REAL,
        captured_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_snapshots_item_key ON price_snapshots(item_key, captured_at);
      CREATE INDEX IF NOT EXISTS idx_snapshots_captured_at ON price_snapshots(captured_at);

      CREATE TABLE IF NOT EXISTS clip_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        offers_seen INTEGER NOT NULL DEFAULT 0,
        newly_clipped INTEGER NOT NULL DEFAULT 0,
        already_clipped INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        error_message TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_clip_runs_started ON clip_runs(started_at DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  upsertAccount(input: {
    name: string;
    adapter: string;
    banner: string;
    storeId: string;
    lastLoginAt?: string;
  }): AccountRecord {
    const now = new Date().toISOString();
    const existing = this.getAccountByName(input.name);
    if (existing) {
      this.db
        .prepare(
          `UPDATE accounts
           SET adapter = ?, banner = ?, store_id = ?, last_login_at = COALESCE(?, last_login_at)
           WHERE id = ?`,
        )
        .run(input.adapter, input.banner, input.storeId, input.lastLoginAt ?? null, existing.id);
      return this.getAccountByName(input.name)!;
    }
    this.db
      .prepare(
        `INSERT INTO accounts (name, adapter, banner, store_id, created_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.name, input.adapter, input.banner, input.storeId, now, input.lastLoginAt ?? now);
    return this.getAccountByName(input.name)!;
  }


  getAccountOfferStats(): Array<{
    account_id: number;
    name: string;
    active_offers: number;
    clipped_offers: number;
    last_run_status: string | null;
    last_run_at: string | null;
  }> {
    const now = new Date().toISOString();
    return this.db
      .prepare(
        `SELECT
           a.id AS account_id,
           a.name AS name,
           COALESCE(SUM(CASE WHEN o.offer_id IS NOT NULL AND (o.end_date IS NULL OR o.end_date >= ?) THEN 1 ELSE 0 END), 0) AS active_offers,
           COALESCE(SUM(CASE WHEN o.clipped = 1 THEN 1 ELSE 0 END), 0) AS clipped_offers,
           (SELECT r.status FROM clip_runs r WHERE r.account_id = a.id ORDER BY r.started_at DESC, r.id DESC LIMIT 1) AS last_run_status,
           (SELECT r.started_at FROM clip_runs r WHERE r.account_id = a.id ORDER BY r.started_at DESC, r.id DESC LIMIT 1) AS last_run_at
         FROM accounts a
         LEFT JOIN offers o ON o.account_id = a.id
         GROUP BY a.id
         ORDER BY a.name ASC`,
      )
      .all(now) as unknown as Array<{
      account_id: number;
      name: string;
      active_offers: number;
      clipped_offers: number;
      last_run_status: string | null;
      last_run_at: string | null;
    }>;
  }

  renameAccount(oldName: string, newName: string): AccountRecord | null {
    const existing = this.findAccountByNameInsensitive(oldName);
    if (!existing) return null;
    this.db.prepare("UPDATE accounts SET name = ? WHERE id = ?").run(newName, existing.id);
    return this.getAccountByName(newName);
  }

  deleteAccount(name: string): boolean {
    const existing = this.findAccountByNameInsensitive(name);
    if (!existing) return false;
    this.db.prepare("DELETE FROM accounts WHERE id = ?").run(existing.id);
    return true;
  }

  findAccountByNameInsensitive(name: string): AccountRecord | null {
    const row = this.db.prepare("SELECT * FROM accounts WHERE LOWER(name) = LOWER(?)").get(name) as
      | AccountRecord
      | undefined;
    return row ?? null;
  }

  getAccountByName(name: string): AccountRecord | null {
    const row = this.db.prepare("SELECT * FROM accounts WHERE name = ?").get(name) as
      | AccountRecord
      | undefined;
    return row ?? null;
  }

  listAccounts(): AccountRecord[] {
    return this.db.prepare("SELECT * FROM accounts ORDER BY name ASC").all() as unknown as AccountRecord[];
  }

  updateAccountLastClip(accountId: number, timestamp: string): void {
    this.db.prepare("UPDATE accounts SET last_clip_at = ? WHERE id = ?").run(timestamp, accountId);
  }

  upsertOffer(accountId: number, offer: NormalizedOffer, seenAt = new Date().toISOString()): void {
    const clippedInt = offer.clipped ? 1 : 0;
    const clippedAt = offer.clipped ? seenAt : null;

    this.db
      .prepare(
        `INSERT INTO offers (
          offer_id, account_id, banner, title, description, brand, category, offer_type,
          offer_price_text, sale_price, regular_price, discount_amount, discount_percent,
          min_qty, deal_score, item_key, start_date, end_date, clipped, clipped_at,
          first_seen_at, last_seen_at, image_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(offer_id, account_id) DO UPDATE SET
          banner = excluded.banner,
          title = excluded.title,
          description = excluded.description,
          brand = excluded.brand,
          category = excluded.category,
          offer_type = excluded.offer_type,
          offer_price_text = excluded.offer_price_text,
          sale_price = excluded.sale_price,
          regular_price = excluded.regular_price,
          discount_amount = excluded.discount_amount,
          discount_percent = excluded.discount_percent,
          min_qty = excluded.min_qty,
          deal_score = excluded.deal_score,
          item_key = excluded.item_key,
          start_date = excluded.start_date,
          end_date = excluded.end_date,
          clipped = MAX(offers.clipped, excluded.clipped),
          clipped_at = COALESCE(offers.clipped_at, excluded.clipped_at),
          last_seen_at = excluded.last_seen_at,
          image_url = COALESCE(excluded.image_url, offers.image_url)`,
      )
      .run(
        offer.offerId,
        accountId,
        offer.banner,
        offer.title,
        offer.description,
        offer.brand,
        offer.category,
        offer.offerType,
        offer.offerPriceText,
        offer.salePrice,
        offer.regularPrice,
        offer.discountAmount,
        offer.discountPercent,
        offer.minQty,
        offer.dealScore,
        offer.itemKey,
        offer.startDate,
        offer.endDate,
        clippedInt,
        clippedAt,
        seenAt,
        seenAt,
        offer.imageUrl,
      );
  }

  markOfferClipped(accountId: number, offerId: string, clippedAt = new Date().toISOString()): void {
    this.db
      .prepare(
        `UPDATE offers
         SET clipped = 1, clipped_at = COALESCE(clipped_at, ?), last_seen_at = ?
         WHERE account_id = ? AND offer_id = ?`,
      )
      .run(clippedAt, clippedAt, accountId, offerId);
  }

  /**
   * Records a price snapshot if the offer has numeric pricing/savings AND either
   * no snapshot exists for the same calendar day with the exact same price/discount values.
   */
  recordPriceSnapshot(offer: NormalizedOffer, capturedAt = new Date().toISOString()): boolean {
    if (
      offer.salePrice === null &&
      offer.regularPrice === null &&
      offer.discountAmount === null &&
      offer.discountPercent === null
    ) {
      return false;
    }

    const dayPrefix = capturedAt.slice(0, 10);
    const existing = this.db
      .prepare(
        `SELECT id FROM price_snapshots
         WHERE item_key = ?
           AND banner = ?
           AND store_id = ?
           AND substr(captured_at, 1, 10) = ?
           AND COALESCE(price, -1) = COALESCE(?, -1)
           AND COALESCE(regular_price, -1) = COALESCE(?, -1)
           AND COALESCE(discount_amount, -1) = COALESCE(?, -1)
           AND COALESCE(discount_percent, -1) = COALESCE(?, -1)
         LIMIT 1`,
      )
      .get(
        offer.itemKey,
        offer.banner,
        offer.storeId,
        dayPrefix,
        offer.salePrice,
        offer.regularPrice,
        offer.discountAmount,
        offer.discountPercent,
      );

    if (existing) return false;

    this.db
      .prepare(
        `INSERT INTO price_snapshots (
          item_key, normalized_name, brand, category, banner, store_id, offer_id,
          price, regular_price, discount_amount, discount_percent, captured_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        offer.itemKey,
        offer.title,
        offer.brand,
        offer.category,
        offer.banner,
        offer.storeId,
        offer.offerId,
        offer.salePrice,
        offer.regularPrice,
        offer.discountAmount,
        offer.discountPercent,
        capturedAt,
      );
    return true;
  }

  startClipRun(accountId: number, startedAt = new Date().toISOString()): number {
    const res = this.db
      .prepare(
        `INSERT INTO clip_runs (account_id, started_at, status)
         VALUES (?, ?, 'running')`,
      )
      .run(accountId, startedAt);
    return Number(res.lastInsertRowid);
  }

  finishClipRun(
    runId: number,
    result: {
      offersSeen: number;
      newlyClipped: number;
      alreadyClipped: number;
      failed: number;
      status: "success" | "partial" | "dry-run" | "expired" | "error";
      errorMessage?: string | null;
      finishedAt?: string;
    },
  ): void {
    const finishedAt = result.finishedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE clip_runs
         SET finished_at = ?,
             offers_seen = ?,
             newly_clipped = ?,
             already_clipped = ?,
             failed = ?,
             status = ?,
             error_message = ?
         WHERE id = ?`,
      )
      .run(
        finishedAt,
        result.offersSeen,
        result.newlyClipped,
        result.alreadyClipped,
        result.failed,
        result.status,
        result.errorMessage ?? null,
        runId,
      );
  }

  listClipRuns(limit = 25): ClipRunRecord[] {
    return this.db
      .prepare(
        `SELECT r.*, a.name AS account_name, a.banner AS banner
         FROM clip_runs r
         JOIN accounts a ON a.id = r.account_id
         ORDER BY r.started_at DESC, r.id DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as ClipRunRecord[];
  }

  listCategories(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT category FROM offers WHERE category != '' ORDER BY category ASC")
      .all() as Array<{ category: string }>;
    return rows.map((r) => r.category);
  }

  getBiggestDeals(query: BiggestDealsQuery = {}): RankedDeal[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (query.onlyActive !== false) {
      const now = new Date().toISOString();
      conditions.push("(o.end_date IS NULL OR o.end_date >= ?)");
      params.push(now);
    }

    if (query.category && query.category !== "all") {
      conditions.push("LOWER(o.category) = LOWER(?)");
      params.push(query.category);
    }

    if (query.banner && query.banner !== "all") {
      conditions.push("LOWER(o.banner) = LOWER(?)");
      params.push(query.banner);
    }

    if (query.account && query.account !== "all") {
      conditions.push("LOWER(a.name) = LOWER(?)");
      params.push(query.account);
    }

    if (query.clippedFilter === "clipped") {
      conditions.push("o.clipped = 1");
    } else if (query.clippedFilter === "unclipped") {
      conditions.push("o.clipped = 0");
    }

    if (query.search && query.search.trim()) {
      const pattern = `%${query.search.trim().toLowerCase()}%`;
      conditions.push(
        "(LOWER(o.title) LIKE ? OR LOWER(o.description) LIKE ? OR LOWER(o.brand) LIKE ? OR LOWER(o.category) LIKE ?)",
      );
      params.push(pattern, pattern, pattern, pattern);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    let orderClause = "o.deal_score DESC, COALESCE(o.discount_percent, 0) DESC, COALESCE(o.discount_amount, 0) DESC";
    switch (query.sortBy) {
      case "discount_percent":
        orderClause = "(o.discount_percent IS NULL) ASC, o.discount_percent DESC, o.deal_score DESC";
        break;
      case "discount_amount":
        orderClause = "(o.discount_amount IS NULL) ASC, o.discount_amount DESC, o.deal_score DESC";
        break;
      case "sale_price":
        orderClause = "(o.sale_price IS NULL) ASC, o.sale_price ASC, o.deal_score DESC";
        break;
      case "expiring_soon":
        orderClause = "(o.end_date IS NULL) ASC, o.end_date ASC, o.deal_score DESC";
        break;
      case "deal_score":
      default:
        break;
    }

    const limit = Math.max(1, Math.min(500, query.limit ?? 100));
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT
           o.*,
           a.name AS account_name,
           ps.min_price AS min_historical_price,
           ps.avg_price AS avg_historical_price,
           COALESCE(ps.snap_count, 0) AS snapshot_count
         FROM offers o
         JOIN accounts a ON a.id = o.account_id
         LEFT JOIN (
           SELECT
             item_key,
             MIN(price) AS min_price,
             AVG(price) AS avg_price,
             COUNT(*) AS snap_count
           FROM price_snapshots
           WHERE price IS NOT NULL
           GROUP BY item_key
         ) ps ON ps.item_key = o.item_key
         ${whereClause}
         ORDER BY ${orderClause}
         LIMIT ?`,
      )
      .all(...params) as unknown as Array<
      OfferRecord & {
        min_historical_price: number | null;
        avg_historical_price: number | null;
        snapshot_count: number;
      }
    >;

    return rows.map((row) => {
      const avgPrice = row.avg_historical_price !== null ? round2(row.avg_historical_price) : null;
      const minPrice = row.min_historical_price !== null ? round2(row.min_historical_price) : null;
      let percentBelowAvg: number | null = null;
      let isAllTimeLow = false;

      if (row.sale_price !== null && avgPrice !== null && avgPrice > 0 && row.snapshot_count >= 2) {
        percentBelowAvg = round2(((avgPrice - row.sale_price) / avgPrice) * 100);
        isAllTimeLow = minPrice !== null && row.sale_price <= minPrice + 0.001 && row.sale_price < avgPrice;
      }

      return {
        ...row,
        clippedBool: row.clipped === 1,
        avg_historical_price: avgPrice,
        min_historical_price: minPrice,
        is_all_time_low: isAllTimeLow,
        percent_below_avg: percentBelowAvg,
      };
    });
  }

  listTrackedItems(query: TrackedItemsQuery = {}): TrackedItemSummary[] {
    const conditions: string[] = ["price IS NOT NULL"];
    const params: Array<string | number> = [];

    if (query.category && query.category !== "all") {
      conditions.push("LOWER(category) = LOWER(?)");
      params.push(query.category);
    }

    if (query.search && query.search.trim()) {
      const pattern = `%${query.search.trim().toLowerCase()}%`;
      conditions.push("(LOWER(normalized_name) LIKE ? OR LOWER(brand) LIKE ? OR LOWER(item_key) LIKE ?)");
      params.push(pattern, pattern, pattern);
    }

    const minSnapshots = Math.max(1, query.minSnapshots ?? 1);
    const limit = Math.max(1, Math.min(500, query.limit ?? 100));

    const sql = `
      SELECT
        ps.item_key,
        (SELECT normalized_name FROM price_snapshots s2 WHERE s2.item_key = ps.item_key ORDER BY s2.captured_at DESC, s2.id DESC LIMIT 1) AS normalized_name,
        (SELECT brand FROM price_snapshots s2 WHERE s2.item_key = ps.item_key ORDER BY s2.captured_at DESC, s2.id DESC LIMIT 1) AS brand,
        (SELECT category FROM price_snapshots s2 WHERE s2.item_key = ps.item_key ORDER BY s2.captured_at DESC, s2.id DESC LIMIT 1) AS category,
        (SELECT banner FROM price_snapshots s2 WHERE s2.item_key = ps.item_key ORDER BY s2.captured_at DESC, s2.id DESC LIMIT 1) AS banner,
        COUNT(*) AS snapshot_count,
        MIN(ps.price) AS all_time_low,
        MAX(ps.price) AS all_time_high,
        AVG(ps.price) AS average_price,
        (SELECT price FROM price_snapshots s2 WHERE s2.item_key = ps.item_key AND s2.price IS NOT NULL ORDER BY s2.captured_at DESC, s2.id DESC LIMIT 1) AS current_price,
        MAX(ps.captured_at) AS last_captured_at
      FROM price_snapshots ps
      WHERE ${conditions.join(" AND ")}
      GROUP BY ps.item_key
      HAVING COUNT(*) >= ?
      ORDER BY snapshot_count DESC, last_captured_at DESC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...params, minSnapshots, limit) as unknown as Array<{
      item_key: string;
      normalized_name: string;
      brand: string;
      category: string;
      banner: string;
      snapshot_count: number;
      all_time_low: number | null;
      all_time_high: number | null;
      average_price: number | null;
      current_price: number | null;
      last_captured_at: string;
    }>;

    return rows.map((r) => {
      const avg = r.average_price !== null ? round2(r.average_price) : null;
      const cur = r.current_price !== null ? round2(r.current_price) : null;
      const pctBelow =
        avg !== null && cur !== null && avg > 0 ? round2(((avg - cur) / avg) * 100) : null;
      return {
        item_key: r.item_key,
        normalized_name: r.normalized_name,
        brand: r.brand,
        category: r.category,
        banner: r.banner,
        snapshot_count: r.snapshot_count,
        all_time_low: r.all_time_low !== null ? round2(r.all_time_low) : null,
        all_time_high: r.all_time_high !== null ? round2(r.all_time_high) : null,
        average_price: avg,
        current_price: cur,
        percent_below_average: pctBelow,
        last_captured_at: r.last_captured_at,
      };
    });
  }

  getPriceHistory(itemKey: string): PriceHistoryDetail | null {
    const snapshots = this.db
      .prepare(
        `SELECT * FROM price_snapshots
         WHERE item_key = ?
         ORDER BY captured_at ASC, id ASC`,
      )
      .all(itemKey) as unknown as PriceSnapshotRecord[];

    if (snapshots.length === 0) return null;

    const latest = snapshots[snapshots.length - 1];
    const prices = snapshots.map((s) => s.price).filter((p): p is number => p !== null);
    const allTimeLow = prices.length > 0 ? round2(Math.min(...prices)) : null;
    const allTimeHigh = prices.length > 0 ? round2(Math.max(...prices)) : null;
    const averagePrice =
      prices.length > 0 ? round2(prices.reduce((acc, v) => acc + v, 0) / prices.length) : null;
    const currentPrice = prices.length > 0 ? round2(prices[prices.length - 1]) : null;
    const percentBelowAverage =
      averagePrice !== null && currentPrice !== null && averagePrice > 0
        ? round2(((averagePrice - currentPrice) / averagePrice) * 100)
        : null;

    return {
      item: {
        item_key: itemKey,
        normalized_name: latest.normalized_name,
        brand: latest.brand,
        category: latest.category,
        banner: latest.banner,
        snapshot_count: snapshots.length,
        all_time_low: allTimeLow,
        all_time_high: allTimeHigh,
        average_price: averagePrice,
        current_price: currentPrice,
        percent_below_average: percentBelowAverage,
        last_captured_at: latest.captured_at,
      },
      snapshots,
    };
  }

  getOverviewStats(): OverviewStats {
    const now = new Date().toISOString();
    const accountsRow = this.db.prepare("SELECT COUNT(*) AS c FROM accounts").get() as { c: number };
    const totalOffersRow = this.db.prepare("SELECT COUNT(*) AS c FROM offers").get() as { c: number };
    const activeOffersRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM offers WHERE end_date IS NULL OR end_date >= ?")
      .get(now) as { c: number };
    const clippedRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM offers WHERE clipped = 1")
      .get() as { c: number };
    const trackedRow = this.db
      .prepare("SELECT COUNT(DISTINCT item_key) AS c FROM price_snapshots WHERE price IS NOT NULL")
      .get() as { c: number };
    const snapsRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM price_snapshots")
      .get() as { c: number };
    const runsRow = this.db.prepare("SELECT COUNT(*) AS c FROM clip_runs").get() as { c: number };
    const recentRuns = this.listClipRuns(1);

    return {
      totalAccounts: accountsRow.c,
      activeOffers: activeOffersRow.c,
      totalOffers: totalOffersRow.c,
      clippedOffers: clippedRow.c,
      unclippedOffers: Math.max(0, totalOffersRow.c - clippedRow.c),
      trackedItems: trackedRow.c,
      totalSnapshots: snapsRow.c,
      totalRuns: runsRow.c,
      lastRun: recentRuns[0] ?? null,
    };
  }
}
