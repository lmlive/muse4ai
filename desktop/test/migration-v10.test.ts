import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { openDatabase, readSchemaVersion, SCHEMA_VERSION } from "../src/main/db";
import { Repo } from "../src/main/repo";
import { sqlite } from "./helpers";

it("upgrades v9 to v10 with backup, defaults pending_widgets to [] and persists sanitized widgets across reopen", () => {
  expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(10);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v10-"));
  const file = path.join(dir, "store.sqlite");
  const backups = path.join(dir, "backups");
  try {
    const v9 = openDatabase(sqlite, file, backups, { targetVersion: 9 });
    v9.db.prepare("INSERT INTO jobs(id,kind,mode,prompt,state,created_at,updated_at,rev) VALUES('j1','chat','text','hello','completed',1,1,1)").run();
    v9.db.close();

    const v10 = openDatabase(sqlite, file, backups);
    expect(v10.migratedFrom).toBe(9);
    expect(v10.backupPath).toBeTruthy();
    const old = new sqlite.DatabaseSync(v10.backupPath!, { readOnly: true });
    expect(readSchemaVersion(old)).toBe(9);
    old.close();

    let repo = new Repo(v10.db);
    expect(repo.getJob("j1")!.pendingWidgets).toEqual([]);
    repo.updateJob("j1", { pendingWidgets: [{ kind: "approval", title: "Confirm Drive upload", count: 1 }] }, 2);
    v10.db.close();

    const again = openDatabase(sqlite, file, backups);
    repo = new Repo(again.db);
    expect(repo.getJob("j1")!.pendingWidgets).toEqual([{ kind: "approval", title: "Confirm Drive upload", count: 1 }]);
    again.db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
