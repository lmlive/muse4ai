import { afterEach, describe, expect, it } from "vitest";
import { FakeHttpChannel } from "../src/main/adapter/fakeGateway";
import { signWebhookBody } from "../src/main/api/webhook";
import { makeApi, mcpPost, type ApiRig } from "./apiHelpers";
import { makeHarness, seedAccounts, type Harness } from "./helpers";
import { makeStaffHarness, type StaffHarness } from "./staffHarness";

let h: Harness | StaffHarness | null = null;
let rig: ApiRig | null = null;
let pump: NodeJS.Timeout | null = null;

afterEach(async () => {
  if (pump) clearInterval(pump);
  pump = null;
  await rig?.close();
  rig = null;
  if (h) {
    if ("staff" in h) await h.staff.idle().catch(() => undefined);
    await Promise.race([h.coord.idle(), new Promise((r) => setTimeout(r, 3000))]);
    await h.coord.stop();
    h.close();
    h = null;
  }
});

const FAST_HTTP = {
  ackTimeoutMs: 20,
  reconnectDelaysMs: [10],
  fetchRetryDelaysMs: [10],
  reconcileReads: 2,
  reconcileSpanMs: 20,
  reconcileGiveUpMs: 60,
  stableGapMs: 10,
  mediaGraceMs: 10,
  idleCloseMs: 60_000,
  pollMs: 10,
  historyFallbackMs: 25,
  submitGap: () => 0,
};

const SETTLED = new Set(["succeeded", "failed", "needs_review", "cancelled"]);
async function waitJob(r: ApiRig, token: string, jobId: string) {
  let version: number | null = null;
  for (let i = 0; i < 20; i++) {
    const q = version === null ? "wait=5" : `wait=5&after_version=${version}`;
    const res = await r.req("GET", `/v1/jobs/${jobId}?${q}`, { token });
    expect(res.status).toBe(200);
    if (SETTLED.has(res.json.status)) return res.json;
    version = res.json.version;
  }
  throw new Error(`job ${jobId} did not settle`);
}

