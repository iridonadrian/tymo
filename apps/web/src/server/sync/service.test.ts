import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { beforeEach, describe, expect, it } from "vitest";
import { config } from "../config";
import { getDb, resetDbForTests, schema } from "../db";
import { createSave, updateSave } from "../saves";
import { createBackup } from "../backup";
import { getSetting } from "../settings";
import { deriveKey, makeCheck, newSalt } from "./crypto";
import { SyncEngine } from "./engine";
import { SyncFolder } from "./folder";
import { installTriggers } from "./triggers";
import { changePassphrase, disableSync, enableSync, syncNow, syncStatus } from ".";

let folder: string;

beforeEach(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tymo-sync-svc-"));
  await resetDbForTests(`file:${path.join(dir, "t.db")}`);
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "tymo-sync-icloud-"));
});

/** A second computer reading the same folder. */
async function otherComputer(passphrase: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tymo-sync-other-"));
  const client = createClient({ url: `file:${path.join(dir, "o.db")}` });
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: config.migrationsDir });
  await installTriggers(db);
  const sf = new SyncFolder(folder);
  const cfg = (await sf.readConfig())!;
  const key = await deriveKey(passphrase, Buffer.from(cfg.salt, "base64"));
  const engine = new SyncEngine({
    db,
    folder: sf,
    key,
    deviceId: "eeeeeeeeeeeeeeee",
    filesDir: path.join(dir, "files"),
  });
  return { db, engine, close: () => client.close() };
}

