/**
 * Authentication: obtain and cache an Overleaf session by manual browser login.
 *
 * Overleaf's login is protected by reCAPTCHA (and may use SSO/2FA), so Claudeleaf does not
 * automate credentials. `login` opens a real browser and waits for the user to sign in by
 * hand; once in, it extracts and caches the session cookie. The lightweight fetch/WebSocket
 * layers then reuse it.
 */

import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core"; // type-only: erased, so the module isn't loaded

import type { Config } from "./config.js";
import { AuthError, ConnectionError } from "./errors.js";
import type { Cookies } from "./types.js";
import { sleep } from "./util.js";

const SESSION_COOKIE_NAMES = ["overleaf_session2", "overleaf.sid", "sharelatex.sid"];
const RELEVANT_COOKIES = [...SESSION_COOKIE_NAMES, "deviceHistory"];
const USER_ID_RE = /name="ol-user_id"\s+content="([^"]+)"/;

function hasSessionCookie(cookies: Cookies): boolean {
  return SESSION_COOKIE_NAMES.some((name) => Boolean(cookies[name]));
}

export function cookieHeader(cookies: Cookies): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

export function loadCachedCookies(config: Config): Cookies | null {
  try {
    const data = JSON.parse(fs.readFileSync(config.sessionPath, "utf8")) as {
      cookies?: Cookies;
    };
    if (data.cookies && hasSessionCookie(data.cookies)) return data.cookies;
  } catch {
    /* missing or unreadable */
  }
  return null;
}

export function saveCookies(config: Config, cookies: Cookies): void {
  const file = config.sessionPath;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
  const payload = JSON.stringify({ baseUrl: config.baseUrl, cookies }, null, 2);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, payload, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * What Overleaf said about a session: `valid`; `invalid` (it clearly rejected the cookies - a
 * redirect to login, 401/403, or a login page); or `unavailable` (rate limiting, a server error
 * or a network failure - the session may well be fine, so this must NOT be read as "expired").
 */
export type SessionCheck = "valid" | "invalid" | "unavailable";

export interface CheckOptions {
  /** Attempts before giving up on a transient failure (default 3). */
  attempts?: number;
  /** Base back-off in ms, multiplied by the attempt number (default 500). */
  baseDelayMs?: number;
}

/** Ask the dashboard whether the cookies grant access, retrying transient failures. */
export async function checkSession(
  config: Config,
  cookies: Cookies,
  { attempts = 3, baseDelayMs = 500 }: CheckOptions = {},
): Promise<SessionCheck> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let wait = baseDelayMs * attempt;
    try {
      const res = await fetch(`${config.baseUrl}/project`, {
        headers: { Cookie: cookieHeader(cookies), "User-Agent": config.userAgent },
        redirect: "manual",
        signal: AbortSignal.timeout(config.requestTimeout * 1000),
      });
      if (res.status === 200) {
        const m = USER_ID_RE.exec(await res.text());
        return m && m[1] ? "valid" : "invalid"; // a 200 without a user id is the login page
      }
      if ((res.status >= 300 && res.status < 400) || res.status === 401 || res.status === 403) return "invalid";
      const retryAfter = Number(res.headers.get("retry-after"));
      if (retryAfter > 0) wait = Math.min(retryAfter * 1000, 5000);
    } catch {
      /* network error or timeout: transient */
    }
    if (attempt < attempts) await sleep(wait);
  }
  return "unavailable";
}

/** True if the cookies grant authenticated access to the account dashboard. */
export async function validateCookies(config: Config, cookies: Cookies, opts?: CheckOptions): Promise<boolean> {
  return (await checkSession(config, cookies, opts)) === "valid";
}

function extractCookies(
  raw: { name: string; value: string; domain: string }[],
  config: Config,
): Cookies {
  const host = config.cookieDomain;
  const all: Cookies = {};
  for (const c of raw) {
    const domain = c.domain.replace(/^\./, "");
    if (host === domain || host.endsWith(domain) || domain.endsWith(host)) {
      all[c.name] = c.value;
    }
  }
  const filtered: Cookies = {};
  for (const k of RELEVANT_COOKIES) if (all[k] !== undefined) filtered[k] = all[k];
  return Object.keys(filtered).length ? filtered : all;
}

async function loggedIn(page: Page): Promise<boolean> {
  try {
    // String expression so this file needs no DOM lib types (it runs in the browser).
    const uid = (await page.evaluate(
      `(document.querySelector('meta[name="ol-user_id"]') || {}).content || ''`,
    )) as string;
    return Boolean(uid) && !page.url().includes("/login");
  } catch {
    return false;
  }
}

