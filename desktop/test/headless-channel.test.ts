import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BunDirectChannel, bunFetchWithRetry } from "../headless/bunDirectChannel";

/**
 * Guards the headless HTTP channel fixes verified live against muse.ai on 30/12:
 *  - `/api/hatch/token` 403 came from missing same-origin Sec-Fetch headers (`x-app-id` alone is not enough);
 *  - ECONNRESET on the first attempt(s) is normal, so every request (GET *and* POST) retries 3 times;
 *  - no request may hang: Bun's fetch has no timeout of its own;
 *  - one refused precheck must not mark a session dead (R90: two in a row).
 */

type Call = { url: string; init: Record<string, unknown> };

const realFetch = globalThis.fetch;

function makeRes(status: number, body: unknown = {}) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}

function resetError(): Error {
  const e = new Error("ECONNRESET: socket closed") as Error & { code?: string };
  e.code = "ECONNRESET";
  return e;
}

describe("bunFetchWithRetry", () => {
  let calls: Call[];
  let script: (() => Promise<Response> | Response)[];

  beforeEach(() => {
    calls = [];
    script = [];
    (globalThis as unknown as { fetch: unknown }).fetch = async (url: string, init: Record<string, unknown>) => {
      calls.push({ url: String(url), init });
      const next = script.shift();
      return next ? next() : makeRes(200, {});
    };
  });
  afterEach(() => {
    (globalThis as unknown as { fetch: unknown }).fetch = realFetch;
  });

  it("retries a throw 3 times (same policy for GET and POST) and succeeds on the last attempt", async () => {
    for (const method of ["GET", "POST"]) {
      calls.length = 0;
      script = [() => Promise.reject(resetError()), () => Promise.reject(resetError()), () => makeRes(200, { ok: true })];
      const res = await bunFetchWithRetry("https://muse.ai/api/hatch/token", { method }, { backoff: [0, 0] });
      expect(res.status).toBe(200);
      expect(calls.length).toBe(3);
      expect(calls.every((c) => c.init.method === method)).toBe(true);
    }
  });

  it("gives up after 3 failed attempts and rethrows the last error", async () => {
    script = [() => Promise.reject(resetError()), () => Promise.reject(resetError()), () => Promise.reject(resetError())];
    await expect(bunFetchWithRetry("https://muse.ai/x", { method: "POST" }, { backoff: [0, 0] })).rejects.toThrow(/ECONNRESET/);
    expect(calls.length).toBe(3);
  });

  it("never retries an HTTP refusal — a 403 is the caller's decision", async () => {
    script = [() => makeRes(403, { error: "Forbidden" })];
    const res = await bunFetchWithRetry("https://muse.ai/api/hatch/token", { method: "POST" }, { backoff: [0, 0] });
    expect(res.status).toBe(403);
    expect(calls.length).toBe(1);
  });

  it("attaches a hard timeout signal to every attempt", async () => {
    script = [() => makeRes(200, {})];
    await bunFetchWithRetry("https://muse.ai/api/session", { method: "GET" });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("BunDirectChannel precheck", () => {
  let calls: Call[];
  let status: number | "reset";

  beforeEach(() => {
    calls = [];
    status = 200;
    (globalThis as unknown as { fetch: unknown }).fetch = async (url: string, init: Record<string, unknown>) => {
      calls.push({ url: String(url), init });
      if (url.includes("/api/session?vm_state=live") && status === "reset") throw resetError();
      if (url.includes("/api/session?vm_state=live")) {
        return makeRes(status === "reset" ? 500 : status, { vm_state: "RUNNING" });
      }
      return makeRes(200, {});
    };
  });
  afterEach(() => {
    (globalThis as unknown as { fetch: unknown }).fetch = realFetch;
  });

  const newChannel = () =>
    new BunDirectChannel({ cookie: () => "hatch_sess=abc; hatch_gw=xyz", proxyUrl: () => null });
  const prechecks = () => calls.filter((c) => c.url.includes("/api/session?vm_state=live"));

  it("sends the browser's same-origin fetch headers (Sec-Fetch trio + x-app-id) on the precheck", async () => {
    const ch = newChannel();
    await ch.connect().catch(() => undefined);
    const h = prechecks()[0].init.headers as Record<string, string>;
    expect(h["sec-fetch-site"]).toBe("same-origin");
    expect(h["sec-fetch-mode"]).toBe("cors");
    expect(h["sec-fetch-dest"]).toBe("empty");
    expect(h["x-app-id"]).toBeTruthy();
    expect(h["cookie"]).toContain("hatch_sess=");
    expect(h["origin"]).toBe("https://muse.ai");
  });

  it("rides out two ECONNRESETs inside one precheck instead of failing on the first reset", async () => {
    const ch = newChannel();
    let first = 2;
    (globalThis as unknown as { fetch: unknown }).fetch = async (url: string, init: Record<string, unknown>) => {
      calls.push({ url: String(url), init });
      if (url.includes("/api/session?vm_state=live") && first-- > 0) throw resetError();
      return makeRes(200, url.includes("/api/session?vm_state=live") ? { vm_state: "RUNNING" } : {});
    };
    await ch.connect().catch(() => undefined);
    // 2 resets + 1 success = 3 attempts for the precheck itself. (The GatewayClient's own `/api/session` call that
    // follows in the same connect also matches the URL, so count attempts up to the first success, not all calls.)
    const firstOk = calls.findIndex((c, i) => i >= 2 && c.url.includes("/api/session?vm_state=live"));
    expect(firstOk).toBeGreaterThanOrEqual(2);
    expect(prechecks()[0].init.method).toBe("GET");
    expect(ch.precheckCount).toBe(1);
  });

  it("does not kill the session on one refused precheck, but does on the second in a row (R90)", async () => {
    const ch = newChannel();
    status = 403;
    const err1 = await ch.connect().catch((e: unknown) => e);
    expect((err1 as { reason?: string })?.reason).not.toBe("needs_login");
    expect(ch.precheckCount).toBe(1);
    status = 403;
    const err2 = await ch.connect().catch((e: unknown) => e);
    expect((err2 as { reason?: string })?.reason).toBe("needs_login");
    expect(ch.precheckCount).toBe(2);
  });
});
