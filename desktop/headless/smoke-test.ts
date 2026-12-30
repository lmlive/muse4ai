import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse4ai-bun-smoke-"));
const hooks: { event: string | undefined; sig: string | undefined; body: unknown }[] = [];

const sink = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  hooks.push({
    event: String(req.headers["x-muse4ai-event"] ?? ""),
    sig: String(req.headers["x-muse4ai-signature"] ?? ""),
    body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
  });
  res.end("ok");
});
await new Promise<void>((r) => sink.listen(0, "127.0.0.1", r));
const sinkPort = (sink.address() as { port: number }).port;
const apiPort = 47921;
const adminPort = 47922;

const proc = spawn(
  "bun",
  [
    "--preload",
    "./headless/bun-raw-plugin.ts",
    "./headless/server.ts",
    "--mode",
    "mock",
    "--port",
    String(apiPort),
    "--mock-admin-port",
    String(adminPort),
    "--work-dir",
    workDir,
    "--webhook-url",
    `http://127.0.0.1:${sinkPort}/hook`,
    "--webhook-secret",
    "whsec_smoke",
    "--print-new-key",
  ],
  { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
);

let stdout = "";
let stderr = "";
proc.stdout.on("data", (d) => {
  stdout += d.toString();
});
proc.stderr.on("data", (d) => {
  stderr += d.toString();
});

try {
  let key = "";
  for (let i = 0; i < 60; i++) {
    const m = /Staff Key:\s*(msk_\S+)/.exec(stdout);
    if (m) {
      key = m[1];
      break;
    }
    await Bun.sleep(100);
  }
  if (!key) {
    throw new Error(`Headless gateway failed to start.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
  }
  console.log("1) Started Bun headless gateway OK, key:", key.slice(0, 12) + "...");

  const base = `http://127.0.0.1:${apiPort}`;
  const admin = `http://127.0.0.1:${adminPort}`;
  const h = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };

  const st = (await fetch(`${base}/v1/status`, { headers: h }).then((r) => r.json())) as {
    accounts: { items: { alias: string; group: string; state: string }[] };
  };
  console.log("2) /v1/status accounts:", JSON.stringify(st.accounts.items.map((a) => ({ alias: a.alias, group: a.group, state: a.state }))));

  const mcpList = (await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...h, "MCP-Protocol-Version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }).then((r) => r.json())) as { result: { tools: { name: string }[] } };
  const hasResolve = mcpList.result.tools.some((t) => t.name === "muse_resolve_review");
  console.log("3) MCP tools count:", mcpList.result.tools.length, "has muse_resolve_review:", hasResolve);
  if (!hasResolve) throw new Error("Missing muse_resolve_review in MCP tools");

  await fetch(`${admin}/_dev/inject-widget`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Approve Drive Upload" }),
  });
  const chatRes = (await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...h, "MCP-Protocol-Version": "2025-11-25" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "muse_chat", arguments: { prompt: "Upload zip", wait_seconds: 10, request_id: "smoke-w1" } },
    }),
  }).then((r) => r.json())) as {
    result: { structuredContent: { job: { status: string; needs_human: boolean; result: { pending_widgets: unknown[] } } } };
  };
  const job = chatRes.result.structuredContent.job;
  console.log("4) Chat with widget -> status:", job.status, "needs_human:", job.needs_human, "pending_widgets:", JSON.stringify(job.result.pending_widgets));
  if (!job.needs_human || !job.result.pending_widgets.length) throw new Error("Expected needs_human + pending_widgets");

  await fetch(`${admin}/_dev/inject-checkpoint`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  await Bun.sleep(250);
  console.log("5) Webhooks received:", JSON.stringify(hooks.map((x) => ({ event: x.event, signed: x.sig?.startsWith("sha256=") }))));
  if (!hooks.some((x) => x.event === "job.pending_widget") || !hooks.some((x) => x.event === "account.attention")) {
    throw new Error("Missing expected webhook deliveries");
  }
  console.log("SMOKE TEST PASSED!");
} finally {
  proc.kill("SIGTERM");
  sink.close();
  fs.rmSync(workDir, { recursive: true, force: true });
}