describe("sync in the app", () => {
  it("sends saves made through the app, existing ones included, to another computer", async () => {
    const before = await createSave({ url: "https://example.org/old", title: "Saved before sync" });
    const r = await enableSync({ folder, passphrase: "a long passphrase" });
    expect(r.joined).toBe(false);
    const after = await createSave({
      url: "https://example.org/new",
      title: "Saved after",
      tags: ["x"],
    });
    await updateSave(before.id, { notes: "edited" });
    await syncNow();
    const status = await syncStatus();
    expect(status).toMatchObject({ enabled: true, devices: 1, lastError: null, queued: 0 });

    const other = await otherComputer("a long passphrase");
    await other.engine.importChanges();
    const rows = await other.db.all<{ id: string; title: string; notes: string | null }>(
      sql`SELECT id, title, notes FROM saves ORDER BY title`,
    );
    expect(rows).toEqual([
      { id: after.id, title: "Saved after", notes: null },
      { id: before.id, title: "Saved before sync", notes: "edited" },
    ]);
    other.close();
  });

  it("receives changes from another computer and makes them searchable here", async () => {
    await enableSync({ folder, passphrase: "a long passphrase" });
    const other = await otherComputer("a long passphrase");
    await other.db.run(sql`INSERT INTO saves (id, seq, title, url, normalized_url)
      VALUES ('remote-1', 1, 'Kyoto travel notes', 'https://kyoto.example/', 'https://kyoto.example/')`);
    await other.engine.exportChanges();
    await syncNow();
    const db = await getDb();
    expect(await db.all(sql`SELECT title FROM saves WHERE id = 'remote-1'`)).toEqual([
      { title: "Kyoto travel notes" },
    ]);
    expect(
      await db.all(sql`SELECT rowid FROM saves_fts WHERE saves_fts MATCH 'kyoto'`),
    ).toHaveLength(1);
    other.close();
  });

  it("refuses a wrong passphrase for an existing library, and an unsafe folder", async () => {
    await enableSync({ folder, passphrase: "a long passphrase" });
    await disableSync();
    await expect(enableSync({ folder, passphrase: "something else" })).rejects.toThrow(
      /doesn't match/,
    );
    await expect(
      enableSync({ folder: "relative/path", passphrase: "a long passphrase" }),
    ).rejects.toThrow();
    await expect(
      enableSync({ folder: config.dataDir, passphrase: "a long passphrase" }),
    ).rejects.toThrow(/outside/);
    await expect(enableSync({ folder, passphrase: "short" })).rejects.toThrow(/8 characters/);
  });

  it("won't start a new library over someone else's sync files", async () => {
    fs.mkdirSync(path.join(folder, "blobs"));
    fs.writeFileSync(path.join(folder, "blobs", "keep.txt"), "not Tymo's");
    await expect(enableSync({ folder, passphrase: "a long passphrase" })).rejects.toThrow(
      /no Tymo library settings/,
    );
    expect(fs.existsSync(path.join(folder, "tymo-sync.json"))).toBe(false);
    expect(fs.readFileSync(path.join(folder, "blobs", "keep.txt"), "utf8")).toBe("not Tymo's");
  });

  it("keeps every folder path inside the sync folder", async () => {
    expect(() => new SyncFolder("/")).toThrow(/Invalid sync folder/);
    const sf = new SyncFolder(path.join(folder, "sub", "..", "lib"));
    expect(sf.root).toBe(path.join(folder, "lib"));
    // Device and log names are validated before any path is built.
    expect(await sf.logs("../../etc")).toEqual([]);
    expect(() => sf.readLog("../../etc", 1)).toThrow(/Invalid log name/);
    await expect(sf.removeDevice("..")).rejects.toThrow(/Invalid device/);
    await expect(sf.writeBlob("../x", Buffer.from("x"))).rejects.toThrow(/Invalid blob name/);
    const outside = path.join(folder, "outside.txt");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const writeAtomic = (sf as any).writeAtomic.bind(sf);
    await expect(writeAtomic(outside, Buffer.from("x"))).rejects.toThrow(/outside the sync folder/);
    expect(fs.existsSync(outside)).toBe(false);
    await sf.writeBlob("a".repeat(64), Buffer.from("ok"));
    expect(await sf.readBlob("a".repeat(64))).toEqual(Buffer.from("ok"));
  });

  it("stops recording changes when turned off", async () => {
    await enableSync({ folder, passphrase: "a long passphrase" });
    await disableSync();
    await createSave({ url: "https://example.org/x", title: "Not synced" });
    const db = await getDb();
    expect(await db.all(sql`SELECT * FROM sync_outbox`)).toEqual([]);
    expect(await getSetting("sync")).toBeNull();
  });

  it("leaves sync identity and key out of backups", async () => {
    await enableSync({ folder, passphrase: "a long passphrase" });
    await createSave({ url: "https://example.org/y", title: "In backup" });
    const { stream } = await createBackup();
    const chunks: Buffer[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    const tar = Buffer.concat(chunks);
    const stored = (await getSetting<{ key: string; deviceId: string }>("sync"))!;
    expect(tar.includes(stored.key)).toBe(false);
    expect(tar.includes(stored.deviceId)).toBe(false);
    expect(tar.includes("tymo_sync_saves_i")).toBe(false);
  });

  it("changes the passphrase: the folder is re-encrypted and only the new one reads it", async () => {
    await enableSync({ folder, passphrase: "first passphrase" });
    const s1 = await createSave({ url: "https://example.org/a", title: "Kept across the change" });
    await syncNow();
    await expect(
      changePassphrase({ current: "wrong one!", next: "second passphrase" }),
    ).rejects.toThrow(/isn't right/);
    await changePassphrase({ current: "first passphrase", next: "second passphrase" });
    expect((await syncStatus()).lastError).toBeNull();

    const stale = await otherComputer("first passphrase");
    expect(await stale.engine.importChanges()).toEqual({ applied: 0, pending: 0 });
    expect(await stale.db.all(sql`SELECT id FROM saves`)).toEqual([]);
    stale.close();
    const other = await otherComputer("second passphrase");
    await other.engine.importChanges();
    expect(await other.db.all(sql`SELECT id FROM saves`)).toEqual([{ id: s1.id }]);
    other.close();
  });

  it("asks for the new passphrase when another computer changed it, then rejoins", async () => {
    await enableSync({ folder, passphrase: "first passphrase" });
    // Another computer re-keys the folder.
    const salt = newSalt();
    const key = await deriveKey("changed elsewhere", salt);
    const sf = new SyncFolder(folder);
    await sf.eraseData();
    await sf.writeConfig({
      app: "tymo",
      format: 1,
      salt: salt.toString("base64"),
      check: makeCheck(key),
      createdAt: Date.now(),
    });
    await syncNow();
    expect(await syncStatus()).toMatchObject({ issue: "passphrase" });
    await expect(enableSync({ folder, passphrase: "first passphrase" })).rejects.toThrow(
      /doesn't match/,
    );
    await enableSync({ folder, passphrase: "changed elsewhere" });
    expect(await syncStatus()).toMatchObject({ issue: null, lastError: null });
  });

  it("notices when the synced library was deleted from the folder", async () => {
    await enableSync({ folder, passphrase: "first passphrase" });
    await new SyncFolder(folder).eraseAll();
    fs.mkdirSync(folder, { recursive: true });
    await syncNow();
    expect(await syncStatus()).toMatchObject({ issue: "gone" });
  });

  it("turns off in three ways, always keeping this computer's library", async () => {
    const saved = await createSave({ url: "https://example.org/k", title: "Stays here" });
    await enableSync({ folder, passphrase: "first passphrase" });
    const device = (await getSetting<{ deviceId: string }>("sync"))!.deviceId;
    await disableSync("remove");
    expect(fs.existsSync(path.join(folder, "devices", device))).toBe(false);
    expect(fs.existsSync(path.join(folder, "tymo-sync.json"))).toBe(true);

    await enableSync({ folder, passphrase: "first passphrase" });
    await disableSync("erase");
    expect(fs.existsSync(path.join(folder, "tymo-sync.json"))).toBe(false);
    expect(fs.existsSync(path.join(folder, "devices"))).toBe(false);
    const db = await getDb();
    expect(await db.all(sql`SELECT id FROM saves`)).toEqual([{ id: saved.id }]);
  });
});
