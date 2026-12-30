import { execFileSync } from "node:child_process";
import { createDecipheriv, createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SqliteModule } from "../src/main/db";

export interface AccountSessionEntry {
  accountId?: string;
  alias?: string;
  cookie: string;
  proxyUrl?: string | null;
}

export interface SessionBundle {
  version: 1;
  exportedAt: string;
  accounts: Record<string, AccountSessionEntry>;
  vaultPlain?: Record<string, string>;
}

const WSL_PS = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

/** Returns the Windows PowerShell executable on native Windows or WSL2, or null elsewhere. */
export function findWindowsPowerShell(): string | null {
  if (process.platform === "win32") return "powershell.exe";
  if (process.platform === "linux" && fs.existsSync(WSL_PS)) return WSL_PS;
  return null;
}

/** Default Windows Muse4AI data directories (`BRAND.dataDir = "MuseStudio"`), supporting both native Windows and WSL2. */
export function defaultWindowsMuseDirs(): { roaming: string | null; local: string | null } {
  if (process.platform === "win32") {
    const roaming = process.env.APPDATA ? path.join(process.env.APPDATA, "MuseStudio") : null;
    const local = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "MuseStudio") : null;
    return {
      roaming: roaming && fs.existsSync(roaming) ? roaming : null,
      local: local && fs.existsSync(local) ? local : null,
    };
  }
  if (process.platform === "linux" && fs.existsSync("/mnt/c/Users")) {
    try {
      for (const entry of fs.readdirSync("/mnt/c/Users")) {
        if (["All Users", "Default", "Default User", "Public", "defaultuser0"].includes(entry)) continue;
        const roaming = path.join("/mnt/c/Users", entry, "AppData", "Roaming", "MuseStudio");
        const local = path.join("/mnt/c/Users", entry, "AppData", "Local", "MuseStudio");
        if (fs.existsSync(path.join(roaming, "data", "muse.sqlite"))) {
          return { roaming, local: fs.existsSync(local) ? local : null };
        }
      }
    } catch {
      /* ignore */
    }
  }
  return { roaming: null, local: null };
}

function safeCopyFile(src: string, dst: string): void {
  try {
    fs.copyFileSync(src, dst);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EINVAL") {
      fs.writeFileSync(dst, fs.readFileSync(src));
      return;
    }
    throw e;
  }
}

function safeCopyDir(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) safeCopyDir(s, d);
    else if (ent.isFile()) safeCopyFile(s, d);
  }
}

/**
 * Safely clones the roaming store (`data/muse.sqlite`, `vault.json`, `employees/`) into `workDir`
 * so the official Windows Muse4AI (Schema v9) is never upgraded to Schema v10 or modified in place.
 */
export function stageRoamingCopy(srcRoaming: string, workDir: string): void {
  fs.mkdirSync(path.join(workDir, "data"), { recursive: true });
  const srcDb = path.join(srcRoaming, "data", "muse.sqlite");
  if (!fs.existsSync(srcDb)) throw new Error(`Source muse.sqlite not found at ${srcDb}`);
  for (const suffix of ["", "-wal", "-shm"]) {
    const f = srcDb + suffix;
    const dst = path.join(workDir, "data", "muse.sqlite" + suffix);
    if (fs.existsSync(f)) safeCopyFile(f, dst);
    else fs.rmSync(dst, { force: true });
  }
  const srcVault = path.join(srcRoaming, "vault.json");
  if (fs.existsSync(srcVault)) safeCopyFile(srcVault, path.join(workDir, "vault.json"));
  const srcEmp = path.join(srcRoaming, "employees");
  const dstEmp = path.join(workDir, "employees");
  if (fs.existsSync(srcEmp)) safeCopyDir(srcEmp, dstEmp);
}

/**
 * Batch-decrypts Windows DPAPI base64 blobs using the current Windows user's credentials via PowerShell.
 * Only works on Windows (`process.platform === "win32"`).
 */
