export interface BannerInfo {
  id: string;
  domain: string;
  displayName: string;
  aliases: string[];
  origin: string;
}

export interface SessionData {
  account: string;
  adapter: string;
  banner: string;
  storeId: string;
  accessToken?: string;
  userAgent: string;
  cookies: Record<string, string>;
  capturedHeaders: Record<string, string>;
  capturedAt: string;
  lastUsedAt?: string;
  lastRefreshedAt?: string;
  refreshToken?: string;
  tokenEndpoint?: string;
  clientId?: string;
  tokenScope?: string;
  tokenExpiresAt?: string;
}

export interface NormalizedOffer {
  offerId: string;
  storeId: string;
  banner: string;
  title: string;
  description: string;
  brand: string;
  category: string;
  offerType: string;
  offerPriceText: string;
  regularPrice: number | null;
  salePrice: number | null;
  discountAmount: number | null;
  discountPercent: number | null;
  minQty: number;
  dealScore: number;
  itemKey: string;
  startDate: string | null;
  endDate: string | null;
  clipped: boolean;
  imageUrl: string | null;
  rawJson: string;
}

export interface FetchOffersResult {
  offers: NormalizedOffer[];
  updatedSession: SessionData;
}

export interface ClipOfferResult {
  offerId: string;
  clipped: boolean;
  clipId?: string;
  updatedSession: SessionData;
}

export class SessionExpiredError extends Error {
  readonly statusCode: number;
  session?: SessionData;
  constructor(message: string, statusCode = 401) {
    super(message);
    this.name = "SessionExpiredError";
    this.statusCode = statusCode;
  }
}

export class RateLimitError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = 5000) {
    super(message);
    this.name = "RateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class ApiRequestError extends Error {
  readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "ApiRequestError";
    this.statusCode = statusCode;
  }
}

export interface LoginOptions {
  account: string;
  banner: string;
  timeoutMs?: number;
  headless?: boolean;
}

export interface StoreAdapter {
  readonly id: string;
  readonly displayName: string;
  resolveBanner(banner: string): BannerInfo;
  listBanners(): BannerInfo[];
  login(options: LoginOptions): Promise<SessionData>;
  isSessionValid(session: SessionData): Promise<boolean>;
  verifySession?(session: SessionData): Promise<{ valid: boolean; session: SessionData }>;
  refreshSession?(session: SessionData): Promise<SessionData>;
  fetchOffers(session: SessionData): Promise<FetchOffersResult>;
  clipOffer(session: SessionData, offer: NormalizedOffer): Promise<ClipOfferResult>;
}
