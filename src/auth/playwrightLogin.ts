import {
  decodeJsonCookie,
  extractAlbertsonsAccessToken,
  extractAlbertsonsStoreId,
} from "./sessionStore.js";
import {
  expiryIsoFromToken,
  extractRefreshTokenFromCookies,
  parseOktaTokenStorage,
} from "./tokenRefresh.js";
import type { BannerInfo, SessionData } from "../stores/types.js";

const CAPTURED_HEADER_NAMES = new Set([
  "ocp-apim-subscription-key",
  "x-ibm-client-id",
  "x-ibm-client-secret",
  "x-swy_api_key",
  "x-swy_banner",
  "x-swy_version",
  "x-swy-application-type",
  "x-swy-api-key",
  "x-swy-banner",
  "x-swy-version",
  "x-swyconsumerdirectorypro",
  "swy_sso_token",
]);

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";

const ALBERTSONS_BANNER_ORIGINS = [
  "https://www.safeway.com",
  "https://www.albertsons.com",
  "https://www.vons.com",
  "https://www.jewelosco.com",
  "https://www.acmemarkets.com",
  "https://www.shaws.com",
  "https://www.starmarket.com",
  "https://www.pavilions.com",
  "https://www.randalls.com",
  "https://www.tomthumb.com",
  "https://www.carrsqc.com",
  "https://www.haggen.com",
  "https://www.andronicos.com",
  "https://www.balduccis.com",
  "https://www.kingsfoodmarkets.com",
  "https://www.shopalbertsonsmarket.com",
  "https://www.shopamigos.com",
  "https://www.shopmarketstreet.com",
  "https://www.shopunitedsupermarkets.com",
];

const POLL_INTERVAL_MS = 1000;
const HEADER_SETTLE_MS = 4000;
const RETURN_TO_BANNER_WAIT_MS = 20_000;

export interface PlaywrightLoginParams {
  account: string;
  adapter: string;
  banner: BannerInfo;
  timeoutMs?: number;
  headless?: boolean;
  onLog?: (message: string) => void;
}

export class BrowserClosedError extends Error {
  constructor(message = "The browser window was closed before sign-in finished. Run login again and leave the window open until it closes on its own.") {
    super(message);
    this.name = "BrowserClosedError";
  }
}

export interface CookieLike {
  name: string;
  value: string;
  domain?: string;
}

/** Minimal Playwright surfaces used by the login watcher (easy to mock in tests). */
export interface LoginPageLike {
  url(): string;
  isClosed(): boolean;
  goto(url: string, options?: { waitUntil?: "domcontentloaded" | "load" | "networkidle"; timeout?: number }): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
}

export interface LoginContextLike {
  cookies(urls?: string | string[]): Promise<CookieLike[]>;
  pages(): LoginPageLike[];
}

export interface LoginBrowserLike {
  isConnected(): boolean;
}

export interface CapturedRequestState {
  capturedHeaders: Record<string, string>;
  observedStoreId?: string;
  observedBearer?: string;
  observedUserAgent?: string;
  refreshToken?: string;
  tokenEndpoint?: string;
  clientId?: string;
  tokenScope?: string;
  tokenExpiresAt?: string;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * True for errors Playwright raises while a page is mid-navigation
 * (Safeway <-> Okta/SSO redirects). These are transient and should be retried.
 */
export function isTransientNavigationError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return (
    msg.includes("execution context was destroyed") ||
    msg.includes("most likely because of a navigation") ||
    msg.includes("cannot find context with specified id") ||
    msg.includes("frame was detached") ||
    msg.includes("frame got detached") ||
    msg.includes("navigation interrupted") ||
    msg.includes("interrupted by another navigation") ||
    msg.includes("navigating and changing the content")
  );
}

