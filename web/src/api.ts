export interface AccountSummary {
  name: string;
  banner: string;
  storeId: string;
  hasSession: boolean;
  capturedAt: string | null;
  lastUsedAt: string | null;
  sessionAgeHours: number | null;
  capturedHeaderCount: number;
  hasRefreshToken?: boolean;
  tokenExpiresAt?: string | null;
  activeOffers?: number;
  clippedOffers?: number;
  lastRunStatus?: string | null;
  lastRunAt?: string | null;
}

export interface ClipRun {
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

export interface OverviewStats {
  totalAccounts: number;
  activeOffers: number;
  totalOffers: number;
  clippedOffers: number;
  unclippedOffers: number;
  trackedItems: number;
  totalSnapshots: number;
  totalRuns: number;
  lastRun: ClipRun | null;
}

export interface ActiveClipJob {
  running: boolean;
  startedAt: string;
  finishedAt?: string;
  account: string;
  progress: {
    phase: "fetching" | "clipping" | "done" | "error";
    message: string;
    offersSeen?: number;
    clippedSoFar?: number;
    totalToClip?: number;
    failed?: number;
  };
}

export interface StatusResponse {
  stats: OverviewStats;
  accounts: AccountSummary[];
  categories: string[];
  activeJob: ActiveClipJob | null;
}

export interface RankedDeal {
  offer_id: string;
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
  clippedBool: boolean;
  min_historical_price: number | null;
  avg_historical_price: number | null;
  snapshot_count: number;
  is_all_time_low: boolean;
  percent_below_avg: number | null;
  account_name?: string;
  account_id?: number;
}

export interface TrackedItem {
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

export interface PriceSnapshot {
  id: number;
  item_key: string;
  price: number | null;
  regular_price: number | null;
  discount_amount: number | null;
  discount_percent: number | null;
  captured_at: string;
}

export interface PriceHistoryDetail {
  item: TrackedItem;
  snapshots: PriceSnapshot[];
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  getStatus: () => fetchJson<StatusResponse>("/api/status"),
  getDeals: (params: {
    sortBy: string;
    category: string;
    search: string;
    clipped: string;
    account?: string;
  }) => {
    const qs = new URLSearchParams();
    qs.set("sortBy", params.sortBy);
    if (params.category && params.category !== "all") qs.set("category", params.category);
    if (params.search.trim()) qs.set("search", params.search.trim());
    if (params.clipped && params.clipped !== "all") qs.set("clipped", params.clipped);
    if (params.account && params.account !== "all") qs.set("account", params.account);
    qs.set("limit", "150");
    return fetchJson<{ deals: RankedDeal[]; count: number }>(`/api/deals?${qs.toString()}`);
  },
  getItems: (search: string) => {
    const qs = new URLSearchParams();
    if (search.trim()) qs.set("search", search.trim());
    qs.set("limit", "120");
    return fetchJson<{ items: TrackedItem[]; count: number }>(`/api/items?${qs.toString()}`);
  },
  getItemHistory: (itemKey: string) =>
    fetchJson<PriceHistoryDetail>(`/api/items/${encodeURIComponent(itemKey)}/history`),
  getRuns: () => fetchJson<{ runs: ClipRun[] }>("/api/runs?limit=25"),
  triggerClip: (account?: string) =>
    fetchJson<{ started: boolean; activeJob: ActiveClipJob }>("/api/clip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(account ? { account } : {}),
    }),
  importSession: (payload: unknown) =>
    fetchJson<{
      ok: true;
      account: string;
      banner: string;
      displayName: string;
      storeId: string;
      cookieCount: number;
      capturedAt: string;
    }>("/api/sessions/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  renameAccount: (name: string, newName: string) =>
    fetchJson<{ ok: true; account: string; previousName: string }>(
      "/api/accounts/" + encodeURIComponent(name) + "/rename",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newName }),
      },
    ),
  deleteAccount: (name: string) =>
    fetchJson<{ ok: true; deleted: string }>("/api/accounts/" + encodeURIComponent(name), {
      method: "DELETE",
    }),
  seedDemo: () =>
    fetchJson<{ seeded: boolean; offersSeeded: number; snapshotsSeeded: number }>("/api/seed-demo", {
      method: "POST",
    }),
};
