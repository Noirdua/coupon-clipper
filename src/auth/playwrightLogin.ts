import {
  extractAlbertsonsAccessToken,
  extractAlbertsonsStoreId,
} from "./sessionStore.js";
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

export interface PlaywrightLoginParams {
  account: string;
  adapter: string;
  banner: BannerInfo;
  timeoutMs?: number;
  headless?: boolean;
  onLog?: (message: string) => void;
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
  const dealsUrl = `${params.banner.origin}/foru/coupons-deals.html`;

  log(`Opening ${dealsUrl} in Chromium...`);
  log("Sign in manually (complete password, captcha, email/SMS MFA, and any modal).");
  log("This window will close automatically once your session and store info are captured.");

  const capturedHeaders: Record<string, string> = {};
  let observedStoreId: string | undefined;
  let observedBearer: string | undefined;

  const browser = await chromium.launch({
    headless: params.headless ?? false,
    args: ["--disable-blink-features=AutomationControlled"],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
    });
    const page = await context.newPage();

    page.on("request", (req) => {
      const url = req.url();
      if (!url.includes("/abs/pub/")) return;

      try {
        const parsed = new URL(url);
        const sid = parsed.searchParams.get("storeId") ?? parsed.searchParams.get("storeid");
        if (sid) observedStoreId = sid;
      } catch {
        // Ignore malformed URLs
      }

      const headers = req.headers();
      for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (lower === "authorization" && value.toLowerCase().startsWith("bearer ")) {
          observedBearer = value.slice(7).trim();
        } else if (CAPTURED_HEADER_NAMES.has(lower) && value) {
          capturedHeaders[lower] = value;
        }
      }
    });

    await page.goto(dealsUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });

    const deadline = Date.now() + timeoutMs;
    let cookies: Record<string, string> = {};
    let accessToken: string | undefined;
    let storeId: string | undefined;
    let navigatedToDealsAfterAuth = false;

    while (Date.now() < deadline) {
      const rawCookies = await context.cookies();
      const jar: Record<string, string> = {};
      for (const c of rawCookies) {
        jar[c.name] = c.value;
      }

      accessToken = extractAlbertsonsAccessToken(jar) ?? observedBearer;
      storeId = extractAlbertsonsStoreId(jar) ?? observedStoreId;

      if (accessToken && storeId) {
        cookies = jar;
        // If we haven't seen an /abs/pub/ request yet, ensure we visit the deals page briefly to capture gateway headers
        if (Object.keys(capturedHeaders).length === 0 && !navigatedToDealsAfterAuth) {
          navigatedToDealsAfterAuth = true;
          log("Session cookies detected — loading for-U deals page briefly to capture API headers...");
          try {
            if (!page.url().includes("/foru/")) {
              await page.goto(dealsUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
            }
            await page.waitForTimeout(3500);
          } catch {
            // Best-effort header capture
          }
          const refreshedCookies = await context.cookies();
          for (const c of refreshedCookies) {
            cookies[c.name] = c.value;
          }
          accessToken = extractAlbertsonsAccessToken(cookies) ?? observedBearer ?? accessToken;
          storeId = extractAlbertsonsStoreId(cookies) ?? observedStoreId ?? storeId;
        }
        break;
      }

      await page.waitForTimeout(1000);
    }

    if (!accessToken || !storeId) {
      throw new Error(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${params.banner.displayName} sign-in cookies (SWY_SHARED_SESSION & SWY_SHARED_SESSION_INFO).`,
      );
    }

    const userAgent = await page.evaluate(() => navigator.userAgent);
    const now = new Date().toISOString();

    return {
      account: params.account,
      adapter: params.adapter,
      banner: params.banner.id,
      storeId,
      accessToken,
      userAgent,
      cookies,
      capturedHeaders,
      capturedAt: now,
      lastRefreshedAt: now,
    };
  } finally {
    await browser.close();
  }
}