/** Open a browser, wait for the user to sign in by hand, return session cookies. */
export async function browserLogin(config: Config): Promise<Cookies> {
  const profile = config.browserProfile;
  fs.mkdirSync(profile, { recursive: true });

  // Loaded only here (lazily), so the SDK/CLI/MCP stay lightweight when not logging in.
  const { chromium } = await import("playwright-core");
  const launchOpts = {
    headless: false,
    args: ["--disable-blink-features=AutomationControlled"],
    viewport: { width: 1280, height: 860 },
  };
  // Drive the user's real, installed browser — the reliable way past Overleaf's reCAPTCHA
  // (and it needs no Playwright browser download). Try Chrome, then Edge, then any
  // Playwright-managed Chromium the user may have installed.
  let ctx;
  let lastErr: unknown;
  for (const channel of ["chrome", "msedge"]) {
    try {
      ctx = await chromium.launchPersistentContext(profile, { channel, ...launchOpts });
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!ctx) {
    try {
      ctx = await chromium.launchPersistentContext(profile, launchOpts);
    } catch {
      throw new AuthError(
        "could not launch a browser for login. Install Google Chrome or Microsoft Edge " +
          "(or run `npx playwright install chromium`). " +
          `Last error: ${String(lastErr)}`,
      );
    }
  }

  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(`${config.baseUrl}/project`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1500);
    if (!(await loggedIn(page))) {
      await page.goto(`${config.baseUrl}/login`, { waitUntil: "domcontentloaded" });
    }

    const deadline = Date.now() + config.loginTimeout * 1000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(1000);
      if (await loggedIn(page)) break;
    }
    if (!(await loggedIn(page))) {
      try {
        await page.goto(`${config.baseUrl}/project`, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1500);
      } catch {
        /* ignore */
      }
    }
    if (!(await loggedIn(page))) {
      throw new AuthError("sign-in was not completed within the time limit");
    }

    const cookies = extractCookies(await ctx.cookies(), config);
    if (!hasSessionCookie(cookies)) {
      throw new AuthError("signed in but no session cookie was found");
    }
    return cookies;
  } finally {
    await ctx.close();
  }
}

/** How long a successful validation is trusted before the dashboard is asked again. */
const VALIDATION_TTL_MS = 60_000;

export type CookieProvider = (forceRefresh: boolean) => Cookies;

/** Provides the cached auth cookies, or directs the user to `login` when missing. */
export class SessionManager {
  private cached: Cookies | null = null;
  private validatedAt = 0;
  /** Retry tuning for session checks (tests shorten the back-off). */
  checkOptions: CheckOptions = {};

  constructor(private readonly config: Config) {}

  /**
   * Synchronous: returns the cached cookies, or throws if there is no session. With
   * `forceRefresh` it drops the in-memory cache and re-reads from disk (picking up a
   * session a concurrent `login` just wrote) - it does NOT throw when a session exists.
   */
  cookies(forceRefresh = false): Cookies {
    if (forceRefresh) {
      this.cached = null;
      this.validatedAt = 0;
    }
    if (this.cached) return this.cached;
    const cached = loadCachedCookies(this.config);
    if (cached) {
      this.cached = cached;
      return cached;
    }
    throw new AuthError(
      "No Overleaf session found. Run `claudeleaf login` to sign in (a browser opens).",
    );
  }

  /** Interactively sign in via the browser and cache the session. */
  async login(): Promise<Cookies> {
    const cookies = await browserLogin(this.config);
    saveCookies(this.config, cookies);
    this.cached = cookies;
    this.validatedAt = Date.now();
    return cookies;
  }

  /**
   * Return valid cookies. A validation is remembered for a minute (so a burst of operations does
   * not hit the dashboard each time); pass `fresh` to force a new check. Raises {@link AuthError}
   * only when Overleaf really rejected the session, and {@link ConnectionError} when it could not
   * tell (rate limiting, server error, network) - never claiming a good session has expired.
   */
  async ensureValid(fresh = false): Promise<Cookies> {
    const cookies = this.cookies();
    if (!fresh && Date.now() - this.validatedAt < VALIDATION_TTL_MS) return cookies;
    const state = await checkSession(this.config, cookies, this.checkOptions);
    if (state === "valid") {
      this.validatedAt = Date.now();
      return cookies;
    }
    this.validatedAt = 0;
    if (state === "unavailable") {
      throw new ConnectionError(
        "Overleaf did not answer the session check (rate limiting, a server error or no network). " +
          "The session itself was not rejected - wait a moment and retry.",
      );
    }
    throw new AuthError(
      "The cached Overleaf session is invalid or expired. Run `claudeleaf login` again.",
    );
  }
}
