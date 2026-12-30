import { randomBytes, randomUUID } from "node:crypto";
import { APP_ID, GatewayClient, GatewayError, type GatewayEnv, type SocketLike } from "../src/shared/gateway/client";
import { normaliseAck, normaliseEvent, normaliseHistory, normaliseSessionList, stripAttachmentMarkers, type GwHistory, type GwSessionState } from "../src/shared/gateway/events";
import { FS_REQUEST_TIMEOUT_MS, fsBodyAllowed, normaliseFsReply, uploadTarget, uploadToWorkspace, type FsOp } from "../src/shared/gateway/upload";
import { PFS_OP_BUDGET_MS, profileRawPath, runProfileFs, type PfsOp, type PfsReply } from "../src/shared/gateway/profileFs";
import type { AckResult, PollResult, SendItem, WakeTraceResult } from "../src/shared/gateway/bridge";
import {
  classifyGatewaySignal,
  GW_FETCH_PARALLEL,
  GW_FETCH_TIMEOUT_MS,
  GW_FILE_HEAD_TIMEOUT_MS,
  GW_FILE_PIECE_WAIT_MS,
  GW_HISTORY_LIMIT,
  GW_JSON_TIMEOUT_MS,
  GW_NODE_ID,
  GW_ORIGIN,
  GW_SESSION_LIST_LIMIT,
} from "../src/main/adapter/muse/httpProtocol";
import { ChannelError, type HttpChannel } from "../src/main/adapter/muse/httpChannel";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

/**
 * Muse rejects `/api/hatch/token` with 403 unless the request carries the browser's own same-origin fetch headers
 * (`sec-fetch-site/mode/dest`) *and* `x-app-id: hatch-web`. Reproduced live 30/12 against muse.ai: identical cookie and
 * proxy, 403 with our old four headers, 200 as soon as the three Sec-Fetch headers are added.
 */
const SEC_FETCH_HEADERS: Record<string, string> = {
  accept: "application/json, text/plain, */*",
  "accept-language": "en-US,en;q=0.9",
  "sec-fetch-site": "same-origin",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
};
/** Every request gets a hard timeout: Bun's fetch has none, and a stalled proxy held a job forever. */
export const BUN_HTTP_TIMEOUT_MS = 30_000;
/** Attempts per request on network errors (ECONNRESET / socket closed / timeout). Muse's edge resets the first try often. */
export const BUN_HTTP_ATTEMPTS = 3;
/** Backoff before attempt n+1 (n = failed attempt, 1-based). */
export const BUN_HTTP_BACKOFF_MS = [200, 600];

export interface BunRetryOpts {
  attempts?: number;
  backoff?: number[];
  timeoutMs?: number;
  /** Called after a failed attempt (attempt is 1-based). */
  onError?: (attempt: number, err: unknown) => void;
}

/**
 * One HTTP request with the retry policy shared by every call we make to muse.ai: 3 attempts on throw (ECONNRESET,
 * socket closed, timeout — Muse's edge resets the first try often, GET *and* POST alike) and a hard 30 s timeout.
 * HTTP statuses are never retried here: the caller decides what a 401/403 means for the account.
 */
