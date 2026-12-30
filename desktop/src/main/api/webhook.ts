import { createHmac } from "node:crypto";
import { registerSecret } from "../../shared/redact";
import type { Account, AccountState } from "../../shared/types";
import type { JobRow } from "../repo";
import { allowedActions } from "../../shared/jobMachine";
import { isTaskTurnRequest } from "../../shared/employee";
import type { ReviewAction } from "../../shared/api/jobView";

export type WebhookEventType = "job.needs_review" | "job.pending_widget" | "account.attention";

const ALL_EVENTS: readonly WebhookEventType[] = ["job.needs_review", "job.pending_widget", "account.attention"];
const ATTENTION_STATES: ReadonlySet<AccountState> = new Set(["checkpoint", "needs_login", "proxy_error", "limit_reached", "paused"]);

export interface WebhookConfig {
  url: string | null;
  secret?: string | null;
  events?: readonly WebhookEventType[];
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
}

export interface WebhookDeps {
  config?: WebhookConfig | null;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  log?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

export function webhookConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WebhookConfig | null {
  const rawUrl = env.MUSE4AI_WEBHOOK_URL?.trim();
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  } catch {
    return null;
  }
  const secret = env.MUSE4AI_WEBHOOK_SECRET?.trim() || null;
  const rawEvents = env.MUSE4AI_WEBHOOK_EVENTS?.trim();
  let events: WebhookEventType[] | undefined;
  if (rawEvents) {
    const picked = rawEvents
      .split(",")
      .map((s) => s.trim())
      .filter((s): s is WebhookEventType => (ALL_EVENTS as readonly string[]).includes(s));
    if (picked.length) events = picked;
  }
  return { url: rawUrl, secret, events };
}

export function signWebhookBody(secret: string, timestampMs: number, body: string): string {
  const mac = createHmac("sha256", secret).update(`${timestampMs}.${body}`, "utf8").digest("hex");
  return `sha256=${mac}`;
}

/**
 * Lightweight fire-and-forget webhook notifier for unattended automation (review, pending widgets, account attention).
 * Retries with exponential backoff, deduplicates per state transition, and never blocks or throws into the coordinator.
 */
export class WebhookNotifier {
  private readonly url: string | null;
  private readonly secret: string | null;
  private readonly enabled: ReadonlySet<WebhookEventType>;
  private readonly retries: readonly number[];
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly log: NonNullable<WebhookDeps["log"]>;
  private readonly seen = new Map<string, string>();
  private readonly inflight = new Set<Promise<void>>();
  private stopped = false;

  constructor(deps: WebhookDeps = {}) {
    const cfg = deps.config !== undefined ? deps.config : webhookConfigFromEnv();
    this.url = cfg?.url && /^https?:\/\//i.test(cfg.url) ? cfg.url : null;
    this.secret = cfg?.secret?.trim() || null;
    if (this.secret) registerSecret(this.secret);
    this.enabled = new Set(cfg?.events?.length ? cfg.events : ALL_EVENTS);
    this.retries = cfg?.retryDelaysMs ?? [1_000, 5_000, 15_000];
    this.timeoutMs = cfg?.timeoutMs ?? 5_000;
    this.fetchFn = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => undefined);
  }

  get active(): boolean {
    return this.url !== null && !this.stopped;
  }

  stop(): void {
    this.stopped = true;
  }

  /** Wait for any currently queued deliveries (useful in tests and graceful shutdown). */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.inflight]);
  }

  onJob(j: JobRow): void {
    if (!this.active) return;
    if (j.state === "needs_review" && this.enabled.has("job.needs_review")) {
      const sig = `${j.state}:${j.errorClass ?? ""}:${j.errorMessage ?? ""}`;
      if (this.shouldEmit(`job_review:${j.id}`, sig)) {
        const actions: ReviewAction[] = allowedActions(j.state, {
          errorClass: j.errorClass,
          remoteRef: j.remoteRef,
          execPath: j.execPath,
          hasRemoteSession: !!j.remoteSessionId,
          taskTurn: isTaskTurnRequest(j.clientRequestId),
        })
          .map((a): ReviewAction | null => (a === "importFromHistory" ? "import" : a === "dismiss" ? "dismiss" : a === "resend" ? "resend" : null))
          .filter((x): x is ReviewAction => x !== null);
        this.dispatch("job.needs_review", {
          job_id: j.id,
          kind: j.kind,
          state: j.state,
          error_code: j.errorClass,
          error_message: j.errorMessage,
          conversation_id: j.conversationId,
          review_actions: actions,
          is_task_turn: isTaskTurnRequest(j.clientRequestId),
        });
      }
    } else if (j.state !== "needs_review") {
      this.seen.delete(`job_review:${j.id}`);
    }

    const widgets = j.pendingWidgets ?? [];
    if (widgets.length > 0 && (j.state === "completed" || j.state === "needs_review" || j.state === "failed") && this.enabled.has("job.pending_widget")) {
      const sig = `${j.state}:${JSON.stringify(widgets)}`;
      if (this.shouldEmit(`job_widget:${j.id}`, sig)) {
        this.dispatch("job.pending_widget", {
          job_id: j.id,
          kind: j.kind,
          state: j.state,
          conversation_id: j.conversationId,
          pending_widgets: widgets,
        });
      }
    }
  }

  onAccount(a: Account): void {
    if (!this.active || !this.enabled.has("account.attention")) return;
    if (ATTENTION_STATES.has(a.state)) {
      const sig = `${a.state}:${a.stateNote ?? ""}:${a.stateUntil ?? ""}`;
      if (this.shouldEmit(`acc:${a.id}`, sig)) {
        this.dispatch("account.attention", {
          account_id: a.id,
          alias: a.alias,
          state: a.state,
          state_note: a.stateNote,
          state_until: a.stateUntil ? new Date(a.stateUntil).toISOString() : null,
        });
      }
    } else {
      this.seen.delete(`acc:${a.id}`);
    }
  }

  private shouldEmit(key: string, sig: string): boolean {
    if (this.seen.get(key) === sig) return false;
    if (this.seen.size > 2_000) this.seen.clear();
    this.seen.set(key, sig);
    return true;
  }

  private dispatch(event: WebhookEventType, data: Record<string, unknown>): void {
    if (!this.url || this.stopped) return;
    const ts = this.now();
    const body = JSON.stringify({ event, timestamp: new Date(ts).toISOString(), data });
    const p = this.sendWithRetry(event, ts, body).finally(() => this.inflight.delete(p));
    this.inflight.add(p);
  }

  private async sendWithRetry(event: WebhookEventType, ts: number, body: string): Promise<void> {
    if (!this.url) return;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-muse4ai-event": event,
      "x-muse4ai-timestamp": String(ts),
    };
    if (this.secret) headers["x-muse4ai-signature"] = signWebhookBody(this.secret, ts, body);

    for (let attempt = 0; attempt <= this.retries.length; attempt++) {
      if (this.stopped) return;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), this.timeoutMs);
      timer.unref?.();
      try {
        const res = await this.fetchFn(this.url, { method: "POST", headers, body, signal: ac.signal });
        clearTimeout(timer);
        if (res.ok) return;
        this.log("warn", "webhook delivery failed", { event, status: res.status, attempt });
      } catch (e) {
        clearTimeout(timer);
        this.log("warn", "webhook delivery error", { event, error: String((e as Error)?.message ?? e).slice(0, 200), attempt });
      }
      if (attempt < this.retries.length && !this.stopped) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, this.retries[attempt]);
          t.unref?.();
        });
      }
    }
  }
}
