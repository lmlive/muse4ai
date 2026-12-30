import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { registerAllLocales } from "@content/locales/all";
import { FakeAdapter } from "../src/main/adapter/fake";
import { FakeHttpChannel, type FakeGwConfig } from "../src/main/adapter/fakeGateway";
import type { HttpChannel } from "../src/main/adapter/muse/httpChannel";
import { ApiController } from "../src/main/api/controller";
import { Coordinator } from "../src/main/coordinator";
import { openDatabase, type SqliteModule } from "../src/main/db";
import { BlobStore } from "../src/main/employee/blobs";
import { MuseFiles } from "../src/main/employee/museFiles";
import { EmployeeService } from "../src/main/employee/service";
import { EmployeeStore } from "../src/main/employee/store";
import { TaskService } from "../src/main/employee/tasks";
import { staffHooks, taskHost, type Staff } from "../src/main/employee/wire";
import { MediaStore, readImageSize } from "../src/main/media";
import { makePaths } from "../src/main/paths";
import { defaultSettings, Repo, type JobRow } from "../src/main/repo";
import { Services } from "../src/main/services";
import { Vault } from "../src/main/vault";
import { isDirectProxy } from "../src/shared/directConnection";
import type { Account, ApiAccess, CapabilityKey, Proxy } from "../src/shared/types";
import { BunDirectChannel } from "./bunDirectChannel";
import { defaultWindowsMuseDirs, extractWindowsSessions, findWindowsPowerShell, loadCookieFile, stageRoamingCopy, type AccountSessionEntry } from "./win-session";

registerAllLocales();

const require = createRequire(import.meta.url);
const sqlite: SqliteModule = require("node:sqlite");

function flag(name: string): boolean {
  return process.argv.includes(name);
}
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (flag("--help") || flag("-h")) {
  console.log(`Muse4AI Bun Headless Gateway (no Electron / no desktop packaging)

Usage:
  bun run headless -- [options]

Options:
  --mode auto|real|mock     real = BunDirectChannel to Meta Muse; mock = FakeHttpChannel (default: auto)
  --port <n>                API/MCP HTTP port (default: 47821)
  --access loopback|lan     Bind address: loopback (127.0.0.1) or lan (::/0.0.0.0) (default: loopback)
  --roaming <dir>           Source Windows MuseStudio roaming folder (%APPDATA%\\MuseStudio)
  --local <dir>             Source Windows MuseStudio local folder (%LOCALAPPDATA%\\MuseStudio)
  --work-dir <dir>          Isolated staging dir for SQLite v10 + library (default: ./.headless-data)
  --in-place                Open --roaming directly WITHOUT copying (CAUTION: upgrades DB to v10)
  --cookies <file.json>     Session bundle from headless:export or { "<alias>": "cookie..." } map
  --mock-admin-port <n>     In mock mode, expose local fault-injection HTTP API (default: 47822, 0=off)
  --webhook-url <url>       Override MUSE4AI_WEBHOOK_URL
  --webhook-secret <sec>    Override MUSE4AI_WEBHOOK_SECRET
  --proxy <url>             Override outbound HTTP/HTTPS proxy URL for real mode (e.g. http://172.17.96.1:7897)
  --dry-check               Validate DB, session bundle, and account mapping without starting API/scheduler
  --print-new-key           Always mint and print a fresh 'staff' API key on startup
`);
  process.exit(0);
}

