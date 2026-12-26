import { describe, expect, it } from "vitest";
import {
  BrowserClosedError,
  collectAllCookies,
  isTransientNavigationError,
  watchForLogin,
  type CapturedRequestState,
  type CookieLike,
  type LoginBrowserLike,
  type LoginContextLike,
  type LoginPageLike,
} from "../src/auth/playwrightLogin.js";
import { resolveAlbertsonsBanner } from "../src/stores/albertsons.js";

const banner = resolveAlbertsonsBanner("safeway");

function sessionCookies(): CookieLike[] {
  return [
    {
      name: "SWY_SHARED_SESSION",
      value: encodeURIComponent(JSON.stringify({ accessToken: "tok-live" })),
      domain: ".safeway.com",
    },
    {
      name: "SWY_SHARED_SESSION_INFO",
      value: encodeURIComponent(JSON.stringify({ info: { J4U: { storeId: "1524" } } })),
      domain: "www.safeway.com",
    },
  ];
}

class FakePage implements LoginPageLike {
  closed = false;
  currentUrl = "https://www.safeway.com/foru/coupons-deals.html";
  evaluateCalls = 0;
  evaluateFailures = 0;
  gotoCalls: string[] = [];

  url(): string {
    return this.currentUrl;
  }
  isClosed(): boolean {
    return this.closed;
  }
  async goto(url: string): Promise<unknown> {
    this.gotoCalls.push(url);
    this.currentUrl = url;
    return null;
  }
  async evaluate<T>(_fn: () => T): Promise<T> {
    this.evaluateCalls++;
    if (this.evaluateFailures > 0) {
      this.evaluateFailures--;
      throw new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation");
    }
    return "Mozilla/5.0 FakeChrome" as T;
  }
}

class FakeContext implements LoginContextLike {
  cookieReads = 0;
  urlQueries: Array<string | string[] | undefined> = [];
  cookiesByCall: CookieLike[][] = [];
  pageList: FakePage[];

  constructor(pages: FakePage[]) {
    this.pageList = pages;
  }

  pages(): LoginPageLike[] {
    return this.pageList;
  }

  async cookies(urls?: string | string[]): Promise<CookieLike[]> {
    this.urlQueries.push(urls);
    const idx = Math.min(this.cookieReads, this.cookiesByCall.length - 1);
    this.cookieReads++;
    return this.cookiesByCall[Math.max(0, idx)] ?? [];
  }
}

class FakeBrowser implements LoginBrowserLike {
  connected = true;
  isConnected(): boolean {
    return this.connected;
  }
}

describe("playwright login watcher", () => {
  it("recognizes navigation-destroyed execution contexts as transient", () => {
    expect(
      isTransientNavigationError(
        new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation"),
      ),
    ).toBe(true);
    expect(isTransientNavigationError(new Error("something else"))).toBe(false);
  });

  it("retries user-agent reads across SSO redirects and captures the session", async () => {
    const page = new FakePage();
    page.currentUrl = "https://albertsons.okta.com/login";
    page.evaluateFailures = 2;
    const context = new FakeContext([page]);
    context.cookiesByCall = [[], sessionCookies(), sessionCookies()];
    const browser = new FakeBrowser();
    const captured: CapturedRequestState = {
      capturedHeaders: { "x-swy_api_key": "emjou" },
    };

    const resultPromise = watchForLogin({
      browser,
      context,
      page,
      banner,
      dealsUrl: "https://www.safeway.com/foru/coupons-deals.html",
      timeoutMs: 8000,
      captured,
      pollIntervalMs: 20,
      headerSettleMs: 80,
      returnToBannerWaitMs: 400,
    });

    setTimeout(() => {
      page.currentUrl = "https://www.safeway.com/foru/coupons-deals.html";
    }, 60);

    const result = await resultPromise;
    expect(result.accessToken).toBe("tok-live");
    expect(result.storeId).toBe("1524");
    expect(result.userAgent).toBe("Mozilla/5.0 FakeChrome");
    expect(page.evaluateCalls).toBeGreaterThanOrEqual(3);
    expect(context.urlQueries.some((q) => Array.isArray(q) && q.some((u) => u.includes("safeway.com")))).toBe(true);
  });

  it("prefers banner-domain cookies when the same name exists on another domain", async () => {
    const context = new FakeContext([new FakePage()]);
    context.cookiesByCall = [
      [
        { name: "SWY_SHARED_SESSION", value: "sso-value", domain: "albertsons.okta.com" },
        {
          name: "SWY_SHARED_SESSION",
          value: encodeURIComponent(JSON.stringify({ accessToken: "banner-token" })),
          domain: ".safeway.com",
        },
      ],
    ];
    const jar = await collectAllCookies(context, banner);
    expect(decodeURIComponent(jar["SWY_SHARED_SESSION"])).toContain("banner-token");
  });

  it("fails cleanly when the user closes the browser", async () => {
    const page = new FakePage();
    const context = new FakeContext([page]);
    context.cookiesByCall = [[]];
    const browser = new FakeBrowser();
    browser.connected = false;

    await expect(
      watchForLogin({
        browser,
        context,
        page,
        banner,
        dealsUrl: "https://www.safeway.com/foru/coupons-deals.html",
        timeoutMs: 2000,
        captured: { capturedHeaders: {} },
        pollIntervalMs: 20,
        headerSettleMs: 20,
        returnToBannerWaitMs: 20,
      }),
    ).rejects.toBeInstanceOf(BrowserClosedError);
  });

  it("fails cleanly when every page is closed", async () => {
    const page = new FakePage();
    page.closed = true;
    const context = new FakeContext([page]);
    context.cookiesByCall = [[]];
    const browser = new FakeBrowser();

    await expect(
      watchForLogin({
        browser,
        context,
        page,
        banner,
        dealsUrl: "https://www.safeway.com/foru/coupons-deals.html",
        timeoutMs: 2000,
        captured: { capturedHeaders: {} },
        pollIntervalMs: 20,
      }),
    ).rejects.toThrow(/browser window was closed/i);
  });
});
