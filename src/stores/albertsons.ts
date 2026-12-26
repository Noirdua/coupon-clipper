import crypto from "node:crypto";
import { parseDealPricing, normalizeItemKey } from "../deals/parser.js";
import {
  extractAlbertsonsAccessToken,
  extractAlbertsonsStoreId,
  formatCookieHeader,
  getResponseSetCookies,
  mergeSetCookies,
} from "../auth/sessionStore.js";
import {
  ALBERTSONS_OKTA_SESSION_REFRESH,
  ALBERTSONS_TOKEN_ENDPOINT,
  ALBERTSONS_TOKEN_SCOPE,
  ALBERTSONS_WEB_CLIENT_ID,
  USER_SESSION_SUBSCRIPTION_KEY,
  expiryIsoFromToken,
  extractRefreshTokenFromCookies,
  isAccessTokenNearExpiry,
  updateSharedSessionCookie,
} from "../auth/tokenRefresh.js";
import { runPlaywrightManualLogin } from "../auth/playwrightLogin.js";
import {
  ApiRequestError,
  RateLimitError,
  SessionExpiredError,
  type BannerInfo,
  type ClipOfferResult,
  type FetchOffersResult,
  type LoginOptions,
  type NormalizedOffer,
  type SessionData,
  type StoreAdapter,
} from "./types.js";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";

interface RawBannerDef {
  id: string;
  domain: string;
  displayName: string;
  aliases?: string[];
}

const RAW_BANNERS: RawBannerDef[] = [
  { id: "safeway", domain: "safeway", displayName: "Safeway" },
  { id: "albertsons", domain: "albertsons", displayName: "Albertsons" },
  { id: "vons", domain: "vons", displayName: "Vons" },
  { id: "jewelosco", domain: "jewelosco", displayName: "Jewel-Osco", aliases: ["jewel-osco", "jewel"] },
  { id: "acme", domain: "acmemarkets", displayName: "Acme", aliases: ["acmemarkets"] },
  { id: "shaws", domain: "shaws", displayName: "Shaw's", aliases: ["shaw's"] },
  { id: "starmarket", domain: "starmarket", displayName: "Star Market", aliases: ["star-market"] },
  { id: "pavilions", domain: "pavilions", displayName: "Pavilions" },
  { id: "randalls", domain: "randalls", displayName: "Randalls" },
  { id: "tomthumb", domain: "tomthumb", displayName: "Tom Thumb", aliases: ["tom-thumb"] },
  { id: "carrsqc", domain: "carrsqc", displayName: "Carrs", aliases: ["carrs"] },
  { id: "haggen", domain: "haggen", displayName: "Haggen" },
  { id: "andronicos", domain: "andronicos", displayName: "Andronico's", aliases: ["andronico's"] },
  { id: "balduccis", domain: "balduccis", displayName: "Balducci's", aliases: ["balducci's"] },
  { id: "kingsfoodmarkets", domain: "kingsfoodmarkets", displayName: "Kings", aliases: ["kings"] },
  { id: "albertsonsmarket", domain: "shopalbertsonsmarket", displayName: "Albertsons Market", aliases: ["shopalbertsonsmarket"] },
  { id: "amigosunited", domain: "shopamigos", displayName: "Amigos", aliases: ["shopamigos", "amigos"] },
  { id: "marketstreetunited", domain: "shopmarketstreet", displayName: "Market Street", aliases: ["shopmarketstreet"] },
  { id: "unitedsupermarkets", domain: "shopunitedsupermarkets", displayName: "United Supermarkets", aliases: ["shopunitedsupermarkets"] },
];

export const ALBERTSONS_BANNERS: BannerInfo[] = RAW_BANNERS.map((b) => ({
  id: b.id,
  domain: b.domain,
  displayName: b.displayName,
  aliases: b.aliases ?? [],
  origin: `https://www.${b.domain}.com`,
}));