const port = Number(arg("--port") ?? process.env.MUSE4AI_PORT ?? 47821);
const access = ((arg("--access") ?? "loopback") === "lan" ? "lan" : "loopback") as ApiAccess;
const requestedMode = (arg("--mode") ?? "auto") as "auto" | "real" | "mock";
const defaults = defaultWindowsMuseDirs();
const srcRoaming = arg("--roaming") ?? process.env.MUSE4AI_ROAMING ?? defaults.roaming ?? null;
const srcLocal = arg("--local") ?? process.env.MUSE4AI_LOCAL ?? defaults.local ?? null;
const cookiesFile = arg("--cookies") ?? process.env.MUSE4AI_COOKIES ?? null;
const inPlace = flag("--in-place");
const workDir = path.resolve(arg("--work-dir") ?? (inPlace && srcRoaming ? srcRoaming : path.join(process.cwd(), ".headless-data")));
const mockAdminPort = Number(arg("--mock-admin-port") ?? 47822);
const webhookUrl = arg("--webhook-url") ?? process.env.MUSE4AI_WEBHOOK_URL ?? null;
const webhookSecret = arg("--webhook-secret") ?? process.env.MUSE4AI_WEBHOOK_SECRET ?? null;
const proxyOverride = arg("--proxy") ?? process.env.MUSE4AI_PROXY ?? null;
const dryCheck = flag("--dry-check");

// 1) Prepare isolated working directory (cloning Windows MuseStudio roaming data when provided)
if (srcRoaming && !inPlace) {
  if (!fs.existsSync(path.join(workDir, "data", "muse.sqlite")) || flag("--resync-db")) {
    console.log(`[headless] Staging safe copy of Windows MuseStudio from ${srcRoaming} -> ${workDir}`);
    stageRoamingCopy(srcRoaming, workDir);
  } else {
    console.log(`[headless] Reusing existing staged DB in ${workDir} (pass --resync-db to refresh from ${srcRoaming})`);
  }
}

const paths = makePaths(workDir, path.join(workDir, "local"), path.join(workDir, "library"));
for (const d of [paths.roaming, paths.local, paths.backups, paths.logs, paths.thumbs, paths.refs, paths.defaultLibrary, paths.employees]) {
  fs.mkdirSync(d, { recursive: true });
}

// 2) Open SQLite (native node:sqlite in Bun 1.4+)
const opened = openDatabase(sqlite, paths.db, paths.backups);
if (opened.migratedFrom !== null) {
  console.log(`[headless] Migrated SQLite schema v${opened.migratedFrom} -> v10 (backup: ${opened.backupPath})`);
}
const repo = new Repo(opened.db);

// 3) Load sessions (cookies + proxy vault secrets)
const cookieByAccount = new Map<string, AccountSessionEntry>();
const plainSecrets = new Map<string, string>();

if (cookiesFile) {
  const loaded = loadCookieFile(cookiesFile);
  for (const [k, v] of loaded.byKey) cookieByAccount.set(k, v);
  for (const [k, v] of Object.entries(loaded.vaultPlain)) plainSecrets.set(k, v);
  console.log(`[headless] Loaded session bundle from ${path.resolve(cookiesFile)}`);
} else if (srcRoaming && srcLocal && findWindowsPowerShell()) {
  const accs = repo.listAccounts().map((a) => ({ id: a.id, alias: a.alias }));
  const extracted = extractWindowsSessions(sqlite, { roaming: srcRoaming, local: srcLocal }, accs);
  for (const w of extracted.warnings) console.warn(`[headless][warn] ${w}`);
  for (const [id, cookie] of extracted.cookies) cookieByAccount.set(id, { accountId: id, cookie });
  for (const [k, v] of Object.entries(extracted.vaultPlain)) plainSecrets.set(k, v);
  console.log(`[headless] Auto-decrypted ${extracted.cookies.size}/${accs.length} Windows Muse4AI account cookie(s)`);
}

function sessionForAccount(a: Account): AccountSessionEntry | null {
  return cookieByAccount.get(a.id) ?? cookieByAccount.get(a.alias) ?? cookieByAccount.get(a.alias.toLowerCase()) ?? null;
}

const hasAnyCookies = repo.listAccounts().some((a) => !!sessionForAccount(a)) || cookieByAccount.size > 0;
const mode: "real" | "mock" = requestedMode === "auto" ? (hasAnyCookies ? "real" : "mock") : requestedMode;

