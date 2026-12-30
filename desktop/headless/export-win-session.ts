import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { SqliteModule } from "../src/main/db";
import { defaultWindowsMuseDirs, extractWindowsSessions, type SessionBundle } from "./win-session";

const require = createRequire(import.meta.url);
const sqlite: SqliteModule = require("node:sqlite");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const defaults = defaultWindowsMuseDirs();
const roaming = arg("--roaming") ?? defaults.roaming;
const local = arg("--local") ?? defaults.local;
const outFile = arg("--out") ?? path.resolve("muse-sessions.json");

if (!roaming || !local) {
  console.error("Usage: bun run headless:export -- [--roaming <MuseStudioRoaming>] [--local <MuseStudioLocal>] [--out muse-sessions.json]");
  console.error("Could not auto-detect %APPDATA%\\MuseStudio or %LOCALAPPDATA%\\MuseStudio.");
  process.exit(1);
}

const dbFile = path.join(roaming, "data", "muse.sqlite");
if (!fs.existsSync(dbFile)) {
  console.error(`muse.sqlite not found at ${dbFile}`);
  process.exit(1);
}

// Copy to a local temp directory before opening (required for WAL-mode SQLite over WSL2 /mnt/c DrvFs).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse4ai-exp-"));
const tmpDb = path.join(tmpDir, "muse.sqlite");
let accounts: { id: string; alias: string; proxy_id: string | null }[] = [];
let proxies: { id: string; scheme: string; host: string; port: number; secret_ref: string | null; has_auth: number }[] = [];
try {
  fs.copyFileSync(dbFile, tmpDb);
  for (const s of ["-wal", "-shm"]) if (fs.existsSync(dbFile + s)) fs.copyFileSync(dbFile + s, tmpDb + s);
  const db = new sqlite.DatabaseSync(tmpDb, { readOnly: true });
  try {
    accounts = db.prepare("SELECT id, alias, proxy_id FROM accounts").all() as typeof accounts;
    proxies = db.prepare("SELECT id, scheme, host, port, secret_ref, has_auth FROM proxies").all() as typeof proxies;
  } finally {
    db.close();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const { cookies, vaultPlain, warnings } = extractWindowsSessions(sqlite, { roaming, local }, accounts);
for (const w of warnings) console.warn("[warn]", w);

const proxyById = new Map(proxies.map((p) => [p.id, p]));
const bundle: SessionBundle = {
  version: 1,
  exportedAt: new Date().toISOString(),
  accounts: {},
  vaultPlain,
};

for (const a of accounts) {
  const cookie = cookies.get(a.id);
  if (!cookie) continue;
  let proxyUrl: string | null = null;
  const p = a.proxy_id ? proxyById.get(a.proxy_id) : null;
  if (p && p.scheme !== "direct") {
    let auth = "";
    if (p.has_auth && p.secret_ref && vaultPlain[p.secret_ref]) {
      try {
        const creds = JSON.parse(vaultPlain[p.secret_ref]) as { username?: string; password?: string };
        if (creds.username && creds.password) auth = `${encodeURIComponent(creds.username)}:${encodeURIComponent(creds.password)}@`;
      } catch {
        /* ignore */
      }
    }
    proxyUrl = `${p.scheme}://${auth}${p.host}:${p.port}`;
  }
  bundle.accounts[a.id] = { accountId: a.id, alias: a.alias, cookie, proxyUrl };
}

fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(bundle, null, 2), { mode: 0o600 });
console.log(`Exported ${Object.keys(bundle.accounts).length}/${accounts.length} account session(s) to ${path.resolve(outFile)}`);
console.log("IMPORTANT: Treat this file as a secret (contains live Muse session cookies).");