export function dpapiUnprotectBatchWindows(items: Record<string, string>): Record<string, Buffer> {
  const psExe = findWindowsPowerShell();
  if (!psExe) return {};
  const keys = Object.keys(items);
  if (!keys.length) return {};
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$raw = [Console]::In.ReadToEnd()",
    "$obj = ConvertFrom-Json $raw",
    "$out = @{}",
    "foreach ($p in $obj.PSObject.Properties) {",
    "  try {",
    "    $bytes = [Convert]::FromBase64String([string]$p.Value)",
    "    $dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "    $out[$p.Name] = [Convert]::ToBase64String($dec)",
    "  } catch { $out[$p.Name] = $null }",
    "}",
    "$out | ConvertTo-Json -Compress",
  ].join("; ");
  const stdout = execFileSync(psExe, ["-NoProfile", "-NonInteractive", "-Command", psScript], {
    input: JSON.stringify(items),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout.trim() || "{}") as Record<string, string | null>;
  const out: Record<string, Buffer> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string" && v.length) out[k] = Buffer.from(v, "base64");
  }
  return out;
}

/** Decrypts a single Chromium AES-256-GCM cookie blob (`v10`/`v11`), stripping Chromium v24+ 32-byte host hash prefix. */
export function decryptChromiumCookie(enc: Uint8Array, masterKey: Buffer, hostKey: string, dbVersion: number): string | null {
  const buf = Buffer.from(enc.buffer, enc.byteOffset, enc.byteLength);
  if (buf.length < 3 + 12 + 16) return null;
  const prefix = buf.subarray(0, 3).toString("ascii");
  if (prefix !== "v10" && prefix !== "v11") return null;
  const nonce = buf.subarray(3, 15);
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(15, buf.length - 16);
  try {
    const decipher = createDecipheriv("aes-256-gcm", masterKey, nonce);
    decipher.setAuthTag(tag);
    let plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (plain.length >= 32) {
      const hostHash = createHash("sha256").update(hostKey, "utf8").digest();
      if (plain.subarray(0, 32).equals(hostHash) || dbVersion >= 24) {
        if (plain.subarray(0, 32).equals(hostHash)) plain = plain.subarray(32);
      }
    }
    return plain.toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Extracts decrypted Muse cookies and DPAPI vault secrets directly from a Windows Muse4AI installation.
 * Copies Chromium's `Network/Cookies` to a temp file before reading so it works even if Muse4AI is open.
 */
export function extractWindowsSessions(
  sqlite: SqliteModule,
  dirs: { roaming: string; local: string },
  accounts: { id: string; alias: string }[],
): { cookies: Map<string, string>; vaultPlain: Record<string, string>; warnings: string[] } {
  const cookies = new Map<string, string>();
  const vaultPlain: Record<string, string> = {};
  const warnings: string[] = [];

  if (!findWindowsPowerShell()) {
    warnings.push("Auto-decrypting Windows Chromium cookies/DPAPI requires Windows or WSL2. Use --cookies <bundle.json> on standalone Linux.");
    return { cookies, vaultPlain, warnings };
  }

  const dpapiInputs: Record<string, string> = {};

  // 1) Read Chromium Local State os_crypt.encrypted_key
  const localStateFile = path.join(dirs.local, "profiles", "Local State");
  if (fs.existsSync(localStateFile)) {
    try {
      const ls = JSON.parse(fs.readFileSync(localStateFile, "utf8")) as { os_crypt?: { encrypted_key?: string } };
      const b64 = ls.os_crypt?.encrypted_key;
      if (b64) {
        const raw = Buffer.from(b64, "base64");
        if (raw.subarray(0, 5).toString("ascii") === "DPAPI") {
          dpapiInputs["__master_key__"] = raw.subarray(5).toString("base64");
        }
      }
    } catch (e) {
      warnings.push(`Failed reading Local State: ${String((e as Error)?.message ?? e)}`);
    }
  } else {
    warnings.push(`Local State not found at ${localStateFile}`);
  }

  // 2) Read vault.json entries
  const vaultFile = path.join(dirs.roaming, "vault.json");
  if (fs.existsSync(vaultFile)) {
    try {
      const v = JSON.parse(fs.readFileSync(vaultFile, "utf8")) as Record<string, string>;
      for (const [k, val] of Object.entries(v)) {
        if (val.startsWith("plain:")) vaultPlain[k] = Buffer.from(val.slice(6), "base64").toString("utf8");
        else if (val.startsWith("dpapi:")) dpapiInputs[`vault:${k}`] = val.slice(6);
      }
    } catch (e) {
      warnings.push(`Failed reading vault.json: ${String((e as Error)?.message ?? e)}`);
    }
  }

  const decrypted = dpapiUnprotectBatchWindows(dpapiInputs);
  const masterKey = decrypted["__master_key__"] ?? null;
  for (const [k, buf] of Object.entries(decrypted)) {
    if (k.startsWith("vault:")) vaultPlain[k.slice(6)] = buf.toString("utf8");
  }

  if (!masterKey) {
    warnings.push("Could not decrypt Chromium master key from Local State (wrong Windows user or unsupported key format).");
    return { cookies, vaultPlain, warnings };
  }

  // 3) Read per-account Partition Cookies DB
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse4ai-ck-"));
  try {
    for (const acc of accounts) {
      const cookieDb = path.join(dirs.local, "profiles", "Partitions", `acc-${acc.id}`, "Network", "Cookies");
      if (!fs.existsSync(cookieDb)) {
        warnings.push(`Account ${acc.alias} (${acc.id}): Cookies DB not found at ${cookieDb}`);
        continue;
      }
      const copyPath = path.join(tmpDir, `${acc.id}.sqlite`);
      try {
        fs.copyFileSync(cookieDb, copyPath);
        for (const s of ["-wal", "-shm"]) if (fs.existsSync(cookieDb + s)) fs.copyFileSync(cookieDb + s, copyPath + s);
      } catch (e) {
        warnings.push(`Account ${acc.alias} (${acc.id}): Cookies DB is locked (${(e as NodeJS.ErrnoException).code ?? "ERR"}) — close Windows Muse4AI briefly and re-run export.`);
        continue;
      }
      const db = new sqlite.DatabaseSync(copyPath, { readOnly: true });
      try {
        const verRow = db.prepare("SELECT value FROM meta WHERE key='version'").get() as { value?: string } | undefined;
        const dbVersion = Number(verRow?.value ?? 0) || 0;
        const rows = db
          .prepare(
            "SELECT host_key, path, name, value, expires_utc, encrypted_value FROM cookies WHERE host_key LIKE '%muse.ai' OR host_key LIKE '%metaaivm.com' OR host_key LIKE '%facebook.com' OR host_key LIKE '%instagram.com'",
          )
          .all() as {
          host_key: string;
          path: string;
          name: string;
          value: string;
          expires_utc: number | bigint | null;
          encrypted_value: Uint8Array | null;
        }[];
        const byHost = new Map<string, Map<string, string>>();
        const matchedHosts = new Set<string>();
        const nowMs = Date.now();
        let expired = 0;
        let foreign = 0;
        for (const r of rows) {
          // Chromium stores expiry as microseconds since 1601-01-01; 0 means a session cookie (keep it).
          // Values exceed Number.MAX_SAFE_INTEGER and node:sqlite under Bun returns them as BigInt;
          // Number(bigint) throws ERR_OUT_OF_RANGE (Bun 1.4.3).
          const expRaw = r.expires_utc;
          const expUs: bigint =
            typeof expRaw === "bigint" ? expRaw : BigInt(Math.trunc(Number(expRaw ?? 0)));
          const expEpochMs = Number(expUs / 1000n) - 11644473600000;
          if (expUs > 0n && expEpochMs < nowMs) {
            expired++;
            continue;
          }
          // Only muse.ai cookies may be sent to muse.ai — hatch.metaaivm.com / facebook / instagram cookies in the same
          // header bloat it (7.8 KB for liming5) and are exactly the kind of cross-domain cookie Muse's WAF rejects.
          const host = r.host_key.replace(/^\./, "").toLowerCase();
          if (!(host === "muse.ai" || host.endsWith(".muse.ai"))) {
            foreign++;
            continue;
          }
          let val = r.value || "";
          if (!val && r.encrypted_value && r.encrypted_value.length) {
            val = decryptChromiumCookie(r.encrypted_value, masterKey, r.host_key, dbVersion) ?? "";
          }
          if (!val) continue;
          matchedHosts.add(r.host_key);
          if (r.host_key.includes("muse.ai") || r.host_key.includes("metaaivm.com")) {
            let hostPairs = byHost.get(r.host_key);
            if (!hostPairs) {
              hostPairs = new Map<string, string>();
              byHost.set(r.host_key, hostPairs);
            }
            hostPairs.set(r.name, val);
          }
        }
        const orderedHosts = [...byHost.keys()].sort((a, b) => {
          const score = (h: string) => (h === "muse.ai" || h === ".muse.ai" ? 0 : h.endsWith("muse.ai") ? 1 : 2);
          return score(a) - score(b);
        });
        const pairs = new Map<string, string>();
        for (const h of orderedHosts) {
          for (const [k, v] of byHost.get(h)!) {
            if (!pairs.has(k)) pairs.set(k, v);
          }
        }
        if (pairs.size) {
          const header = [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
          cookies.set(acc.id, header);
          if (expired || foreign) {
            warnings.push(
              `Account ${acc.alias} (${acc.id}): skipped ${expired} expired and ${foreign} non-muse.ai cookie(s) at export.`,
            );
          }
          if (!pairs.has("hatch_sess") && !pairs.has("hatch_gw")) {
            warnings.push(`Account ${acc.alias} (${acc.id}): cookies exported (${[...matchedHosts].join(",")}), but hatch_sess/hatch_gw not present.`);
          }
        } else {
          warnings.push(`Account ${acc.alias} (${acc.id}): no decryptable muse.ai cookies found.`);
        }
      } finally {
        db.close();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { cookies, vaultPlain, warnings };
}

/**
 * Loads an exported `SessionBundle` JSON (from `export-win-session.ts`) or a simple `{ "<aliasOrId>": "k=v; ..." }` map.
 */
export function loadCookieFile(filePath: string): {
  byKey: Map<string, AccountSessionEntry>;
  vaultPlain: Record<string, string>;
} {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  const byKey = new Map<string, AccountSessionEntry>();
  const vaultPlain: Record<string, string> = {};
  if (raw && typeof raw === "object" && raw.version === 1 && raw.accounts && typeof raw.accounts === "object") {
    const bundle = raw as unknown as SessionBundle;
    for (const [k, entry] of Object.entries(bundle.accounts)) {
      if (!entry?.cookie) continue;
      byKey.set(k, entry);
      if (entry.accountId) byKey.set(entry.accountId, entry);
      if (entry.alias) byKey.set(entry.alias.toLowerCase(), entry);
    }
    if (bundle.vaultPlain) Object.assign(vaultPlain, bundle.vaultPlain);
    return { byKey, vaultPlain };
  }
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.trim()) {
      const entry: AccountSessionEntry = { alias: k, cookie: v.trim() };
      byKey.set(k, entry);
      byKey.set(k.toLowerCase(), entry);
    } else if (v && typeof v === "object" && typeof (v as { cookie?: unknown }).cookie === "string") {
      const entry = v as AccountSessionEntry;
      byKey.set(k, entry);
      byKey.set(k.toLowerCase(), entry);
      if (entry.accountId) byKey.set(entry.accountId, entry);
      if (entry.alias) byKey.set(entry.alias.toLowerCase(), entry);
    }
  }
  return { byKey, vaultPlain };
}