export async function bunFetchWithRetry(
  url: string,
  init: Record<string, unknown>,
  opts: BunRetryOpts = {},
): Promise<Response> {
  const attempts = opts.attempts ?? BUN_HTTP_ATTEMPTS;
  const backoff = opts.backoff ?? BUN_HTTP_BACKOFF_MS;
  const timeoutMs = opts.timeoutMs ?? BUN_HTTP_TIMEOUT_MS;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) } as RequestInit);
    } catch (e) {
      lastErr = e;
      opts.onError?.(attempt, e);
      if (attempt < attempts) await new Promise((r) => setTimeout(r, backoff[attempt - 1] ?? 600));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export interface BunChannelDeps {
  /** Cookie header value for muse.ai (e.g. `c_user=...; xs=...; ...`). */
  cookie: () => string | null;
  /** Optional HTTP/HTTPS proxy URL (e.g. `http://user:pass@host:port`), or null for direct. */
  proxyUrl?: () => string | null;
  /** Optional User-Agent override. */
  userAgent?: string;
}

/**
 * Pure Bun implementation of Muse4AI's `HttpChannel` — runs `GatewayClient` (Noise_XX_25519_AESGCM_SHA256 + Protobuf)
 * directly in Bun without Electron, BrowserWindow, or Playwright.
 */
export class BunDirectChannel implements HttpChannel {
  private readonly client: GatewayClient;
  private open = false;
  private authFails = 0;
  private cursor = 0;
  private uploadSeq = 0;
  private fetchSlots = GW_FETCH_PARALLEL;
  private fetchWaiters: (() => void)[] = [];
  lastWoke = false;
  lastWake: WakeTraceResult | null = null;
  /** Test/inspection counter: how many precheck exchanges were made (one per connect attempt that reached the net). */
  precheckCount = 0;

  constructor(private readonly deps: BunChannelDeps) {
    const ua = deps.userAgent ?? DEFAULT_UA;
    const env: GatewayEnv = {
      fetch: async (url, init) => {
        const cookie = this.deps.cookie();
        if (!cookie) {
          return { ok: false, status: 401, json: async () => ({ error: "missing cookie" }) };
        }
        const fullUrl = url.startsWith("/") ? GW_ORIGIN + url : url;
        const headers: Record<string, string> = {
          "user-agent": ua,
          origin: GW_ORIGIN,
          referer: `${GW_ORIGIN}/`,
          ...SEC_FETCH_HEADERS,
          cookie,
          ...(init.headers ?? {}),
        };
        const proxy = this.deps.proxyUrl?.() ?? null;
        const trace = process.env.MUSE4AI_HEADLESS_TRACE === "1";
        const method = init.method ?? "GET";
        const fetchInit: Record<string, unknown> = { method, headers, body: init.body };
        if (proxy) fetchInit.proxy = proxy;
        const res = await bunFetchWithRetry(fullUrl, fetchInit, {
          onError: trace
            ? (attempt, e) =>
                console.log(
                  `[bun-channel] ${method} ${url} attempt ${attempt}/${BUN_HTTP_ATTEMPTS} err:`,
                  String((e as Error)?.message ?? e).slice(0, 180),
                )
            : undefined,
        });
        const rawText = await res.text();
        if (trace && (!res.ok || url.includes("/api/hatch/"))) {
          const keys = (() => {
            try {
              const j = JSON.parse(rawText) as Record<string, unknown>;
              return Object.keys(j).join(",");
            } catch {
              return `text(${rawText.length})`;
            }
          })();
          console.log(`[bun-channel] ${method} ${url} -> ${res.status} (${keys})`);
        }
        return {
          ok: res.ok,
          status: res.status,
          json: async () => (rawText ? JSON.parse(rawText) : {}),
        };
      },
      openSocket: (url): SocketLike => {
        const proxy = this.deps.proxyUrl?.() ?? null;
        const wsOpts: Record<string, unknown> = {
          headers: {
            "User-Agent": ua,
            Origin: GW_ORIGIN,
          },
        };
        if (proxy) wsOpts.proxy = proxy;
        // Bun's WebSocket constructor accepts `{ headers, proxy }` as the second argument.
        const WS = globalThis.WebSocket as unknown as new (u: string, opts?: Record<string, unknown>) => SocketLike;
        return new WS(url, wsOpts);
      },
      randomUUID: () => randomUUID(),
      randomBytes: (n) => new Uint8Array(randomBytes(n)),
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    };
    this.client = new GatewayClient(env);
  }

  isOpen(): boolean {
    return this.open && this.client.isOpen();
  }

  async checkOpen(): Promise<boolean> {
    this.open = this.client.isOpen();
    return this.open;
  }

  async connect(): Promise<void> {
    if (this.client.isOpen()) {
      this.open = true;
      return;
    }
    const cookie = this.deps.cookie();
    if (!cookie) throw new ChannelError("Thiếu cookie phiên đăng nhập Muse cho tài khoản này", "needs_login", 401);
    const trace = process.env.MUSE4AI_HEADLESS_TRACE === "1";
    // R90 parity with ElectronHttpChannel: one refusal is a technical failure, two connects in a row is a dead
    // session. Both the precheck and the GatewayClient's own `/api/session` see the same 403 inside one connect, so
    // the refusal is counted at most once per connect — otherwise a single refused attempt would already be "two".
    let authCounted = false;
    try {
      const status = await this.precheck(trace);
      if (status === 401 || status === 403) {
        this.authFails++;
        authCounted = true;
        if (this.authFails >= 2) throw new ChannelError("Phiên đăng nhập Muse đã hết hạn", "needs_login", status);
      } else if (status > 0) {
        this.authFails = 0;
      }
    } catch (e) {
      if (e instanceof ChannelError) throw e;
      if (trace) console.log(`[bun-channel] precheck error (non-fatal, continuing to GatewayClient):`, String((e as Error)?.message ?? e).slice(0, 160));
    }
    this.lastWake = null;
    try {
      const r = await this.client.connect();
      this.cursor = 0;
      this.open = true;
      this.authFails = 0;
      this.lastWoke = r.woke;
      this.lastWake = r.wake ?? null;
    } catch (err) {
      this.open = false;
      if (err instanceof GatewayError) {
        this.lastWake = err.detail.wake ?? null;
        const status = err.detail.status ?? null;
        const signal = classifyGatewaySignal(status, err.detail.step ?? null, err.message);
        if (signal === "needs_login") {
          if (!authCounted) this.authFails++;
          if (this.authFails >= 2) throw new ChannelError(err.message, "needs_login", status);
        } else if (signal) {
          throw new ChannelError(err.message, signal, status);
        }
        throw new ChannelError(err.message, err.reason, status);
      }
      throw new ChannelError(String((err as Error)?.message ?? err).slice(0, 300), "connect_failed");
    }
  }

  /**
   * Same-origin `GET /api/session?vm_state=live`, with exactly the headers a browser page would send (incl. `x-app-id`
   * and the Sec-Fetch set — without them Muse answers 403). Retried on network errors; returns 0 when nothing answered.
   */
  private async precheck(trace: boolean): Promise<number> {
    const cookie = this.deps.cookie();
    if (!cookie) return 401;
    const ua = this.deps.userAgent ?? DEFAULT_UA;
    const proxy = this.deps.proxyUrl?.() ?? null;
    const fetchInit: Record<string, unknown> = {
      method: "GET",
      headers: {
        "user-agent": ua,
        origin: GW_ORIGIN,
        referer: `${GW_ORIGIN}/`,
        ...SEC_FETCH_HEADERS,
        "x-app-id": APP_ID,
        cookie,
      },
    };
    if (proxy) fetchInit.proxy = proxy;
    this.precheckCount++;
    const res = await bunFetchWithRetry(`${GW_ORIGIN}/api/session?vm_state=live`, fetchInit, {
      onError: trace
        ? (attempt, e) =>
            console.log(
              `[bun-channel] precheck attempt ${attempt}/${BUN_HTTP_ATTEMPTS} err:`,
              String((e as Error)?.message ?? e).slice(0, 160),
            )
        : undefined,
    });
    if (trace) console.log(`[bun-channel] precheck /api/session -> ${res.status}`);
    await res.text().catch(() => "");
    return res.status;
  }

  async send(sessionId: string, items: SendItem[]): Promise<number> {
    if (!this.client.isOpen()) throw new ChannelError("Kết nối kênh trực tiếp đã đóng", "stream_lost");
    return this.client.sendChat(sessionId, items, GW_NODE_ID);
  }

  async ack(stream: number): Promise<AckResult> {
    const st = this.client.streamInfo(stream);
    if (!st) return { done: true, status: null, ack: null, reset: { code: -4, reason: "unknown stream" } };
    const out: AckResult = { done: st.done, status: st.status, ack: normaliseAck(st.last), reset: st.reset };
    if (st.done) this.client.forget(stream);
    return out;
  }

  async subscribe(sessionId: string): Promise<void> {
    if (!this.client.isOpen()) throw new ChannelError("Kết nối kênh trực tiếp đã đóng", "stream_lost");
    await this.client.subscribe(sessionId, 0);
  }

  async poll(): Promise<PollResult> {
    const d = this.client.drain(this.cursor, 2_000);
    this.cursor = d.next;
    this.client.trim(this.cursor);
    this.open = this.client.isOpen();
    return {
      next: d.next,
      dropped: d.dropped,
      events: d.events.map(normaliseEvent).filter((e) => e.kind !== "other"),
      open: this.open,
    };
  }

  async history(sessionId: string): Promise<GwHistory> {
    if (!this.client.isOpen()) throw new ChannelError("Kết nối kênh trực tiếp đã đóng", "stream_lost");
    const r = await this.client.json("GET", `/chat/history?session_id=${encodeURIComponent(sessionId)}&limit=${GW_HISTORY_LIMIT}`, null, GW_JSON_TIMEOUT_MS);
    if (r.status === null) throw new ChannelError("Đọc lịch sử hội thoại quá thời gian", "stream_lost");
    if (r.status === 404) return { turns: [], userMsgs: 0, unknownShape: false };
    if (r.status !== 200) {
      const signal = classifyGatewaySignal(r.status, null, r.reset?.reason ?? null);
      throw new ChannelError(`Đọc lịch sử lỗi HTTP ${r.status}`, signal ?? "stream_lost", r.status);
    }
    const hist = normaliseHistory(r.data);
    if (!hist) throw new ChannelError("Lịch sử hội thoại có dạng lạ", "protocol_mismatch");
    return {
      ...hist,
      turns: hist.turns.map((t) => ({ ...t, user: { ...t.user, prompt: stripAttachmentMarkers(t.user.text) } })),
    };
  }

  async sessionState(sessionId: string): Promise<GwSessionState | null> {
    if (!this.client.isOpen()) throw new ChannelError("Kết nối kênh trực tiếp đã đóng", "stream_lost");
    const r = await this.client.json("GET", `/api/session/list?limit=${GW_SESSION_LIST_LIMIT}`, null, GW_JSON_TIMEOUT_MS);
    if (r.status === null) throw new ChannelError("Đọc danh sách hội thoại quá thời gian", "stream_lost");
    if (r.status !== 200) {
      const signal = classifyGatewaySignal(r.status, null, r.reset?.reason ?? null);
      throw new ChannelError(`Đọc danh sách hội thoại lỗi HTTP ${r.status}`, signal ?? "stream_lost", r.status);
    }
    const list = normaliseSessionList(r.data);
    if (!list) throw new ChannelError("Danh sách hội thoại có dạng lạ", "protocol_mismatch");
    const hit = list.find((x) => x.id === sessionId);
    return hit ? { status: hit.status, updatedAtMs: hit.updatedAtMs } : null;
  }

  async cancelTurn(sessionId: string): Promise<boolean> {
    if (!this.client.isOpen()) return false;
    try {
      const r = await this.client.json("POST", "/chat/cancel", { session_id: sessionId }, 15_000);
      return r.status !== null && r.status >= 200 && r.status < 300;
    } catch {
      return false;
    }
  }

  private async withFetchSlot<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    while (this.fetchSlots <= 0) await new Promise<void>((res) => this.fetchWaiters.push(res));
    this.fetchSlots--;
    try {
      if (signal.aborted) throw new ChannelError("Đã huỷ", "fetch_failed");
      return await run();
    } finally {
      this.fetchSlots++;
      this.fetchWaiters.shift()?.();
    }
  }

  private async fetchRaw(rawPath: string, maxBytes: number, signal: AbortSignal, allowEmpty: boolean): Promise<{ data: Uint8Array; contentType: string | null }> {
    if (!this.client.isOpen()) throw new ChannelError("Kết nối kênh trực tiếp đã đóng", "stream_lost");
    const id = await this.client.startFile(rawPath, maxBytes);
    try {
      const head = await this.client.fileHead(id, GW_FILE_HEAD_TIMEOUT_MS);
      if (head.status !== 200) {
        throw new ChannelError(`Không tải được tệp (HTTP ${head.status ?? "hết giờ"})`, "fetch_failed", head.status);
      }
      if (head.length !== null && head.length > maxBytes) {
        throw new ChannelError(`Tệp quá lớn (${head.length} byte)`, "fetch_failed");
      }
      const parts: Uint8Array[] = [];
      let total = 0;
      const deadline = Date.now() + GW_FETCH_TIMEOUT_MS;
      for (;;) {
        if (signal.aborted) throw new ChannelError("Đã huỷ", "fetch_failed");
        if (Date.now() > deadline) throw new ChannelError(`Tải tệp quá ${Math.round(GW_FETCH_TIMEOUT_MS / 60_000)} phút`, "fetch_failed");
        const chunk = await this.client.takeFile(id, 1024 * 1024, GW_FILE_PIECE_WAIT_MS);
        if (chunk.data.length) {
          total += chunk.data.length;
          if (total > maxBytes) throw new ChannelError(`Tệp quá lớn (> ${maxBytes} byte)`, "fetch_failed");
          parts.push(chunk.data);
        }
        if (chunk.reset) throw new ChannelError(`Không tải được tệp (${chunk.reset.reason})`, "fetch_failed");
        if (chunk.done) break;
      }
      if (!total && !allowEmpty) throw new ChannelError("Tệp rỗng", "fetch_failed");
      if (head.length !== null && total !== head.length) throw new ChannelError(`Tệp thiếu byte (${total}/${head.length})`, "fetch_failed");
      return { data: new Uint8Array(Buffer.concat(parts, total)), contentType: head.contentType };
    } finally {
      this.client.forget(id);
    }
  }

  fetchFile(filePath: string, maxBytes: number, signal: AbortSignal): Promise<{ data: Uint8Array; contentType: string | null }> {
    return this.withFetchSlot(signal, () => this.fetchRaw(filePath, maxBytes, signal, false));
  }

  async uploadFile(data: Uint8Array, filename: string, signal: AbortSignal): Promise<string> {
    if (!this.client.isOpen()) throw new ChannelError("Kết nối kênh trực tiếp đã đóng", "stream_lost");
    const target = uploadTarget(filename, this.uploadSeq++, randomUUID().slice(0, 4), randomUUID());
    const fsCall = async (op: FsOp, body: Record<string, unknown>) => {
      if (!fsBodyAllowed(op, body)) return { status: null, ok: false, size: null, kind: null, error: "refused" };
      const r = await this.client.json("POST", `/fs/${op}`, body, FS_REQUEST_TIMEOUT_MS);
      return normaliseFsReply(r.status, r.data);
    };
    return uploadToWorkspace(
      { fs: fsCall, toBase64: (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64"), signal },
      data,
      target,
    );
  }

  async profileFs(op: PfsOp, args: Record<string, unknown>): Promise<PfsReply> {
    try {
      return await runProfileFs((method, p, body, ms) => this.client.json(method, p, body, ms), op, args);
    } catch (err) {
      return { ok: false, status: null, code: "lost", message: String((err as Error)?.message ?? err).slice(0, 200) };
    }
  }

  async profileRead(filePath: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
    const raw = profileRawPath(filePath);
    if (!raw) throw new ChannelError("Đường dẫn nằm ngoài hồ sơ nhân viên", "fetch_failed");
    const r = await this.withFetchSlot(signal, () => this.fetchRaw(raw, maxBytes, signal, true));
    return r.data;
  }

  async probe(): Promise<{ ok: boolean; reason: ChannelError["reason"] | null; message: string }> {
    try {
      if (!this.client.isOpen()) await this.connect();
      const r = await this.client.json("GET", "/api/session/list?limit=1", null, PFS_OP_BUDGET_MS.stat);
      this.open = r.status === 200;
      if (r.status === 200) return { ok: true, reason: null, message: "" };
      const signal = classifyGatewaySignal(r.status, null, r.reset?.reason ?? null);
      return { ok: false, reason: signal ?? "connect_failed", message: `HTTP ${r.status ?? "timeout"}` };
    } catch (e) {
      if (e instanceof ChannelError) return { ok: false, reason: e.reason, message: e.message };
      return { ok: false, reason: "connect_failed", message: String((e as Error)?.message ?? e).slice(0, 200) };
    }
  }

  close(): void {
    this.open = false;
    this.client.close();
  }
}