// If cookies file provided entries not yet in DB (e.g. running on Linux without copying Windows muse.sqlite), seed them!
if (mode === "real" && repo.listAccounts().length === 0 && cookieByAccount.size > 0) {
  const seen = new Set<AccountSessionEntry>();
  const directProxy = repo.insertProxy({ label: "Direct", scheme: "direct", host: "127.0.0.1", port: 9, secretRef: null, now: Date.now() });
  repo.updateProxy(directProxy.id, { health: "healthy" });
  for (const entry of cookieByAccount.values()) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    const alias = entry.alias || entry.accountId || `Muse-${seen.size}`;
    const acc = repo.insertAccount({ alias, avatar: 0, proxyId: directProxy.id, now: Date.now() });
    repo.updateAccount(acc.id, { state: "ready", execMode: "http" });
    cookieByAccount.set(acc.id, entry);
  }
}

// Vault backed by vault.json + decrypted Windows plain secrets overlay
const diskVault = new Vault(paths.vault, {
  available: () => false,
  encrypt: (s) => Buffer.from(s, "utf8"),
  decrypt: (b) => b.toString("utf8"),
});
const vault = {
  get(ref: string): string | null {
    if (plainSecrets.has(ref)) return plainSecrets.get(ref)!;
    try {
      return diskVault.get(ref);
    } catch {
      return null;
    }
  },
  set(ref: string, value: string): void {
    plainSecrets.set(ref, value);
    diskVault.set(ref, value);
  },
  delete(ref: string): void {
    plainSecrets.delete(ref);
    diskVault.delete(ref);
  },
};

/**
 * Inside the Linux container `127.0.0.1:7897` is the container itself — the proxy (and its socks5 listener) lives on
 * the Windows host, reachable only through the docker bridge. A bundle's `socks5://127.0.0.1:7897` therefore dies on
 * connect, which surfaced as a mute `status 0` and got blamed on the session expiry.
 */
function toReachableProxy(url: string): string {
  if (process.platform !== "linux") return url;
  const m = /^(socks5h?|http|https):\/\/(?:127\.0\.0\.1|localhost):(\d+)$/i.exec(url.trim());
  if (!m) return url;
  if (!fs.existsSync("/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe")) return url;
  // The host's HTTP listener is what worked in every live probe; socks5 from the bridge is not served.
  return `http://172.17.96.1:${m[2]}`;
}

function proxyUrlForAccount(a: Account): string | null {
  if (proxyOverride) return proxyOverride;
  const override = sessionForAccount(a)?.proxyUrl;
  if (override !== undefined) return override === "" ? null : toReachableProxy(override);
  if (!a.proxyId) return null;
  const p: Proxy | null = repo.getProxy(a.proxyId);
  if (!p || isDirectProxy(p)) return null;
  if (p.host === "127.0.0.1" && process.platform === "linux" && fs.existsSync("/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe")) {
    return `http://172.17.96.1:${p.port}`;
  }
  let auth = "";
  const secretRef = p.hasAuth ? repo.proxySecretRef(p.id) : null;
  if (secretRef) {
    const raw = vault.get(secretRef);
    if (raw) {
      try {
        const c = JSON.parse(raw) as { username?: string; password?: string };
        if (c.username && c.password) auth = `${encodeURIComponent(c.username)}:${encodeURIComponent(c.password)}@`;
      } catch {
        /* ignore */
      }
    }
  }
  return `${p.scheme}://${auth}${p.host}:${p.port}`;
}

// 4) Wire Coordinator + Channels + Employees + Tasks + API/MCP
const bus = new EventEmitter();
bus.setMaxListeners(0);
const emit = (type: string, payload: unknown) => {
  if (type === "job" && payload) bus.emit("job", payload);
  if (type === "account" && payload) bus.emit("account", payload);
};