export function resolveAlbertsonsBanner(input: string): BannerInfo {
  const key = input.trim().toLowerCase().replace(/^www\./, "").replace(/\.com$/, "");
  const match = ALBERTSONS_BANNERS.find(
    (b) =>
      b.id === key ||
      b.domain === key ||
      b.displayName.toLowerCase() === key ||
      b.aliases.includes(key),
  );
  if (!match) {
    const valid = ALBERTSONS_BANNERS.map((b) => b.id).join(", ");
    throw new Error(`Unknown Albertsons banner "${input}". Valid banners: ${valid}`);
  }
  return match;
}

export interface RawAlbertsonsOffer {
  offerId?: string | number;
  status?: string;
  name?: string;
  description?: string;
  startDate?: string | number;
  endDate?: string | number;
  offerPrice?: string;
  offerPgm?: string;
  categoryType?: string;
  category?: string;
  image?: string;
  brand?: string;
  priceTitle?: string;
  priceSubTitle?: string;
  regularPrice?: number | string;
  salePrice?: number | string;
  [key: string]: unknown;
}

function parseEpochDate(val: string | number | undefined): string | null {
  if (val === undefined || val === null || val === "") return null;
  const num = typeof val === "number" ? val : Number(val);
  if (Number.isFinite(num) && num > 1_000_000_000) {
    const ms = num < 10_000_000_000 ? num * 1000 : num;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof val === "string") {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return null;
}

function parseOptionalNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number.parseFloat(val.replace(/[^0-9.]/g, ""));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function normalizeAlbertsonsOffer(
  raw: RawAlbertsonsOffer,
  bannerId: string,
  storeId: string,
): NormalizedOffer {
  const offerId = String(raw.offerId ?? "");
  const title = (raw.name ?? "").trim() || `Offer ${offerId}`;
  const description = (raw.description ?? "").trim();
  const brand = (raw.brand ?? "").trim();
  const category = (raw.category ?? raw.categoryType ?? "Uncategorized").trim() || "Uncategorized";
  const offerType = (raw.offerPgm ?? "SC").trim() || "SC";
  const offerPriceText = (raw.offerPrice ?? raw.priceTitle ?? "").trim();

  const pricing = parseDealPricing({
    offerPrice: offerPriceText,
    title,
    description: [description, raw.priceSubTitle ?? ""].filter(Boolean).join(" "),
    regularPriceHint: parseOptionalNumber(raw.regularPrice),
    salePriceHint: parseOptionalNumber(raw.salePrice),
  });

  const itemKey = normalizeItemKey(brand, title);

  return {
    offerId,
    storeId,
    banner: bannerId,
    title,
    description,
    brand,
    category,
    offerType,
    offerPriceText,
    regularPrice: pricing.regularPrice,
    salePrice: pricing.salePrice,
    discountAmount: pricing.discountAmount,
    discountPercent: pricing.discountPercent,
    minQty: pricing.minQty,
    dealScore: pricing.dealScore,
    itemKey,
    startDate: parseEpochDate(raw.startDate),
    endDate: parseEpochDate(raw.endDate),
    clipped: (raw.status ?? "").toUpperCase() === "C",
    imageUrl: typeof raw.image === "string" && raw.image.trim() ? raw.image.trim() : null,
    rawJson: JSON.stringify(raw),
  };
}

function parseRetryAfterMs(headers: Headers): number {
  const raw = headers.get("retry-after");
  if (!raw) return 5000;
  const secs = Number.parseFloat(raw);
  if (Number.isFinite(secs) && secs > 0) return Math.min(60_000, Math.round(secs * 1000));
  const dateMs = Date.parse(raw);
  if (!Number.isNaN(dateMs)) {
    return Math.max(1000, Math.min(60_000, dateMs - Date.now()));
  }
  return 5000;
}

export interface AlbertsonsAdapterOptions {
  fetchFn?: typeof fetch;
  loginFn?: typeof runPlaywrightManualLogin;
}

export class AlbertsonsAdapter implements StoreAdapter {
  readonly id = "albertsons";
  readonly displayName = "Safeway / Albertsons (for U)";
  private readonly fetchFn: typeof fetch;
  private readonly loginFn: typeof runPlaywrightManualLogin;

  constructor(options?: AlbertsonsAdapterOptions) {
    this.fetchFn = options?.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.loginFn = options?.loginFn ?? runPlaywrightManualLogin;
  }

  resolveBanner(banner: string): BannerInfo {
    return resolveAlbertsonsBanner(banner);
  }

  listBanners(): BannerInfo[] {
    return [...ALBERTSONS_BANNERS];
  }

  async login(options: LoginOptions): Promise<SessionData> {
    const banner = this.resolveBanner(options.banner);
    return this.loginFn({
      account: options.account,
      adapter: this.id,
      banner,
      timeoutMs: options.timeoutMs,
      headless: options.headless,
    });
  }

  private resolveSessionAuth(session: SessionData): { accessToken: string; storeId: string } {
    const accessToken = session.accessToken || extractAlbertsonsAccessToken(session.cookies);
    const storeId = session.storeId || extractAlbertsonsStoreId(session.cookies);
    if (!accessToken) {
      throw new SessionExpiredError(
        "Session is missing an access token. Run 'npm run cli -- login' to sign in again.",
      );
    }
    if (!storeId) {
      throw new SessionExpiredError(
        "Session is missing a storeId. Run 'npm run cli -- login' and select your store.",
      );
    }
    return { accessToken, storeId };
  }

  private applyResponseCookies(session: SessionData, response: Response): SessionData {
    const setCookies = getResponseSetCookies(response.headers);
    const now = new Date().toISOString();
    if (setCookies.length === 0) {
      return { ...session, lastUsedAt: now };
    }
    const { cookies, changed } = mergeSetCookies(session.cookies, setCookies);
    const nextToken = extractAlbertsonsAccessToken(cookies) ?? session.accessToken;
    const nextStoreId = extractAlbertsonsStoreId(cookies) ?? session.storeId;
    return {
      ...session,
      cookies,
      accessToken: nextToken,
      storeId: nextStoreId,
      lastUsedAt: now,
      lastRefreshedAt: changed ? now : session.lastRefreshedAt,
    };
  }

  private checkResponseStatus(response: Response, endpointName: string): void {
    if (response.status === 401 || response.status === 403) {
      throw new SessionExpiredError(
        `${endpointName} returned HTTP ${response.status} (session expired or blocked). Run 'npm run cli -- login' to refresh your session.`,
        response.status,
      );
    }
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(response.headers);
      throw new RateLimitError(`${endpointName} rate limited (HTTP 429)`, retryAfterMs);
    }
    if (!response.ok) {
      throw new ApiRequestError(`${endpointName} failed with HTTP ${response.status}`, response.status);
    }
  }

  private buildBaseHeaders(session: SessionData, banner: BannerInfo, accessToken: string): Record<string, string> {
    const captured = session.capturedHeaders ?? {};
    const headers: Record<string, string> = {
      Accept: "application/json, text/plain, */*",
      Authorization: `Bearer ${accessToken}`,
      DNT: "1",
      "User-Agent": session.userAgent || DEFAULT_USER_AGENT,
      "X-SWY_API_KEY": captured["x-swy_api_key"] || captured["x-swy-api-key"] || "emjou",
      "X-SWY_BANNER": captured["x-swy_banner"] || captured["x-swy-banner"] || banner.domain,
      "X-SWY_VERSION": captured["x-swy_version"] || captured["x-swy-version"] || "1.1",
      "X-SWY-APPLICATION-TYPE": captured["x-swy-application-type"] || "web",
      Origin: banner.origin,
      Referer: `${banner.origin}/foru/coupons-deals.html`,
    };

    const cookieHeader = formatCookieHeader(session.cookies);
    if (cookieHeader) {
      headers["Cookie"] = cookieHeader;
    }

    // Replay any captured gateway headers (e.g. Ocp-Apim-Subscription-Key, x-ibm-client-id/secret)
    for (const key of [
      "ocp-apim-subscription-key",
      "x-ibm-client-id",
      "x-ibm-client-secret",
    ]) {
      if (captured[key]) {
        headers[key] = captured[key];
      }
    }

    return headers;
  }


  private refreshTokenOf(session: SessionData): string | undefined {
    return session.refreshToken || extractRefreshTokenFromCookies(session.cookies);
  }

  private async ensureFreshSession(session: SessionData): Promise<SessionData> {
    if (!isAccessTokenNearExpiry(session)) return session;
    try {
      return await this.refreshSession(session);
    } catch (err) {
      // If the token is merely near expiry and refresh fails, still try the request.
      // If it is already expired, surface the refresh failure.
      const exp = session.tokenExpiresAt ? Date.parse(session.tokenExpiresAt) : Number.NaN;
      const jwtExpired = isAccessTokenNearExpiry(session, Date.now(), 0);
      if (jwtExpired || (Number.isFinite(exp) && exp <= Date.now())) throw err;
      return session;
    }
  }

  async refreshSession(session: SessionData): Promise<SessionData> {
    const refreshToken = this.refreshTokenOf(session);
    const errors: string[] = [];

    if (refreshToken) {
      try {
        return await this.refreshWithOktaToken(session, refreshToken);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    try {
      return await this.refreshWithSiteSession(session);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    const prefix = refreshToken
      ? "Automatic token refresh failed"
      : "No refresh token was saved, and cookie-based session refresh failed";
    throw new SessionExpiredError(
      prefix + ": " + errors.join(" | ") + '. Run "npm run cli -- login" on a desktop browser, then upload the new session if this is the Pi.',
    );
  }

  private async refreshWithOktaToken(session: SessionData, refreshToken: string): Promise<SessionData> {
    const banner = this.resolveBanner(session.banner);
    const endpoint = session.tokenEndpoint || ALBERTSONS_TOKEN_ENDPOINT;
    const clientId = session.clientId || ALBERTSONS_WEB_CLIENT_ID;
    const scope = session.tokenScope || ALBERTSONS_TOKEN_SCOPE;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      scope,
    });

    const response = await this.fetchFn(endpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": session.userAgent || DEFAULT_USER_AGENT,
        Origin: banner.origin,
        Referer: banner.origin + "/",
      },
      body: body.toString(),
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error("Okta token refresh returned HTTP " + response.status);
    }
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error("Okta token refresh returned non-JSON");
    }
    const accessToken = typeof json["access_token"] === "string" ? json["access_token"] : "";
    if (!accessToken) {
      throw new Error("Okta token refresh response did not include access_token");
    }
    const nextRefresh =
      typeof json["refresh_token"] === "string" && json["refresh_token"]
        ? json["refresh_token"]
        : refreshToken;
    const expiresIn = typeof json["expires_in"] === "number" ? json["expires_in"] : undefined;
    const now = new Date().toISOString();
    const cookies = updateSharedSessionCookie(session.cookies, {
      accessToken,
      refreshToken: nextRefresh,
    });
    return {
      ...session,
      cookies,
      accessToken,
      refreshToken: nextRefresh,
      tokenEndpoint: endpoint,
      clientId,
      tokenScope: scope,
      tokenExpiresAt: expiryIsoFromToken(accessToken, expiresIn) ?? session.tokenExpiresAt,
      lastRefreshedAt: now,
      lastUsedAt: now,
    };
  }

  private tokenFromUserInfo(body: unknown): string | undefined {
    if (!body || typeof body !== "object") return undefined;
    const rec = body as Record<string, unknown>;
    for (const key of ["SWY_SHOP_TOKEN", "accessToken", "access_token"]) {
      if (typeof rec[key] === "string" && (rec[key] as string).length > 20) {
        return rec[key] as string;
      }
    }
    return undefined;
  }

  private async refreshWithSiteSession(session: SessionData): Promise<SessionData> {
    const banner = this.resolveBanner(session.banner);
    let current = session;
    const before = current.accessToken || extractAlbertsonsAccessToken(current.cookies);

    const cookieHeaders = (): Record<string, string> => {
      const headers: Record<string, string> = {
        Accept: "application/json, text/plain, */*",
        "User-Agent": current.userAgent || DEFAULT_USER_AGENT,
        Origin: banner.origin,
        Referer: banner.origin + "/loyalty/coupons-deals",
      };
      const cookieHeader = formatCookieHeader(current.cookies);
      if (cookieHeader) headers["Cookie"] = cookieHeader;
      return headers;
    };

    try {
      const life = await this.fetchFn(ALBERTSONS_OKTA_SESSION_REFRESH, {
        method: "POST",
        headers: cookieHeaders(),
      });
      current = this.applyResponseCookies(current, life);
    } catch {
      // Continue to userinfo even if the Okta session refresh call fails.
    }

    const rand = Math.floor(100000 + Math.random() * 900000);
    const userInfoUrl =
      banner.origin +
      "/bin/safeway/unified/userinfo?rand=" +
      rand +
      "&banner=" +
      encodeURIComponent(banner.domain);
    const info = await this.fetchFn(userInfoUrl, {
      method: "GET",
      headers: cookieHeaders(),
    });
    current = this.applyResponseCookies(current, info);

    let bodyToken: string | undefined;
    if (info.ok) {
      const text = await info.text();
      try {
        bodyToken = this.tokenFromUserInfo(JSON.parse(text));
      } catch {
        bodyToken = undefined;
      }
    }

    let nextToken =
      bodyToken ||
      extractAlbertsonsAccessToken(current.cookies) ||
      current.accessToken;

    if ((!nextToken || nextToken === before) && info.status !== 401 && info.status !== 403) {
      const sessionInfo = await this.fetchFn(
        banner.origin + "/abs/int/usersession/api/v1/session/info",
        {
          method: "GET",
          headers: {
            ...cookieHeaders(),
            "ocp-apim-subscription-key": USER_SESSION_SUBSCRIPTION_KEY,
          },
        },
      );
      current = this.applyResponseCookies(current, sessionInfo);
      if (sessionInfo.ok) {
        try {
          bodyToken = this.tokenFromUserInfo(JSON.parse(await sessionInfo.text())) ?? bodyToken;
        } catch {
          // ignore
        }
      }
      nextToken =
        bodyToken ||
        extractAlbertsonsAccessToken(current.cookies) ||
        current.accessToken;
    }

    if (!nextToken) {
      throw new Error("Site session refresh did not return an access token (userinfo HTTP " + info.status + ")");
    }
    if ((info.status === 401 || info.status === 403) && nextToken === before) {
      throw new Error("Site session refresh was rejected (userinfo HTTP " + info.status + ")");
    }

    const stillExpired = isAccessTokenNearExpiry({ ...current, accessToken: nextToken }, Date.now(), 0);
    if (stillExpired) {
      throw new Error("Site session refresh did not issue a fresh access token");
    }
    if (nextToken === before && isAccessTokenNearExpiry({ ...current, accessToken: before }, Date.now(), 0)) {
      throw new Error("Site session refresh left the expired access token unchanged");
    }

    const now = new Date().toISOString();
    const cookies = updateSharedSessionCookie(current.cookies, { accessToken: nextToken });
    return {
      ...current,
      cookies,
      accessToken: nextToken,
      tokenExpiresAt: expiryIsoFromToken(nextToken) ?? current.tokenExpiresAt,
      lastRefreshedAt: now,
      lastUsedAt: now,
    };
  }

  async isSessionValid(session: SessionData): Promise<boolean> {
    const result = await this.verifySession(session);
    return result.valid;
  }

  async verifySession(session: SessionData): Promise<{ valid: boolean; session: SessionData }> {
    try {
      const result = await this.fetchOffers(session);
      return { valid: true, session: result.updatedSession };
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        return { valid: false, session: err.session ?? session };
      }
      throw err;
    }
  }

  private async fetchOffersOnce(session: SessionData): Promise<FetchOffersResult> {
    const banner = this.resolveBanner(session.banner);
    const { accessToken, storeId } = this.resolveSessionAuth(session);
    const rand = Math.floor(100000 + Math.random() * 900000);
    const url = `${banner.origin}/abs/pub/xapi/offers/companiongalleryoffer?storeId=${encodeURIComponent(storeId)}&rand=${rand}&includeRedmBonusPathFPOffers=true`;

    const headers = this.buildBaseHeaders(session, banner, accessToken);
    headers["Content-Type"] = "application/vnd.safeway.v2+json";

    const response = await this.fetchFn(url, {
      method: "GET",
      headers,
    });

    this.checkResponseStatus(response, "Fetch offers");
    const updatedSession = this.applyResponseCookies(session, response);
    const body = (await response.json()) as Record<string, unknown>;

    let rawList: RawAlbertsonsOffer[] = [];
    if (Array.isArray(body["companionGalleryOfferList"])) {
      rawList = body["companionGalleryOfferList"] as RawAlbertsonsOffer[];
    } else if (body["companionGalleryOffer"] && typeof body["companionGalleryOffer"] === "object") {
      rawList = Object.values(body["companionGalleryOffer"] as Record<string, RawAlbertsonsOffer>);
    } else {
      throw new ApiRequestError(
        "Unexpected Albertsons offers payload (missing companionGalleryOffer / companionGalleryOfferList).",
      );
    }

    const offers = rawList
      .filter((o) => o && o.offerId !== undefined && o.offerId !== null)
      .map((o) => normalizeAlbertsonsOffer(o, banner.id, storeId));

    return { offers, updatedSession };
  }

  async fetchOffers(session: SessionData): Promise<FetchOffersResult> {
    let current = await this.ensureFreshSession(session);
    try {
      return await this.fetchOffersOnce(current);
    } catch (err) {
      if (!(err instanceof SessionExpiredError)) throw err;
      try {
        current = await this.refreshSession(current);
      } catch (refreshErr) {
        if (refreshErr instanceof SessionExpiredError) {
          refreshErr.session = current;
          throw refreshErr;
        }
        throw refreshErr;
      }
      try {
        return await this.fetchOffersOnce(current);
      } catch (retryErr) {
        if (retryErr instanceof SessionExpiredError) retryErr.session = current;
        throw retryErr;
      }
    }
  }

  private async clipOfferOnce(session: SessionData, offer: NormalizedOffer): Promise<ClipOfferResult> {
    const banner = this.resolveBanner(session.banner);
    const { accessToken, storeId } = this.resolveSessionAuth(session);
    const url = `${banner.origin}/abs/pub/web/j4u/api/offers/clip?storeId=${encodeURIComponent(storeId)}`;

    const headers = this.buildBaseHeaders(session, banner, accessToken);
    headers["Content-Type"] = "application/json";
    headers["swy_sso_token"] = accessToken;
    headers["x-swyconsumerdirectorypro"] = accessToken;
    headers["x-swy-correlation-id"] = crypto.randomUUID();

    const payload = {
      items: [
        { clipType: "C", itemId: offer.offerId, itemType: offer.offerType || "SC" },
        { clipType: "L", itemId: offer.offerId, itemType: offer.offerType || "SC" },
      ],
    };

    const response = await this.fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    this.checkResponseStatus(response, `Clip offer ${offer.offerId}`);
    const updatedSession = this.applyResponseCookies(session, response);
    const body = (await response.json()) as {
      items?: Array<{ status?: number; clipId?: string | number }>;
    };

    const items = Array.isArray(body.items) ? body.items : [];
    const clipped = items.length > 0 && items.every((i) => i.status === 1);
    const clipId = items[0]?.clipId !== undefined ? String(items[0].clipId) : undefined;

    if (!clipped) {
      throw new ApiRequestError(
        `Clip response did not confirm success for offer ${offer.offerId}: ${JSON.stringify(body)}`,
      );
    }

    return {
      offerId: offer.offerId,
      clipped: true,
      clipId,
      updatedSession,
    };
  }

  async clipOffer(session: SessionData, offer: NormalizedOffer): Promise<ClipOfferResult> {
    let current = await this.ensureFreshSession(session);
    try {
      return await this.clipOfferOnce(current, offer);
    } catch (err) {
      if (!(err instanceof SessionExpiredError)) throw err;
      try {
        current = await this.refreshSession(current);
      } catch (refreshErr) {
        if (refreshErr instanceof SessionExpiredError) refreshErr.session = current;
        throw refreshErr;
      }
      try {
        return await this.clipOfferOnce(current, offer);
      } catch (retryErr) {
        if (retryErr instanceof SessionExpiredError) retryErr.session = current;
        throw retryErr;
      }
    }
  }
}
