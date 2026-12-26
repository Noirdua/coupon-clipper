import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  type ClipRun,
  type PriceHistoryDetail,
  type RankedDeal,
  type StatusResponse,
  type TrackedItem,
} from "./api";
import { PriceChart } from "./components/PriceChart";

type Tab = "overview" | "deals" | "history";

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function fmtMoney(v: number | null): string {
  return v !== null ? `$${v.toFixed(2)}` : "—";
}

export default function App() {
  const [tab, setTab] = useState<Tab>("overview");
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [runs, setRuns] = useState<ClipRun[]>([]);
  const [deals, setDeals] = useState<RankedDeal[]>([]);
  const [items, setItems] = useState<TrackedItem[]>([]);
  const [selectedItemKey, setSelectedItemKey] = useState<string | null>(null);
  const [historyDetail, setHistoryDetail] = useState<PriceHistoryDetail | null>(null);

  const [sortBy, setSortBy] = useState("deal_score");
  const [category, setCategory] = useState("all");
  const [clippedFilter, setClippedFilter] = useState("all");
  const [dealSearch, setDealSearch] = useState("");
  const [itemSearch, setItemSearch] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const loadStatusAndRuns = useCallback(async () => {
    try {
      const [s, r] = await Promise.all([api.getStatus(), api.getRuns()]);
      setStatus(s);
      setRuns(r.runs);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadDeals = useCallback(async () => {
    try {
      const res = await api.getDeals({
        sortBy,
        category,
        search: dealSearch,
        clipped: clippedFilter,
      });
      setDeals(res.deals);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [sortBy, category, dealSearch, clippedFilter]);

  const loadItems = useCallback(async () => {
    try {
      const res = await api.getItems(itemSearch);
      setItems(res.items);
      if (!selectedItemKey && res.items.length > 0) {
        setSelectedItemKey(res.items[0].item_key);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [itemSearch, selectedItemKey]);

  useEffect(() => {
    void loadStatusAndRuns();
  }, [loadStatusAndRuns]);

  useEffect(() => {
    if (tab === "deals") void loadDeals();
    if (tab === "history") void loadItems();
  }, [tab, loadDeals, loadItems]);

  useEffect(() => {
    if (!selectedItemKey) {
      setHistoryDetail(null);
      return;
    }
    void api
      .getItemHistory(selectedItemKey)
      .then(setHistoryDetail)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [selectedItemKey]);

  // Poll live status while a clip job is running
  useEffect(() => {
    if (!status?.activeJob?.running) return;
    const id = setInterval(() => {
      void loadStatusAndRuns();
    }, 1200);
    return () => clearInterval(id);
  }, [status?.activeJob?.running, loadStatusAndRuns]);


  const uploadSessionFile = async (file: File) => {
    setError(null);
    setNotice(null);
    if (!file.name.toLowerCase().endsWith(".json") && file.type !== "application/json") {
      setError("Please choose a .json session file (for example data/sessions/default.json).");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      setError("That file is not valid JSON. Choose the session file saved by clipper login.");
      return;
    }
    setUploading(true);
    try {
      const res = await api.importSession(parsed);
      setNotice(
        `Uploaded session for ${res.account} (${res.displayName}, store #${res.storeId}, ${res.cookieCount} cookies).`,
      );
      await loadStatusAndRuns();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleClipNow = async (account?: string) => {
    setError(null);
    setNotice(null);
    try {
      await api.triggerClip(account);
      setNotice("Clip run started...");
      await loadStatusAndRuns();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSeedDemo = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await api.seedDemo();
      setNotice(`Loaded ${res.offersSeeded} sample Safeway deals and ${res.snapshotsSeeded} price history snapshots.`);
      await Promise.all([loadStatusAndRuns(), loadDeals(), loadItems()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const openItemHistory = (itemKey: string) => {
    setSelectedItemKey(itemKey);
    setTab("history");
  };

  const stats = status?.stats;
  const activeJob = status?.activeJob;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-block">
          <div className="brand-mark">CC</div>
          <div>
            <h1>Coupon Clipper</h1>
            <p className="subtitle">Safeway / Albertsons Auto-Clipper · Biggest Deals · Price History</p>
          </div>
        </div>

        <nav className="nav-tabs" aria-label="Primary">
          <button className={tab === "overview" ? "tab active" : "tab"} onClick={() => setTab("overview")}>
            Overview &amp; Clipper
          </button>
          <button className={tab === "deals" ? "tab active" : "tab"} onClick={() => setTab("deals")}>
            Biggest Deals
          </button>
          <button className={tab === "history" ? "tab active" : "tab"} onClick={() => setTab("history")}>
            Price History
          </button>
        </nav>

        <div className="topbar-actions">
          <button className="btn" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
            {uploading ? "Uploading..." : "Upload Session"}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void uploadSessionFile(file);
            }}
          />
          <button
            className="btn primary"
            disabled={Boolean(activeJob?.running)}
            onClick={() => void handleClipNow()}
          >
            {activeJob?.running ? "Clipping..." : "Clip Now"}
          </button>
          <button
            className="btn ghost"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            title="Toggle light/dark theme"
          >
            {theme === "dark" ? "Light" : "Dark"}
          </button>
        </div>
      </header>

      <main className="main-content">
        {error && (
          <div className="banner banner-error">
            <span>{error}</span>
            <button className="banner-close" onClick={() => setError(null)}>×</button>
          </div>
        )}
        {notice && (
          <div className="banner banner-info">
            <span>{notice}</span>
            <button className="banner-close" onClick={() => setNotice(null)}>×</button>
          </div>
        )}
        {activeJob?.running && (
          <div className="banner banner-progress">
            <strong>Clip running ({activeJob.account}):</strong> {activeJob.progress.message}
            {activeJob.progress.totalToClip ? (
              <span>
                {" "}
                ({activeJob.progress.clippedSoFar ?? 0}/{activeJob.progress.totalToClip})
              </span>
            ) : null}
          </div>
        )}

        {tab === "overview" && (
          <section className="stack">
            <div className="kpi-grid">
              <div className="kpi-card">
                <span className="kpi-label">Active Offers</span>
                <strong className="kpi-value">{stats?.activeOffers ?? 0}</strong>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">Clipped Coupons</span>
                <strong className="kpi-value accent-good">{stats?.clippedOffers ?? 0}</strong>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">Tracked Items</span>
                <strong className="kpi-value">{stats?.trackedItems ?? 0}</strong>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">Price Snapshots</span>
                <strong className="kpi-value">{stats?.totalSnapshots ?? 0}</strong>
              </div>
            </div>

            {stats && stats.totalOffers === 0 && (
              <div className="card empty-hero">
                <h2>Ready to clip</h2>
                <p>
                  Sign in once from your terminal with{" "}
                  <code>npm run cli -- login --banner safeway</code>, or load sample Safeway deals to
                  preview the dashboard immediately.
                </p>
                <button className="btn primary" onClick={() => void handleSeedDemo()}>
                  Load Sample Safeway Deals
                </button>
              </div>
            )}

            <div
              className={dragOver ? "card session-card drag-over" : "card session-card"}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                const file = e.dataTransfer.files?.[0];
                if (file) void uploadSessionFile(file);
              }}
            >
              <div className="card-header">
                <h2>Connected Store Sessions</h2>
                <button className="btn" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
                  {uploading ? "Uploading..." : "Upload Session"}
                </button>
              </div>
              <p className="drop-hint muted small">
                Drop <code>data/sessions/default.json</code> here, or use Upload Session, to copy a login from another computer.
              </p>
              {status && status.accounts.length > 0 ? (
                <div className="account-list">
                  {status.accounts.map((acc) => (
                    <div key={acc.name} className="account-row">
                      <div>
                        <strong>{acc.name}</strong>{" "}
                        <span className="pill">{acc.banner}</span>
                        {acc.storeId && <span className="muted"> · Store #{acc.storeId}</span>}
                        <div className="muted small">
                          {acc.hasSession
                            ? `Session captured ${fmtDate(acc.capturedAt)} (${acc.sessionAgeHours ?? 0}h ago) · ${acc.capturedHeaderCount} gateway headers`
                            : "Demo / database-only account (no live login session)"}
                          {acc.hasSession && (
                            <div className="muted small">
                              {acc.hasRefreshToken ? "Auto-refresh ready" : "Re-login needed for auto-refresh"}
                              {acc.tokenExpiresAt ? ` · access token expires ${fmtDate(acc.tokenExpiresAt)}` : ""}
                            </div>
                          )}
                        </div>
                      </div>
                      {acc.hasSession && (
                        <button
                          className="btn"
                          disabled={Boolean(activeJob?.running)}
                          onClick={() => void handleClipNow(acc.name)}
                        >
                          Clip Account
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted">
                  No accounts yet. Run <code>npm run cli -- login --banner safeway</code> to capture a session.
                </p>
              )}
            </div>

            <div className="card">
              <div className="card-header">
                <h2>Recent Clip Runs</h2>
              </div>
              {runs.length > 0 ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Started</th>
                        <th>Account</th>
                        <th>Status</th>
                        <th>Seen</th>
                        <th>Newly Clipped</th>
                        <th>Already Clipped</th>
                        <th>Failed</th>
                        <th>Error</th>
                      </tr>
                    </thead>
                    <tbody>
                      {runs.map((r) => (
                        <tr key={r.id}>
                          <td>{fmtDate(r.started_at)}</td>
                          <td>{r.account_name ?? r.account_id}</td>
                          <td>
                            <span className={`pill status-${r.status}`}>{r.status}</span>
                          </td>
                          <td>{r.offers_seen}</td>
                          <td className="accent-good">+{r.newly_clipped}</td>
                          <td>{r.already_clipped}</td>
                          <td>{r.failed}</td>
                          <td className="muted small">{r.error_message ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted">No clip runs recorded yet.</p>
              )}
            </div>
          </section>
        )}

        {tab === "deals" && (
          <section className="stack">
            <div className="toolbar">
              <input
                type="search"
                className="input"
                placeholder="Search deals, brands, categories..."
                value={dealSearch}
                onChange={(e) => setDealSearch(e.target.value)}
              />
              <select className="select" value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
                <option value="deal_score">Top Deal Score</option>
                <option value="discount_percent">Best % Off</option>
                <option value="discount_amount">Biggest $ Savings</option>
                <option value="sale_price">Lowest Price</option>
                <option value="expiring_soon">Expiring Soon</option>
              </select>
              <select className="select" value={category} onChange={(e) => setCategory(e.target.value)}>
                <option value="all">All Categories</option>
                {(status?.categories ?? []).map((cat) => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>
              <select
                className="select"
                value={clippedFilter}
                onChange={(e) => setClippedFilter(e.target.value)}
              >
                <option value="all">All Coupons</option>
                <option value="clipped">Clipped</option>
                <option value="unclipped">Unclipped</option>
              </select>
            </div>

            {deals.length === 0 ? (
              <div className="card empty-state">No deals match your current filters.</div>
            ) : (
              <div className="deals-grid">
                {deals.map((d) => (
                  <article key={d.offer_id} className="deal-card">
                    <div className="deal-top">
                      <span className="pill">{d.category}</span>
                      <div className="badge-group">
                        {d.is_all_time_low && <span className="pill pill-low">All-Time Low</span>}
                        <span className={d.clippedBool ? "pill pill-clipped" : "pill pill-unclipped"}>
                          {d.clippedBool ? "Clipped" : "Unclipped"}
                        </span>
                      </div>
                    </div>

                    <h3 className="deal-title">{d.title}</h3>
                    {d.description && <p className="deal-desc">{d.description}</p>}

                    <div className="deal-pricing">
                      <span className="deal-price">
                        {d.sale_price !== null ? fmtMoney(d.sale_price) : d.offer_price_text || "Offer"}
                      </span>
                      {d.regular_price !== null && (
                        <span className="deal-reg">Reg. {fmtMoney(d.regular_price)}</span>
                      )}
                      {d.discount_percent !== null && (
                        <span className="deal-pct">{d.discount_percent.toFixed(0)}% off</span>
                      )}
                      {d.discount_amount !== null && (
                        <span className="deal-save">Save {fmtMoney(d.discount_amount)}</span>
                      )}
                    </div>

                    <div className="deal-footer">
                      <span className="muted small">
                        Score {d.deal_score} · {d.end_date ? `Ends ${fmtDate(d.end_date)}` : d.banner}
                      </span>
                      {d.snapshot_count > 0 && (
                        <button className="link-btn" onClick={() => openItemHistory(d.item_key)}>
                          Price History ({d.snapshot_count})
                        </button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {tab === "history" && (
          <section className="history-layout">
            <div className="card history-sidebar">
              <input
                type="search"
                className="input"
                placeholder="Filter tracked items..."
                value={itemSearch}
                onChange={(e) => setItemSearch(e.target.value)}
              />
              <div className="item-list">
                {items.length === 0 ? (
                  <p className="muted small">No tracked items yet.</p>
                ) : (
                  items.map((item) => (
                    <button
                      key={item.item_key}
                      className={
                        selectedItemKey === item.item_key ? "item-row selected" : "item-row"
                      }
                      onClick={() => setSelectedItemKey(item.item_key)}
                    >
                      <div className="item-row-title">{item.normalized_name}</div>
                      <div className="item-row-meta">
                        <span>Now {fmtMoney(item.current_price)}</span>
                        <span>Low {fmtMoney(item.all_time_low)}</span>
                        <span>{item.snapshot_count} pts</span>
                      </div>
                    </button>
                  ))
                )}
              </div>
            </div>

            <div className="card history-main">
              {historyDetail ? (
                <>
                  <div className="card-header">
                    <div>
                      <h2>{historyDetail.item.normalized_name}</h2>
                      <p className="muted small">
                        {historyDetail.item.category} · {historyDetail.item.banner} ·{" "}
                        {historyDetail.item.snapshot_count} price snapshots
                      </p>
                    </div>
                  </div>
                  <PriceChart detail={historyDetail} />
                  <div className="table-wrap" style={{ marginTop: "1rem" }}>
                    <table>
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Price</th>
                          <th>Regular</th>
                          <th>Savings</th>
                          <th>% Off</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...historyDetail.snapshots].reverse().map((s) => (
                          <tr key={s.id}>
                            <td>{fmtDate(s.captured_at)}</td>
                            <td><strong>{fmtMoney(s.price)}</strong></td>
                            <td>{fmtMoney(s.regular_price)}</td>
                            <td>{fmtMoney(s.discount_amount)}</td>
                            <td>{s.discount_percent !== null ? `${s.discount_percent.toFixed(0)}%` : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : (
                <div className="empty-state">
                  Select a tracked grocery item on the left to view its historical price chart.
                </div>
              )}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