const media = new MediaStore({
  libraryDir: () => paths.defaultLibrary,
  thumbsDir: paths.thumbs,
  refsDir: paths.refs,
  probe: async (file, mime) => {
    const buf = fs.readFileSync(file);
    if (mime.startsWith("video/")) {
      return { width: 1280, height: 720, durationMs: 10_000, thumbnail: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
    }
    const sz = readImageSize(buf);
    return { width: sz?.width ?? 1024, height: sz?.height ?? 1024, durationMs: null, thumbnail: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
  },
});

const fakeChannels = new Map<string, FakeHttpChannel>();
const fakeCfgs = new Map<string, FakeGwConfig>();
const realChannels = new Map<string, BunDirectChannel>();

function getFakeCfg(accountId: string): FakeGwConfig {
  let c = fakeCfgs.get(accountId);
  if (!c) {
    c = { ackDelayMs: 20, completeMs: 150 };
    fakeCfgs.set(accountId, c);
  }
  return c;
}

const channelFor = (accountId: string): HttpChannel => {
  if (mode === "mock") {
    let ch = fakeChannels.get(accountId);
    if (!ch) {
      ch = new FakeHttpChannel(accountId, getFakeCfg(accountId));
      fakeChannels.set(accountId, ch);
    }
    return ch;
  }
  let ch = realChannels.get(accountId);
  if (!ch) {
    ch = new BunDirectChannel({
      cookie: () => {
        const a = repo.getAccount(accountId);
        return a ? (sessionForAccount(a)?.cookie ?? null) : null;
      },
      proxyUrl: () => {
        const a = repo.getAccount(accountId);
        return a ? proxyUrlForAccount(a) : null;
      },
    });
    realChannels.set(accountId, ch);
  }
  return ch;
};

let staff: Staff | null = null;
const coord = new Coordinator({
  repo,
  secretStore: () => ({ level: "plain", backend: "headless", unreadable: 0 }),
  media,
  adapterFor: (id) => new FakeAdapter(id, { submitDelayMs: 10, generateDelayMs: 50 }),
  ui: {
    openLogin: async () => false,
    cancelLogin: () => undefined,
    setVibesEnabled: () => undefined,
    showTakeover: () => undefined,
    hideTakeover: () => undefined,
    applyProxy: () => undefined,
    destroy: async () => undefined,
  },
  vault,
  testProxy: async () => ({ ok: true, ip: "127.0.0.1", country: "LOCAL", latencyMs: 1 }),
  emit,
  notify: (n) => console.log(`[notice][${n.kind}] ${n.title} — ${n.body}`),
  log: (level, scope, msg, data) => {
    if (level !== "info" || process.env.MUSE4AI_DEBUG) console.log(`[${level}][${scope}] ${msg}`, data ?? "");
  },
  diskFree: async () => 50 * 1024 ** 3,
  defaults: { ...defaultSettings(paths.defaultLibrary), apiEnabled: true, apiPort: port, apiAccess: access, httpBridge: true },
  version: "2.1.1-beta.5-headless",
  channelFor,
  dropChannel: (id) => {
    realChannels.get(id)?.close();
    realChannels.delete(id);
    fakeChannels.delete(id);
  },
  ...staffHooks(() => staff),
});

// Enable Muse capabilities & ensure headless HTTP-only execution
const ALL_CAPS: Partial<Record<CapabilityKey, boolean>> = {
  "image.text": true,
  "image.reference": true,
  "video.text": true,
  "video.reference": true,
  "chat.text": true,
  "muse.video.extend": true,
};
coord.testSetVerified(ALL_CAPS);
coord.setSetting("apiEnabled", true);
coord.setSetting("apiPort", port);
coord.setSetting("apiAccess", access);
coord.setSetting("httpBridge", true);

// Seed a mock account if running in mock mode with an empty DB
if (mode === "mock" && repo.listAccounts().length === 0) {
  const p = repo.insertProxy({ label: "Mock Direct", scheme: "direct", host: "127.0.0.1", port: 9, secretRef: null, now: Date.now() });
  repo.updateProxy(p.id, { health: "healthy" });
  const a = repo.insertAccount({ alias: "MockMuse", avatar: 0, proxyId: p.id, now: Date.now() });
  repo.updateAccount(a.id, { state: "ready", execMode: "http", capabilities: ALL_CAPS });
  FakeHttpChannel.fsOf(a.id).seed("IDENTITY.md", "I am MockMuse headless employee.\n");
} else {
  // For imported Windows accounts: enforce HTTP path & mark proxies healthy for direct Bun execution
  for (const p of repo.listProxies()) {
    if (p.health !== "healthy") repo.updateProxy(p.id, { health: "healthy" });
  }
  for (const a of repo.listAccounts()) {
    const hasCk = !!sessionForAccount(a);
    const patch: Partial<Account> = { execMode: "http", capabilities: { ...ALL_CAPS, ...a.capabilities } };
    if (mode === "mock" && a.state !== "ready") patch.state = "ready";
    // Only a brand-new account with an exported cookie bundle is promoted to ready.
    // A needs_login account must stay needs_login: restarting the gateway does not
    // refresh a dead session, it only hid the failure until the first real send.
    if (mode === "real" && hasCk && a.state === "new") {
      patch.state = "ready";
      patch.stateNote = null;
    }
    repo.updateAccount(a.id, patch);
  }
}

if (dryCheck) {
  console.log("[headless][dry-check] OK");
  for (const a of repo.listAccounts()) {
    const s = sessionForAccount(a);
    console.log(`  - ${a.alias} (${a.id}): cookie=${s ? "yes" : "no"}, proxy=${proxyUrlForAccount(a) ?? "direct"}, state=${a.state}`);
  }
  opened.db.close();
  process.exit(0);
}

const employeeStore = new EmployeeStore(repo);
const employees = new EmployeeService(employeeStore, new BlobStore(paths.employees), {
  now: () => Date.now(),
  accounts: () => coord.accounts(),
  account: (id) => coord.account(id),
  files: (id, o) => new MuseFiles(channelFor(id), { connect: async (signal) => void (await coord.exec.ensureConnected(id, signal)), wake: o?.wake }),
  channelOpen: (id) => channelFor(id).isOpen(),
  useChannel: (id) => coord.exec.hold(id),
  hold: (id) => coord.holdForEmployee(id),
  emit,
  notify: (n) => console.log(`[notice][${n.kind}] ${n.title} — ${n.body}`),
  log: (l, s, m, d) => {
    if (l !== "info" || process.env.MUSE4AI_DEBUG) console.log(`[${l}][${s}] ${m}`, d ?? "");
  },
});
const tasks = new TaskService(
  employeeStore,
  employees,
  taskHost(coord, repo, {
    now: () => Date.now(),
    emit,
    notify: (n) => console.log(`[notice][${n.kind}] ${n.title} — ${n.body}`),
    log: (l, s, m, d) => {
      if (l !== "info" || process.env.MUSE4AI_DEBUG) console.log(`[${l}][${s}] ${m}`, d ?? "");
    },
  }),
);
staff = { employees, tasks };

const services = new Services({
  repo,
  coord,
  media,
  os: {
    trashItem: async (f) => {
      const trash = path.join(workDir, ".trash");
      fs.mkdirSync(trash, { recursive: true });
      if (fs.existsSync(f)) fs.renameSync(f, path.join(trash, `${Date.now()}-${path.basename(f)}`));
    },
    showItemInFolder: () => undefined,
    openPath: async () => "",
    copyFileToClipboard: () => undefined,
  },
  emit,
  logFiles: () => [],
  appInfo: () => ({ mode, runtime: `bun/${process.versions.bun ?? "unknown"}` }),
});

const api = new ApiController({
  repo,
  coord,
  services,
  staff,
  vault,
  emit,
  notify: (n) => console.log(`[notice][${n.kind}] ${n.title} — ${n.body}`),
  log: (l, s, m, d) => {
    if (l !== "info" || process.env.MUSE4AI_DEBUG) console.log(`[${l}][${s}] ${m}`, d ?? "");
  },
  subscribeJobs: (fn) => {
    bus.on("job", fn);
    return () => bus.off("job", fn);
  },
  subscribeAccounts: (fn) => {
    bus.on("account", fn);
    return () => bus.off("account", fn);
  },
  webhook: webhookUrl ? { config: { url: webhookUrl, secret: webhookSecret } } : undefined,
  version: "2.1.1-beta.5-headless",
  binDir: path.join(paths.local, "bin"),
});

coord.recover();
tasks.recover();
await api.init();

// Ensure at least one usable API key is printed if requested or none exists
let mintedToken: string | null = null;
const activeKeys = api.status().keys.filter((k) => !k.revokedAt);
if (flag("--print-new-key") || activeKeys.length === 0) {
  const name = `Headless-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
  mintedToken = api.createKey(name, "staff").token;
}

// Optional mock fault-injection admin server (loopback only)
let mockAdmin: http.Server | null = null;
if (mode === "mock" && mockAdminPort > 0) {
  mockAdmin = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const acc = (body.account ? repo.listAccounts().find((a) => a.id === body.account || a.alias === body.account) : repo.listAccounts()[0]) ?? null;
    if (req.method === "POST" && url.pathname === "/_dev/inject-review" && acc) {
      getFakeCfg(acc.id).script = [
        { phase: "ack", noAck: true, delivered: body.delivered !== false },
        ...Array.from({ length: 20 }, () => ({ phase: "history" as const, error: "stream_lost" as const })),
      ];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, account: acc.alias, injected: "needs_review" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/_dev/inject-widget" && acc) {
      getFakeCfg(acc.id).reply = () => ({
        text: body.text ?? "Connector approval required before uploading.",
        pendingWidgets: [{ kind: body.kind ?? "approval", title: body.title ?? "Approve Google Drive connector", count: 1 }],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, account: acc.alias, injected: "pending_widget" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/_dev/inject-checkpoint" && acc) {
      const updated = repo.updateAccount(acc.id, { state: "checkpoint", stateNote: body.note ?? "Muse yêu cầu xác minh tài khoản" });
      emit("account", updated);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, account: acc.alias, state: "checkpoint" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/_dev/reset" && acc) {
      getFakeCfg(acc.id).script = [];
      getFakeCfg(acc.id).reply = undefined;
      const updated = repo.updateAccount(acc.id, { state: "ready", stateNote: null });
      emit("account", updated);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, account: acc.alias }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found", endpoints: ["/_dev/inject-review", "/_dev/inject-widget", "/_dev/inject-checkpoint", "/_dev/reset"] }));
  });
  await new Promise<void>((resolve) => mockAdmin!.listen(mockAdminPort, "127.0.0.1", resolve));
}

const ticker = setInterval(() => {
  void coord.tick();
  tasks.tick();
  employees.tick();
}, 1_000);

console.log("\n========================================================");
console.log(`Muse4AI Bun Headless Gateway READY (mode=${mode})`);
console.log(`  REST API : http://127.0.0.1:${port}/v1`);
console.log(`  MCP URL  : http://127.0.0.1:${port}/mcp`);
console.log(`  OpenAPI  : http://127.0.0.1:${port}/v1/openapi.json`);
console.log(`  WorkDir  : ${workDir}`);
if (webhookUrl) console.log(`  Webhook  : ${webhookUrl}`);
if (mockAdmin) console.log(`  MockAdmin: http://127.0.0.1:${mockAdminPort}/_dev/*`);
console.log(`  Accounts : ${repo.listAccounts().map((a) => `${a.alias}(${a.state}, cookie=${sessionForAccount(a) ? "yes" : "no"})`).join(", ") || "(none)"}`);
console.log(`  Employees: ${employees.list().map((e) => `@${e.handle}`).join(", ") || "(none)"}`);
if (mintedToken) console.log(`  Staff Key: ${mintedToken}`);
else console.log(`  API Keys : ${activeKeys.length} existing key(s) loaded from muse.sqlite (pass --print-new-key to mint a new one)`);
console.log("========================================================\n");

async function shutdown() {
  console.log("\n[headless] Shutting down...");
  clearInterval(ticker);
  mockAdmin?.close();
  tasks.stop();
  employees.stop();
  await api.shutdown();
  await coord.stop();
  opened.db.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
