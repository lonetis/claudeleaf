import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, it, expect, vi } from "vitest";

import { checkSession, SessionManager, validateCookies } from "../src/auth.js";
import { Config } from "../src/config.js";
import { AuthError, ConnectionError } from "../src/errors.js";

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "claudeleaf-"));
}

describe("SessionManager.cookies", () => {
  it("throws when there is no session (with or without forceRefresh)", () => {
    const sm = new SessionManager(new Config({ home: tmpHome() }));
    expect(() => sm.cookies()).toThrow(AuthError);
    expect(() => sm.cookies(true)).toThrow(AuthError);
  });

  it("returns the cached cookies even with forceRefresh (regression for realtime reconnect)", () => {
    const home = tmpHome();
    fs.writeFileSync(
      path.join(home, "session.json"),
      JSON.stringify({ baseUrl: "https://www.overleaf.com", cookies: { overleaf_session2: "abc" } }),
    );
    const sm = new SessionManager(new Config({ home }));
    expect(sm.cookies()).toEqual({ overleaf_session2: "abc" });
    // forceRefresh must re-read disk and return the session, NOT throw.
    expect(sm.cookies(true)).toEqual({ overleaf_session2: "abc" });
  });

  it.each(["overleaf.sid", "sharelatex.sid"])(
    "returns a cached self-hosted session using %s",
    (cookieName) => {
      const home = tmpHome();
      fs.writeFileSync(
        path.join(home, "session.json"),
        JSON.stringify({
          baseUrl: "https://overleaf.example.com",
          cookies: { [cookieName]: "abc" },
        }),
      );
      const sm = new SessionManager(new Config({ home }));
      expect(sm.cookies()).toEqual({ [cookieName]: "abc" });
    },
  );

  it("rejects a cache without a recognized session cookie", () => {
    const home = tmpHome();
    fs.writeFileSync(
      path.join(home, "session.json"),
      JSON.stringify({ cookies: { deviceHistory: "abc" } }),
    );
    const sm = new SessionManager(new Config({ home }));
    expect(() => sm.cookies()).toThrow(AuthError);
  });
});

describe("session validation", () => {
  const cfg = () => new Config({ home: tmpHome() });
  const cookies = { overleaf_session2: "abc" };
  const page = (status: number, body = "", headers: Record<string, string> = {}) => () =>
    Promise.resolve(new Response(body, { status, headers }));
  const LOGGED_IN = '<meta name="ol-user_id" content="u1">';

  /** Replace fetch with a scripted sequence (the last entry repeats); returns the call counter. */
  function script(...steps: (() => Promise<Response>)[]): { calls: number } {
    const state = { calls: 0 };
    vi.stubGlobal("fetch", () => steps[Math.min(state.calls++, steps.length - 1)]());
    return state;
  }
  afterEach(() => vi.unstubAllGlobals());
  const fast = { baseDelayMs: 0 };

  it("is valid for a dashboard page that names the user", async () => {
    script(page(200, LOGGED_IN));
    expect(await checkSession(cfg(), cookies, fast)).toBe("valid");
  });

  it("is invalid when Overleaf clearly rejects the cookies", async () => {
    for (const reject of [page(200, "<html>login form</html>"), page(302, "", { location: "/login" }), page(401), page(403)]) {
      const s = script(reject);
      expect(await checkSession(cfg(), cookies, fast)).toBe("invalid");
      expect(s.calls).toBe(1); // a rejection is not retried
    }
  });

  it("retries rate limiting and server errors instead of calling the session expired", async () => {
    const s = script(page(429), page(503), page(200, LOGGED_IN));
    expect(await checkSession(cfg(), cookies, fast)).toBe("valid");
    expect(s.calls).toBe(3);
  });

  it("reports unavailable (not invalid) when it keeps failing", async () => {
    for (const bad of [page(429), page(500), () => Promise.reject(new Error("ECONNRESET"))]) {
      script(bad);
      expect(await checkSession(cfg(), cookies, fast)).toBe("unavailable");
    }
  });

  it("validateCookies stays a boolean", async () => {
    script(page(200, LOGGED_IN));
    expect(await validateCookies(cfg(), cookies, fast)).toBe(true);
    script(page(401));
    expect(await validateCookies(cfg(), cookies, fast)).toBe(false);
  });
});

describe("SessionManager.ensureValid", () => {
  function managerWithSession(): SessionManager {
    const home = tmpHome();
    fs.writeFileSync(
      path.join(home, "session.json"),
      JSON.stringify({ baseUrl: "https://www.overleaf.com", cookies: { overleaf_session2: "abc" } }),
    );
    const sm = new SessionManager(new Config({ home }));
    sm.checkOptions = { baseDelayMs: 0 };
    return sm;
  }
  const LOGGED_IN = '<meta name="ol-user_id" content="u1">';
  afterEach(() => vi.unstubAllGlobals());

  it("remembers a successful check, so a burst of operations asks the dashboard once", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => (calls++, new Response(LOGGED_IN, { status: 200 })));
    const sm = managerWithSession();
    for (let i = 0; i < 10; i++) await sm.ensureValid();
    expect(calls).toBe(1);
    await sm.ensureValid(true); // fresh=true always asks again
    expect(calls).toBe(2);
    sm.cookies(true); // forgetting the in-memory session also forgets the check
    await sm.ensureValid();
    expect(calls).toBe(3);
  });

  it("raises AuthError only for a rejected session", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 401 }));
    await expect(managerWithSession().ensureValid()).rejects.toBeInstanceOf(AuthError);
  });

  it("raises ConnectionError, not AuthError, when Overleaf cannot say (e.g. rate limited)", async () => {
    vi.stubGlobal("fetch", async () => new Response("slow down", { status: 429 }));
    const err = await managerWithSession().ensureValid().catch((e) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err).not.toBeInstanceOf(AuthError);
    expect(String(err.message)).toMatch(/session itself was not rejected/);
  });

  it("does not trust a failed check on the next call", async () => {
    let status = 429;
    vi.stubGlobal("fetch", async () => new Response(status === 200 ? LOGGED_IN : "", { status }));
    const sm = managerWithSession();
    await expect(sm.ensureValid()).rejects.toBeInstanceOf(ConnectionError);
    status = 200;
    await expect(sm.ensureValid()).resolves.toEqual({ overleaf_session2: "abc" });
  });
});
