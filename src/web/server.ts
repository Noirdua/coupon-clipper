import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getSessionPath, type AppConfig } from "../config.js";
import { listSessionFiles, loadSession, saveSession } from "../auth/sessionStore.js";
import { extractRefreshTokenFromCookies } from "../auth/tokenRefresh.js";
import { normalizeImportedSession, SessionImportError, validateAccountName } from "../auth/sessionImport.js";
import { clipAccount, type ClipProgressEvent, type ClipAccountResult } from "../clipper/runner.js";
import type { ClipperDatabase, DealSortBy } from "../db/database.js";
import { seedDemoDatabase } from "../deals/demoData.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

export interface ActiveClipJob {
  running: boolean;
  startedAt: string;
  finishedAt?: string;
  account: string;
  progress: ClipProgressEvent;
  results?: ClipAccountResult[];
}

export interface WebServerOptions {
  config: AppConfig;
  db: ClipperDatabase;
  webDistDir?: string;
}

export interface StartedWebServer {
  server: http.Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

function defaultWebDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Works from both src/web/server.ts and dist/web/server.js
  return path.resolve(here, "../../web/dist");
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

const DEFAULT_BODY_LIMIT = 1024 * 64;
const SESSION_IMPORT_BODY_LIMIT = 512 * 1024;

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
    this.name = "BodyTooLargeError";
  }
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = DEFAULT_BODY_LIMIT,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new BodyTooLargeError();
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as unknown;
}