describe("Automated API/MCP review resolution & webhook alerts", () => {
  it("HTTP job in needs_review exposes error + review_actions; MCP muse_resolve_review(import) recovers read-only without resending", async () => {
    const delivered: { url: string; headers: Record<string, string>; body: string }[] = [];
    const secret = "whsec_test_automation_123";
    h = makeHarness({
      httpTimings: FAST_HTTP,
      gw: () => ({
        ackDelayMs: 1,
        completeMs: 10,
        reply: () => ({ text: "Recovered answer from Muse history" }),
      }),
    });
    const [A] = await seedAccounts(h, ["Auto A"]);
    // Simulate: send reaches Muse (delivered=true), ack is lost, and history calls fail until reconcileGiveUpMs → needs_review.
    h.gwCfg(A).script = [
      { phase: "ack", noAck: true, delivered: true },
      ...Array.from({ length: 12 }, () => ({ phase: "history" as const, error: "stream_lost" as const })),
    ];
    rig = await makeApi(h, {
      deps: {
        webhook: {
          config: { url: "http://127.0.0.1:9999/hook", secret, retryDelaysMs: [5] },
          fetch: (async (url, init) => {
            delivered.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body ?? "") });
            return { ok: true, status: 200 } as Response;
          }) as typeof fetch,
        },
      },
    });
    pump = setInterval(() => h!.coord.runScheduler(), 10);

    const created = await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "chat", prompt: "Generate summary", request_id: "rev-01" } });
    expect(created.status).toBe(202);
    const jobId = created.json.jobs[0].id as string;

    // Wait until it settles into needs_review.
    const waited = await waitJob(rig, rig.gen, jobId);
    expect(waited.status).toBe("needs_review");
    expect(waited.needs_human).toBe(true);
    expect(waited.error).toMatchObject({ code: "AMBIGUOUS_SUBMIT" });
    expect(waited.review_actions).toEqual(["import", "resend", "dismiss"]);
    expect(h.gwCfg(A).sent).toHaveLength(1);

    // Webhook fired with valid HMAC signature for job.needs_review.
    await rig.api.webhook.drain();
    const reviewHook = delivered.find((d) => d.headers["x-muse4ai-event"] === "job.needs_review");
    expect(reviewHook).toBeDefined();
    const ts = Number(reviewHook!.headers["x-muse4ai-timestamp"]);
    expect(reviewHook!.headers["x-muse4ai-signature"]).toBe(signWebhookBody(secret, ts, reviewHook!.body));
    expect(JSON.parse(reviewHook!.body).data).toMatchObject({ job_id: jobId, error_code: "AMBIGUOUS_SUBMIT", review_actions: ["import", "resend", "dismiss"] });

    // Clear the remaining history failures so read-only import succeeds.
    h.gwCfg(A).script = [];

    // Permissions: read key → 403; generate key calling resend → 403.
    expect((await rig.req("POST", `/v1/jobs/${jobId}/resolve`, { token: rig.read, json: { action: "import" } })).status).toBe(403);
    expect((await rig.req("POST", `/v1/jobs/${jobId}/resolve`, { token: rig.gen, json: { action: "resend" } })).status).toBe(403);

    // MCP muse_resolve_review(action="import", wait_seconds=10) reconciles read-only and returns succeeded answer.
    const resolved = await mcpPost(
      rig,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "muse_resolve_review", arguments: { job_id: jobId, action: "import", wait_seconds: 10 } } },
      { headers: { "mcp-protocol-version": "2025-11-25" } },
    );
    expect(resolved.status).toBe(200);
    expect(resolved.json.result.isError).toBe(false);
    expect(resolved.json.result.structuredContent.job).toMatchObject({
      id: jobId,
      status: "succeeded",
      needs_human: false,
      result: { text: "Recovered answer from Muse history" },
    });
    // Proof: Muse never received a second send!
    expect(h.gwCfg(A).sent).toHaveLength(1);
  }, 20_000);

  it("dismiss resolves needs_review via REST and unlocks conversation_busy; staff resend requeues", async () => {
    h = makeHarness({
      httpTimings: FAST_HTTP,
      gw: () => ({ ackDelayMs: 1, completeMs: 10, reply: (p) => ({ text: `ok: ${p}` }) }),
    });
    const [A] = await seedAccounts(h, ["Auto B"]);
    rig = await makeApi(h);
    const staffKey = rig.api.createKey("Ops", "staff").token;
    pump = setInterval(() => h!.coord.runScheduler(), 10);

    // First turn succeeds and creates a conversation.
    const t1 = await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "chat", prompt: "turn 1" } });
    const j1 = await waitJob(rig, rig.gen, t1.json.jobs[0].id);
    expect(j1.status).toBe("succeeded");
    const convId = j1.conversation_id as string;
    expect(convId).toMatch(/^mc_/);

    // Force second turn in same conversation into needs_review while holding the conversation lock.
    // Append history errors only after baseline read (when job enters `submitting`), preserving the pending ack step.
    h.gwCfg(A).script = [{ phase: "ack", noAck: true, delivered: true }];
    const onSub = (type: string, payload: unknown) => {
      const p = payload as { prompt?: string; state?: string } | null;
      if (type === "job" && p?.prompt === "turn 2" && p.state === "submitting") {
        h!.listeners.delete(onSub);
        h!.gwCfg(A).script!.push(...Array.from({ length: 12 }, () => ({ phase: "history" as const, error: "stream_lost" as const })));
      }
    };
    h.listeners.add(onSub);
    const t2 = await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "chat", prompt: "turn 2", conversation_id: convId } });
    const j2Id = t2.json.jobs[0].id as string;
    const j2 = await waitJob(rig, rig.gen, j2Id);
    h.listeners.delete(onSub);
    expect(j2.status).toBe("needs_review");

    // Conversation is currently locked (conversation_busy).
    const blocked = await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "chat", prompt: "turn 3", conversation_id: convId } });
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe("conversation_busy");

    // Dismiss via REST unlocks the conversation without GUI.
    const dis = await rig.req("POST", `/v1/jobs/${j2Id}/resolve`, { token: rig.gen, json: { action: "dismiss" } });
    expect(dis.status).toBe(200);
    expect(dis.json.status).toBe("cancelled");

    // Now turn 3 can proceed cleanly on the same conversation.
    h.gwCfg(A).script = [];
    const t3 = await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "chat", prompt: "turn 3", conversation_id: convId } });
    expect(t3.status).toBe(202);
    const j3 = await waitJob(rig, rig.gen, t3.json.jobs[0].id);
    expect(j3.status).toBe("succeeded");

    // Verify staff resend on a standalone needs_review job requeues and completes.
    h.gwCfg(A).script = [
      { phase: "ack", noAck: true, delivered: false },
      ...Array.from({ length: 12 }, () => ({ phase: "history" as const, error: "stream_lost" as const })),
    ];
    const t4 = await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "chat", prompt: "resend me" } });
    const j4Id = t4.json.jobs[0].id as string;
    expect((await waitJob(rig, rig.gen, j4Id)).status).toBe("needs_review");
    h.gwCfg(A).script = [];
    const resent = await rig.req("POST", `/v1/jobs/${j4Id}/resolve`, { token: staffKey, json: { action: "resend", wait_seconds: 10 } });
    expect(resent.status).toBe(200);
    expect(resent.json.status).toBe("succeeded");
    expect(resent.json.result.text).toBe("ok: resend me");
  }, 20_000);

  it("surfaces pending non-option widgets, stops autonomous followup, recovers staff task via review_job_id, and emits account.attention", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sh = makeStaffHarness({
      httpTimings: FAST_HTTP,
      gw: () => ({
        ackDelayMs: 1,
        completeMs: 10,
        reply: (prompt) =>
          prompt.includes("Recoverable")
            ? { text: "Recovered staff task answer" }
            : {
                text: "Need permission to upload to Drive",
                choices: [{ options: ["Option A", "Option B"] }],
                pendingWidgets: [{ kind: "approval", title: "Approve Google Drive connector", count: 1 }],
              },
      }),
    });
    h = sh;
    const [A] = await seedAccounts(sh, ["Staff A"]);
    FakeHttpChannel.fsOf(A).seed("IDENTITY.md", "I am Ops\n");
    rig = await makeApi(sh, {
      deps: {
        staff: { employees: sh.staff, tasks: sh.tasks },
        webhook: {
          config: { url: "http://127.0.0.1:9999/hook", retryDelaysMs: [5] },
          fetch: (async (_url, init) => {
            const p = JSON.parse(String(init?.body ?? "{}"));
            events.push({ event: p.event, data: p.data });
            return { ok: true, status: 200 } as Response;
          }) as typeof fetch,
        },
      },
    });
    const staffKey = rig.api.createKey("Admin", "staff").token;
    pump = setInterval(() => sh.coord.runScheduler(), 10);

    const emp = await rig.req("POST", "/v1/employees", { token: staffKey, json: { name: "Ops", account: "Staff A" } });
    expect(emp.status).toBe(201);

    // 1) Assign an autonomous task; pendingWidgets must stop auto-followup and surface needs_human=true.
    const created = await rig.req("POST", "/v1/tasks", { token: staffKey, json: { employee: "ops", prompt: "Upload package", autonomous: true } });
    expect(created.status).toBe(201);
    const code = created.json.task.id as string;
    const waited = await rig.req("GET", `/v1/tasks/${code}/wait?timeout=10`, { token: staffKey });
    expect(waited.json.task.status).toBe("done");
    expect(waited.json.task.auto_reply_count).toBe(0);
    expect(waited.json.task.needs_human).toBe(true);
    expect(waited.json.task.result.pending_widgets).toEqual([{ kind: "approval", title: "Approve Google Drive connector", count: 1 }]);
    expect(sh.gwCfg(A).sent).toHaveLength(1);

    await rig.api.webhook.drain();
    expect(events.some((e) => e.event === "job.pending_widget")).toBe(true);

    // 2) Staff task enters SENT_NO_RESULT (underlying job in needs_review) -> staff recovers via review_job_id import, resend refused.
    sh.gwCfg(A).script = [
      { phase: "ack", noAck: true, delivered: true },
      ...Array.from({ length: 12 }, () => ({ phase: "history" as const, error: "stream_lost" as const })),
    ];
    const t2 = await rig.req("POST", "/v1/tasks", { token: staffKey, json: { employee: "ops", prompt: "Recoverable task" } });
    const code2 = t2.json.task.id as string;
    const failed = await rig.req("GET", `/v1/tasks/${code2}/wait?timeout=10`, { token: staffKey });
    expect(failed.json.task.status).toBe("failed");
    expect(failed.json.task.needs_human).toBe(true);
    const reviewJobId = failed.json.task.review_job_id as string;
    expect(typeof reviewJobId).toBe("string");

    // Staff resend on a task turn is still forbidden (AC-TSK-06).
    expect((await rig.req("POST", `/v1/jobs/${reviewJobId}/resolve`, { token: staffKey, json: { action: "resend" } })).status).toBe(409);

    // Staff read-only import recovers the underlying job and flips the task back to done!
    sh.gwCfg(A).script = [];
    const imported = await rig.req("POST", `/v1/jobs/${reviewJobId}/resolve`, { token: staffKey, json: { action: "import", wait_seconds: 10 } });
    expect(imported.status).toBe(200);
    expect(imported.json.status).toBe("succeeded");

    const taskAfter = await rig.req("GET", `/v1/tasks/${code2}`, { token: staffKey });
    expect(taskAfter.json.task.status).toBe("done");
    expect(taskAfter.json.task.result.text).toBe("Recovered staff task answer");
    expect(sh.gwCfg(A).sent).toHaveLength(2); // 1 for task 1 + 1 for task 2 (never resent)

    // 3) Trigger checkpoint on account A and verify granular state in /v1/status, /v1/accounts, and webhook.
    const updatedAcc = sh.repo.updateAccount(A, { state: "checkpoint", stateNote: "Muse yêu cầu xác minh tài khoản" });
    for (const l of sh.listeners) l("account", updatedAcc);
    await rig.api.webhook.drain();

    const st = await rig.req("GET", "/v1/status", { token: staffKey });
    expect(st.json.accounts.items[0]).toMatchObject({ alias: "Staff A", group: "needs_user", state: "checkpoint" });
    const accs = await rig.req("GET", "/v1/accounts", { token: staffKey });
    expect(accs.json.accounts[0]).toMatchObject({ alias: "Staff A", group: "needs_user", state: "checkpoint" });
    expect(events.some((e) => e.event === "account.attention" && e.data.state === "checkpoint")).toBe(true);
  }, 20_000);
});