export function isClosedTargetError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return (
    msg.includes("target page, context or browser has been closed") ||
    msg.includes("target closed") ||
    msg.includes("browser has been closed") ||
    msg.includes("browser closed") ||
    msg.includes("page has been closed") ||
    msg.includes("connection closed")
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function browserIsGone(browser: LoginBrowserLike, context: LoginContextLike): boolean {
  if (!browser.isConnected()) return true;
  try {
    const pages = context.pages();
    // Closing the last tab/window can leave the browser process connected with no open pages.
    return pages.length === 0 || pages.every((p) => p.isClosed());
  } catch (err) {
    return isClosedTargetError(err);
  }
}

function assertBrowserOpen(browser: LoginBrowserLike, context: LoginContextLike): void {
  if (browserIsGone(browser, context)) {
    throw new BrowserClosedError();
  }
}

function openPages(context: LoginContextLike, fallback: LoginPageLike): LoginPageLike[] {
  let pages: LoginPageLike[] = [];
  try {
    pages = context.pages().filter((p) => !p.isClosed());
  } catch {
    pages = [];
  }
  if (pages.length === 0 && !fallback.isClosed()) pages = [fallback];
  return pages;
}

function safePageUrl(page: LoginPageLike): string {
  try {
    return page.url();
  } catch {
    return "";
  }
}

function normalizeDomain(domain: string | undefined): string {
  return (domain ?? "").replace(/^\./, "").toLowerCase();
}

function domainMatches(cookieDomain: string | undefined, host: string): boolean {
  const d = normalizeDomain(cookieDomain);
  const h = host.toLowerCase();
  return d.length > 0 && (h === d || h.endsWith("." + d));
}

/**
 * Read every cookie in the browser context (all domains, including Okta/SSO and
 * every Albertsons banner) and flatten them into a name -> value jar.
 * When the same cookie name exists on several domains, prefer the value set on
 * the selected banner's domain, then any Albertsons banner domain.
 */
export async function collectAllCookies(
  context: LoginContextLike,
  banner: BannerInfo,
): Promise<Record<string, string>> {
  const bannerHost = new URL(banner.origin).host;
  const bannerUrls = [...new Set([...ALBERTSONS_BANNER_ORIGINS, banner.origin])].map((o) => o + "/");

  const lists: CookieLike[][] = [];
  // No URL filter => every cookie in the context.
  lists.push(await context.cookies());
  // Explicit per-banner URL query as a belt-and-braces second pass.
  try {
    lists.push(await context.cookies(bannerUrls));
  } catch (err) {
    if (isClosedTargetError(err)) throw err;
  }

  const chosen = new Map<string, { value: string; score: number }>();
  for (const list of lists) {
    for (const c of list) {
      if (!c || !c.name) continue;
      let score = 0;
      if (domainMatches(c.domain, bannerHost)) score = 3;
      else if (ALBERTSONS_BANNER_ORIGINS.some((o) => domainMatches(c.domain, new URL(o).host))) score = 2;
      else if (c.domain) score = 1;
      const prev = chosen.get(c.name);
      if (!prev || score > prev.score || (score === prev.score && c.value)) {
        chosen.set(c.name, { value: c.value, score });
      }
    }
  }

  const jar: Record<string, string> = {};
  for (const [name, entry] of chosen) jar[name] = entry.value;
  return jar;
}

async function readUserAgent(
  browser: LoginBrowserLike,
  context: LoginContextLike,
  fallbackPage: LoginPageLike,
  observed: string | undefined,
): Promise<string> {
  for (let attempt = 0; attempt < 6; attempt++) {
    if (browserIsGone(browser, context)) break;
    const pages = openPages(context, fallbackPage);
    for (const page of pages) {
      try {
        const ua = await page.evaluate(() => navigator.userAgent);
        if (typeof ua === "string" && ua.trim()) return ua.trim();
      } catch (err) {
        if (isTransientNavigationError(err)) continue;
        if (isClosedTargetError(err)) continue;
        // Unknown evaluate failure: fall through to other sources.
      }
    }
    await sleep(500);
  }
  if (observed && observed.trim()) return observed.trim();
  return DEFAULT_USER_AGENT;
}

export interface WatchLoginOptions {
  browser: LoginBrowserLike;
  context: LoginContextLike;
  page: LoginPageLike;
  banner: BannerInfo;
  dealsUrl: string;
  timeoutMs: number;
  captured: CapturedRequestState;
  log?: (message: string) => void;
  pollIntervalMs?: number;
  headerSettleMs?: number;
  returnToBannerWaitMs?: number;
}

export interface WatchedLogin {
  cookies: Record<string, string>;
  accessToken: string;
  storeId: string;
  userAgent: string;
}

function pageOnBanner(context: LoginContextLike, fallback: LoginPageLike, banner: BannerInfo): boolean {
  const host = new URL(banner.origin).host;
  return openPages(context, fallback).some((p) => {
    try {
      return new URL(safePageUrl(p)).host === host;
    } catch {
      return false;
    }
  });
}

/**
 * Poll until the user has signed in (session cookies + storeId), surviving
 * SSO redirects, then settle so /abs/pub/ gateway headers can be observed.
 */
export async function watchForLogin(options: WatchLoginOptions): Promise<WatchedLogin> {
  const { browser, context, page, banner, dealsUrl, captured } = options;
  const log = options.log ?? (() => {});
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const headerSettleMs = options.headerSettleMs ?? HEADER_SETTLE_MS;
  const returnToBannerWaitMs = options.returnToBannerWaitMs ?? RETURN_TO_BANNER_WAIT_MS;
  const deadline = Date.now() + options.timeoutMs;

  let cookies: Record<string, string> = {};
  let accessToken: string | undefined;
  let storeId: string | undefined;

  while (Date.now() < deadline) {
    assertBrowserOpen(browser, context);
    try {
      cookies = await collectAllCookies(context, banner);
      accessToken = extractAlbertsonsAccessToken(cookies) ?? captured.observedBearer;
      storeId = extractAlbertsonsStoreId(cookies) ?? captured.observedStoreId;
      if (accessToken && storeId) break;
    } catch (err) {
      if (browserIsGone(browser, context) || isClosedTargetError(err)) {
        throw new BrowserClosedError();
      }
      if (!isTransientNavigationError(err)) throw err;
    }
    await sleep(pollIntervalMs);
  }

  if (!accessToken || !storeId) {
    assertBrowserOpen(browser, context);
    throw new Error(
      "Timed out after " +
        Math.round(options.timeoutMs / 1000) +
        "s waiting for " +
        banner.displayName +
        " sign-in cookies (SWY_SHARED_SESSION & SWY_SHARED_SESSION_INFO).",
    );
  }

  log("Session cookies detected — waiting for Safeway to finish redirecting...");

  // Wait for the post-login redirect to land back on the banner domain.
  const returnDeadline = Math.min(deadline + returnToBannerWaitMs, Date.now() + returnToBannerWaitMs);
  while (Date.now() < returnDeadline && !pageOnBanner(context, page, banner)) {
    assertBrowserOpen(browser, context);
    await sleep(Math.min(500, pollIntervalMs));
  }

  // If the redirect never returned to the deals page, load it ourselves so the
  // for-U XHRs fire and expose gateway headers.
  const pages = openPages(context, page);
  const onForU = pages.some((p) => safePageUrl(p).includes("/foru/"));
  if (!onForU && pages.length > 0) {
    log("Loading the for-U deals page to capture API headers...");
    try {
      await pages[0].goto(dealsUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    } catch (err) {
      if (browserIsGone(browser, context) || (isClosedTargetError(err) && browserIsGone(browser, context))) {
        throw new BrowserClosedError();
      }
      // Redirects can interrupt this navigation; header capture is best-effort.
    }
  }

  // Short settle window for /abs/pub/ requests (ends early once headers arrive).
  const settleEnd = Date.now() + headerSettleMs;
  while (Date.now() < settleEnd) {
    assertBrowserOpen(browser, context);
    if (Object.keys(captured.capturedHeaders).length > 0 && pageOnBanner(context, page, banner)) {
      // Give any remaining header-bearing requests a brief moment, then stop.
      await sleep(Math.min(750, headerSettleMs));
      break;
    }
    await sleep(Math.min(400, pollIntervalMs));
  }

  assertBrowserOpen(browser, context);

  try {
    const refreshed = await collectAllCookies(context, banner);
    cookies = { ...cookies, ...refreshed };
  } catch (err) {
    if (browserIsGone(browser, context) || isClosedTargetError(err)) throw new BrowserClosedError();
    if (!isTransientNavigationError(err)) throw err;
  }

  accessToken = extractAlbertsonsAccessToken(cookies) ?? captured.observedBearer ?? accessToken;
  storeId = extractAlbertsonsStoreId(cookies) ?? captured.observedStoreId ?? storeId;

  const userAgent = await readUserAgent(browser, context, page, captured.observedUserAgent);

  return { cookies, accessToken, storeId, userAgent };
}

/**
 * Opens a real visible Chromium browser so the user can complete sign-in,
 * captcha, MFA, and any cookie/verification modals manually once.
 * Automatically captures session cookies, storeId, User-Agent, and any
 * gateway/API headers observed on /abs/pub/ XHR calls.
 */
export async function runPlaywrightManualLogin(
  params: PlaywrightLoginParams,
): Promise<SessionData> {
  const { chromium } = await import("playwright");
  const log = params.onLog ?? ((msg: string) => console.log(msg));
  const timeoutMs = params.timeoutMs ?? 5 * 60 * 1000;
  const dealsUrl = params.banner.origin + "/foru/coupons-deals.html";

  log("Opening " + dealsUrl + " in Chromium...");
  log("Sign in manually (complete password, captcha, email/SMS MFA, and any modal).");
  log("This window will close automatically once your session and store info are captured.");

  const captured: CapturedRequestState = { capturedHeaders: {} };

  const browser = await chromium.launch({
    headless: params.headless ?? false,
    args: ["--disable-blink-features=AutomationControlled"],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
    });
    const page = await context.newPage();

    const onRequest = (req: { url(): string; headers(): Record<string, string> }) => {
      try {
        const url = req.url();
        const headers = req.headers();
        const ua = headers["user-agent"];
        if (ua && !captured.observedUserAgent) captured.observedUserAgent = ua;
        if (!url.includes("/abs/pub/")) return;

        try {
          const parsed = new URL(url);
          const sid = parsed.searchParams.get("storeId") ?? parsed.searchParams.get("storeid");
          if (sid) captured.observedStoreId = sid;
        } catch {
          // Ignore malformed URLs
        }

        for (const [key, value] of Object.entries(headers)) {
          const lower = key.toLowerCase();
          if (lower === "authorization" && value.toLowerCase().startsWith("bearer ")) {
            captured.observedBearer = value.slice(7).trim();
          } else if (CAPTURED_HEADER_NAMES.has(lower) && value) {
            captured.capturedHeaders[lower] = value;
          }
        }
      } catch {
        // Never let request inspection break login.
      }
    };

    context.on("request", onRequest);
    const noteTokenEndpoint = (url: string) => {
      try {
        const parsed = new URL(url);
        if (parsed.pathname.includes("/oauth2/") && parsed.pathname.includes("/v1/token")) {
          captured.tokenEndpoint = parsed.origin + parsed.pathname;
        }
        const clientId = parsed.searchParams.get("client_id");
        if (clientId) captured.clientId = clientId;
        const scope = parsed.searchParams.get("scope");
        if (scope) captured.tokenScope = scope;
      } catch {
        // ignore
      }
    };

    const onTokenRequest = (req: { url(): string; postData(): string | null }) => {
      try {
        const url = req.url();
        noteTokenEndpoint(url);
        if (!url.includes("/token") && !url.includes("/authorize")) return;
        const post = req.postData();
        if (!post) return;
        const params = new URLSearchParams(post);
        const clientId = params.get("client_id");
        if (clientId) captured.clientId = clientId;
        const scope = params.get("scope");
        if (scope) captured.tokenScope = scope;
        const refresh = params.get("refresh_token");
        if (refresh) captured.refreshToken = refresh;
      } catch {
        // ignore
      }
    };

    const onTokenResponse = (res: { url(): string; text(): Promise<string> }) => {
      void (async () => {
        try {
          const url = res.url();
          noteTokenEndpoint(url);
          if (!url.includes("/v1/token") && !url.includes("/token")) return;
          const text = await res.text();
          const json = JSON.parse(text) as Record<string, unknown>;
          if (typeof json["refresh_token"] === "string" && json["refresh_token"]) {
            captured.refreshToken = json["refresh_token"];
          }
          if (typeof json["access_token"] === "string" && json["access_token"]) {
            captured.observedBearer = captured.observedBearer ?? json["access_token"];
            const exp = expiryIsoFromToken(
              json["access_token"],
              typeof json["expires_in"] === "number" ? json["expires_in"] : undefined,
            );
            if (exp) captured.tokenExpiresAt = exp;
          }
          if (typeof json["scope"] === "string" && json["scope"]) captured.tokenScope = json["scope"];
        } catch {
          // Token responses may be unreadable or not JSON.
        }
      })();
    };

    context.on("request", onTokenRequest);
    context.on("response", onTokenResponse);


    try {
      await page.goto(dealsUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    } catch (err) {
      if (!browser.isConnected() || page.isClosed()) throw new BrowserClosedError();
      if (!isTransientNavigationError(err)) {
        log("Initial page load did not finish cleanly (" + errorMessage(err) + "). Continuing to watch for sign-in...");
      }
    }

    const watched = await watchForLogin({
      browser,
      context,
      page,
      banner: params.banner,
      dealsUrl,
      timeoutMs,
      captured,
      log,
    });


    const cookieRefresh = extractRefreshTokenFromCookies(watched.cookies);
    if (cookieRefresh) captured.refreshToken = captured.refreshToken ?? cookieRefresh;
    const shared = decodeJsonCookie(watched.cookies["SWY_SHARED_SESSION"]);
    if (shared && typeof shared["expiresAt"] === "string" && !captured.tokenExpiresAt) {
      captured.tokenExpiresAt = shared["expiresAt"];
    }

    for (const openPage of (() => {
      try {
        return context.pages().filter((pg) => !pg.isClosed());
      } catch {
        return [page];
      }
    })()) {
      try {
        const raw = await openPage.evaluate(() => {
          try {
            return localStorage.getItem("okta-token-storage");
          } catch {
            return null;
          }
        });
        const parsed = parseOktaTokenStorage(raw);
        if (parsed.refreshToken) captured.refreshToken = captured.refreshToken ?? parsed.refreshToken;
        if (parsed.clientId) captured.clientId = captured.clientId ?? parsed.clientId;
        if (parsed.tokenEndpoint) captured.tokenEndpoint = captured.tokenEndpoint ?? parsed.tokenEndpoint;
        if (parsed.tokenScope) captured.tokenScope = captured.tokenScope ?? parsed.tokenScope;
        if (parsed.expiresAtMs && !captured.tokenExpiresAt) {
          captured.tokenExpiresAt = new Date(parsed.expiresAtMs).toISOString();
        }
      } catch (err) {
        if (!isTransientNavigationError(err) && !isClosedTargetError(err)) {
          // Ignore storage read failures; cookies are the primary session source.
        }
      }
    }

    if (!captured.tokenExpiresAt) {
      captured.tokenExpiresAt = expiryIsoFromToken(watched.accessToken);
    }

    const now = new Date().toISOString();
    const session: SessionData = {
      account: params.account,
      adapter: params.adapter,
      banner: params.banner.id,
      storeId: watched.storeId,
      accessToken: watched.accessToken,
      userAgent: watched.userAgent,
      cookies: watched.cookies,
      capturedHeaders: captured.capturedHeaders,
      capturedAt: now,
      lastRefreshedAt: now,
    };
    if (captured.refreshToken) session.refreshToken = captured.refreshToken;
    if (captured.tokenEndpoint) session.tokenEndpoint = captured.tokenEndpoint;
    if (captured.clientId) session.clientId = captured.clientId;
    if (captured.tokenScope) session.tokenScope = captured.tokenScope;
    if (captured.tokenExpiresAt) session.tokenExpiresAt = captured.tokenExpiresAt;
    return session;
  } finally {
    try {
      await browser.close();
    } catch {
      // Already closed by the user.
    }
  }
}