export function createWebServer(options: WebServerOptions): http.Server {
  const { config, db } = options;
  const webDistDir = options.webDistDir ?? defaultWebDistDir();
  let activeJob: ActiveClipJob | null = null;

  const getAccountSummaries = () => {
    const dbAccounts = db.listAccounts();
    const sessionFiles = listSessionFiles(config.sessionsDir);
    const sessionsByName = new Map<string, ReturnType<typeof loadSession>>();

    for (const file of sessionFiles) {
      try {
        const s = loadSession(file);
        if (s) sessionsByName.set(s.account, s);
      } catch {
        // Ignore corrupted session files in status listing
      }
    }

    const allNames = new Set<string>([
      ...dbAccounts.map((a) => a.name),
      ...sessionsByName.keys(),
    ]);

    const statsByName = new Map(
      db.getAccountOfferStats().map((row) => [row.name, row]),
    );

    const now = Date.now();
    return [...allNames].sort().map((name) => {
      const dbAcc = dbAccounts.find((a) => a.name === name);
      const sess = sessionsByName.get(name) ?? loadSession(getSessionPath(config, name));
      const capturedMs = sess?.capturedAt ? Date.parse(sess.capturedAt) : Number.NaN;
      const ageHours = Number.isFinite(capturedMs)
        ? Math.round(((now - capturedMs) / 3_600_000) * 10) / 10
        : null;

      return {
        name,
        banner: sess?.banner ?? dbAcc?.banner ?? "safeway",
        storeId: sess?.storeId ?? dbAcc?.store_id ?? "",
        hasSession: Boolean(sess),
        capturedAt: sess?.capturedAt ?? dbAcc?.last_login_at ?? null,
        lastUsedAt: sess?.lastUsedAt ?? dbAcc?.last_clip_at ?? null,
        sessionAgeHours: ageHours,
        capturedHeaderCount: sess ? Object.keys(sess.capturedHeaders ?? {}).length : 0,
        hasRefreshToken: Boolean(sess?.refreshToken || (sess ? extractRefreshTokenFromCookies(sess.cookies) : undefined)),
        tokenExpiresAt: sess?.tokenExpiresAt ?? null,
        activeOffers: statsByName.get(name)?.active_offers ?? 0,
        clippedOffers: statsByName.get(name)?.clipped_offers ?? 0,
        lastRunStatus: statsByName.get(name)?.last_run_status ?? null,
        lastRunAt: statsByName.get(name)?.last_run_at ?? null,
      };
    });
  };

  return http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;

      // CORS for local Vite dev server
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, PATCH, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if ((pathname === "/api/status" || pathname === "/api/overview") && method === "GET") {
        sendJson(res, 200, {
          stats: db.getOverviewStats(),
          accounts: getAccountSummaries(),
          categories: db.listCategories(),
          activeJob,
        });
        return;
      }

      if (pathname === "/api/deals" && method === "GET") {
        const sortByParam = parsedUrl.searchParams.get("sortBy") ?? "deal_score";
        const validSorts: DealSortBy[] = [
          "deal_score",
          "discount_percent",
          "discount_amount",
          "sale_price",
          "expiring_soon",
        ];
        const sortBy: DealSortBy = validSorts.includes(sortByParam as DealSortBy)
          ? (sortByParam as DealSortBy)
          : "deal_score";
        const category = parsedUrl.searchParams.get("category") ?? undefined;
        const search = parsedUrl.searchParams.get("search") ?? undefined;
        const banner = parsedUrl.searchParams.get("banner") ?? undefined;
        const account = parsedUrl.searchParams.get("account") ?? undefined;
        const onlyActive = parsedUrl.searchParams.get("onlyActive") !== "false";
        const clippedParam = parsedUrl.searchParams.get("clipped");
        const clippedFilter =
          clippedParam === "clipped" || clippedParam === "unclipped" ? clippedParam : "all";
        const limitRaw = Number.parseInt(parsedUrl.searchParams.get("limit") ?? "100", 10);
        const limit = Number.isFinite(limitRaw) ? limitRaw : 100;

        const deals = db.getBiggestDeals({
          sortBy,
          category,
          search,
          banner,
          account,
          onlyActive,
          clippedFilter,
          limit,
        });
        sendJson(res, 200, { deals, count: deals.length });
        return;
      }

      if (pathname === "/api/items" && method === "GET") {
        const search = parsedUrl.searchParams.get("search") ?? undefined;
        const category = parsedUrl.searchParams.get("category") ?? undefined;
        const minSnapsRaw = Number.parseInt(parsedUrl.searchParams.get("minSnapshots") ?? "1", 10);
        const limitRaw = Number.parseInt(parsedUrl.searchParams.get("limit") ?? "100", 10);
        const items = db.listTrackedItems({
          search,
          category,
          minSnapshots: Number.isFinite(minSnapsRaw) ? minSnapsRaw : 1,
          limit: Number.isFinite(limitRaw) ? limitRaw : 100,
        });
        sendJson(res, 200, { items, count: items.length });
        return;
      }

      const historyMatch = pathname.match(/^\/api\/items\/([^/]+)\/history$/);
      if (historyMatch && method === "GET") {
        const itemKey = decodeURIComponent(historyMatch[1]);
        const history = db.getPriceHistory(itemKey);
        if (!history) {
          sendJson(res, 404, { error: `No price history found for item "${itemKey}"` });
          return;
        }
        sendJson(res, 200, history);
        return;
      }

      if (pathname === "/api/runs" && method === "GET") {
        const limitRaw = Number.parseInt(parsedUrl.searchParams.get("limit") ?? "25", 10);
        const runs = db.listClipRuns(Number.isFinite(limitRaw) ? limitRaw : 25);
        sendJson(res, 200, { runs });
        return;
      }

      if (pathname === "/api/clip" && method === "POST") {
        if (activeJob?.running) {
          sendJson(res, 409, { error: "A clip job is already running", activeJob });
          return;
        }
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const accountsWithSession = getAccountSummaries().filter((a) => a.hasSession);
        const requestedAccount =
          typeof body["account"] === "string" && body["account"].trim()
            ? body["account"].trim()
            : undefined;
        const targets = requestedAccount
          ? accountsWithSession.filter((a) => a.name === requestedAccount)
          : accountsWithSession;

        if (targets.length === 0) {
          sendJson(res, 400, {
            error:
              'No saved store session found. Run "npm run cli -- login --banner safeway" in your terminal first.',
          });
          return;
        }

        const dryRun = Boolean(body["dryRun"]);
        const limit = typeof body["limit"] === "number" ? body["limit"] : undefined;

        activeJob = {
          running: true,
          startedAt: new Date().toISOString(),
          account: targets.map((t) => t.name).join(", "),
          progress: { phase: "fetching", message: "Starting clip run..." },
        };

        void (async () => {
          const results: ClipAccountResult[] = [];
          try {
            for (const target of targets) {
              const r = await clipAccount(config, db, {
                accountName: target.name,
                dryRun,
                limit,
                onProgress: (ev) => {
                  if (activeJob) activeJob.progress = ev;
                },
              });
              results.push(r);
            }
          } catch (err) {
            if (activeJob) {
              activeJob.progress = {
                phase: "error",
                message: err instanceof Error ? err.message : String(err),
              };
            }
          } finally {
            if (activeJob) {
              activeJob.running = false;
              activeJob.finishedAt = new Date().toISOString();
              activeJob.results = results;
            }
          }
        })();

        sendJson(res, 202, { started: true, activeJob });
        return;
      }



      const accountMatch = pathname.match(/^\/api\/accounts\/([^/]+)(?:\/(rename))?$/);
      if (accountMatch && (method === "DELETE" || method === "POST")) {
        let accountName: string;
        try {
          accountName = validateAccountName(decodeURIComponent(accountMatch[1]));
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }

        const dbAccount = db.findAccountByNameInsensitive(accountName);
        const sessionPath = getSessionPath(config, accountName);
        const sessionExists = fs.existsSync(sessionPath);

        if (method === "DELETE" && !accountMatch[2]) {
          if (!dbAccount && !sessionExists) {
            sendJson(res, 404, { error: 'Account "' + accountName + '" was not found.' });
            return;
          }
          if (sessionExists) fs.unlinkSync(sessionPath);
          if (dbAccount) db.deleteAccount(dbAccount.name);
          sendJson(res, 200, { ok: true, deleted: dbAccount?.name ?? accountName });
          return;
        }

        if (method === "POST" && accountMatch[2] === "rename") {
          if (!dbAccount && !sessionExists) {
            sendJson(res, 404, { error: 'Account "' + accountName + '" was not found.' });
            return;
          }
          let body: unknown;
          try {
            body = await readJsonBody(req);
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body." });
            return;
          }
          const newNameRaw =
            body && typeof body === "object" && !Array.isArray(body)
              ? (body as Record<string, unknown>)["newName"]
              : undefined;
          let newName: string;
          try {
            newName = validateAccountName(newNameRaw);
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
            return;
          }

          const targetDb = db.findAccountByNameInsensitive(newName);
          const targetPath = getSessionPath(config, newName);
          const sameAccount =
            (dbAccount && targetDb && dbAccount.id === targetDb.id) ||
            getSessionPath(config, accountName) === targetPath;
          if (!sameAccount && (targetDb || fs.existsSync(targetPath))) {
            sendJson(res, 409, { error: 'Account "' + newName + '" already exists.' });
            return;
          }

          if (sessionExists) {
            const session = loadSession(sessionPath);
            if (session) {
              session.account = newName;
              saveSession(targetPath, session);
              if (targetPath !== sessionPath && fs.existsSync(sessionPath)) fs.unlinkSync(sessionPath);
            }
          }
          if (dbAccount) db.renameAccount(dbAccount.name, newName);
          sendJson(res, 200, { ok: true, account: newName, previousName: dbAccount?.name ?? accountName });
          return;
        }
      }

      if (pathname === "/api/sessions/import" && method === "POST") {
        let body: unknown;
        try {
          body = await readJsonBody(req, SESSION_IMPORT_BODY_LIMIT);
        } catch (err) {
          if (err instanceof BodyTooLargeError) {
            sendJson(res, 413, { error: "Session file is too large (limit 512 KB)." });
            return;
          }
          sendJson(res, 400, { error: "Invalid JSON. Upload a session JSON file exported by clipper login." });
          return;
        }

        try {
          const imported = normalizeImportedSession(body);
          const sessionPath = getSessionPath(config, imported.account);
          saveSession(sessionPath, imported.session);
          db.upsertAccount({
            name: imported.account,
            adapter: imported.session.adapter,
            banner: imported.session.banner,
            storeId: imported.session.storeId,
            lastLoginAt: imported.session.capturedAt,
          });
          sendJson(res, 200, {
            ok: true,
            account: imported.account,
            banner: imported.session.banner,
            displayName: imported.displayName,
            storeId: imported.session.storeId,
            cookieCount: Object.keys(imported.session.cookies).length,
            capturedAt: imported.session.capturedAt,
          });
        } catch (err) {
          if (err instanceof SessionImportError) {
            sendJson(res, err.statusCode, { error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      if (pathname === "/api/seed-demo" && method === "POST") {
        const result = seedDemoDatabase(db);
        sendJson(res, 200, { seeded: true, ...result });
        return;
      }

      // Serve static dashboard build from web/dist
      if (method === "GET" && !pathname.startsWith("/api/")) {
        const safePath = path.normalize(pathname === "/" ? "/index.html" : pathname).replace(/^(\.\.[/\\])+/, "");
        let filePath = path.join(webDistDir, safePath);
        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          filePath = path.join(webDistDir, "index.html");
        }
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
        res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Web dashboard not built yet. Run 'npm run build:web' first.");
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  });
}

export async function startWebServer(
  options: WebServerOptions & { port?: number; host?: string },
): Promise<StartedWebServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3456;
  const server = createWebServer(options);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  return {
    server,
    url,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
