/**
 * The sync folder (e.g. iCloud Drive/Tymo Sync), shared by all devices of one library:
 *
 *   tymo-sync.json                 salt + passphrase check (no secrets)
 *   devices/<device>/<seq>.tsc     each device's change log; only that device writes here
 *   blobs/<hmac>.tsb               file contents (images, PDFs, archived pages)
 *
 * Every device writes only its own files, and never rewrites one, so cloud drives never
 * see two devices edit the same file. Everything except the config is encrypted.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";

export interface FolderConfig {
  app: "tymo";
  format: 1;
  salt: string;
  check: string;
  createdAt: number;
}

const DEVICE_RE = /^[a-f0-9]{16}$/;
const LOG_RE = /^(\d{12})\.tsc$/;

export class SyncFolder {
  /** Absolute, normalized folder path; every path this class touches stays inside it. */
  readonly root: string;

  constructor(root: string) {
    const resolved = path.resolve(root);
    if (!root.trim() || resolved === path.parse(resolved).root)
      throw new Error("Invalid sync folder");
    this.root = resolved;
  }

  /**
   * Resolves a path below the sync folder and refuses anything that would land outside it
   * (".." segments, absolute segments, a separator smuggled into a name).
   */
  private inside(...segments: string[]): string {
    return this.contained(path.resolve(this.root, ...segments));
  }

  private contained(file: string): string {
    const resolved = path.resolve(file);
    if (!resolved.startsWith(this.root + path.sep)) throw new Error("Path outside the sync folder");
    return resolved;
  }

  private configPath() {
    return this.inside("tymo-sync.json");
  }

  async readConfig(): Promise<FolderConfig | null> {
    try {
      const c = JSON.parse(await fs.readFile(this.configPath(), "utf8")) as FolderConfig;
      return c?.app === "tymo" && c.format === 1 && c.salt && c.check ? c : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether the folder holds sync data without a readable config: another library whose
   * tymo-sync.json hasn't downloaded yet, or someone else's "devices"/"blobs" folders.
   * Starting a new library there would split the library or, on erase, delete those folders.
   */
  async hasStrayData(): Promise<boolean> {
    for (const name of ["devices", "blobs", ".tymo-sync.json.icloud"]) {
      try {
        await fs.lstat(this.inside(name));
        return true;
      } catch {
        /* absent */
      }
    }
    return false;
  }

  async writeConfig(config: FolderConfig) {
    await fs.mkdir(this.root, { recursive: true });
    await this.writeAtomic(this.configPath(), Buffer.from(JSON.stringify(config, null, 2)));
  }

  async devices(): Promise<string[]> {
    try {
      const names = await fs.readdir(this.inside("devices"));
      return names.filter((n) => DEVICE_RE.test(n));
    } catch {
      return [];
    }
  }

  /** Sequence numbers of a device's log files, ascending. */
  async logs(device: string): Promise<number[]> {
    if (!DEVICE_RE.test(device)) return [];
    try {
      const dir = this.inside("devices", device);
      const names = await fs.readdir(dir);
      requestDownloads(dir, names);
      return names
        .map((n) => LOG_RE.exec(n)?.[1])
        .filter((n): n is string => !!n)
        .map(Number)
        .sort((a, b) => a - b);
    } catch {
      return [];
    }
  }

  private logPath(device: string, seq: number) {
    if (!DEVICE_RE.test(device) || !Number.isSafeInteger(seq) || seq < 1)
      throw new Error("Invalid log name");
    return this.inside("devices", device, `${String(seq).padStart(12, "0")}.tsc`);
  }

  readLog(device: string, seq: number): Promise<Buffer> {
    return fs.readFile(this.logPath(device, seq));
  }

  async writeLog(device: string, seq: number, data: Buffer) {
    const file = this.logPath(device, seq);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await this.writeAtomic(file, data);
  }

  /** When a device last wrote a change (its newest log file), or null if never. */
  async lastChange(device: string): Promise<number | null> {
    const seqs = await this.logs(device);
    const last = seqs.at(-1);
    if (last === undefined) return null;
    try {
      return (await fs.stat(this.logPath(device, last))).mtimeMs;
    } catch {
      return null;
    }
  }

  /** Removes one device's change log (it left the library). */
  async removeDevice(device: string) {
    if (!DEVICE_RE.test(device)) throw new Error("Invalid device");
    await fs.rm(this.inside("devices", device), { recursive: true, force: true });
  }

  /** Removes every device's log and every file copy, keeping the folder's config. */
  async eraseData() {
    await fs.rm(this.inside("devices"), { recursive: true, force: true });
    await fs.rm(this.inside("blobs"), { recursive: true, force: true });
  }

  /** Removes the synced library from the folder. Only Tymo's own files are touched. */
  async eraseAll() {
    await this.eraseData();
    await fs.rm(this.configPath(), { force: true });
    await fs.rmdir(this.root).catch(() => {}); // only if nothing else is in it
  }

  private blobPath(name: string) {
    if (!/^[a-f0-9]{64}$/.test(name)) throw new Error("Invalid blob name");
    return this.inside("blobs", `${name}.tsb`);
  }

  async hasBlob(name: string): Promise<boolean> {
    try {
      await fs.access(this.blobPath(name));
      return true;
    } catch {
      return false;
    }
  }

  async readBlob(name: string): Promise<Buffer | null> {
    const file = this.blobPath(name);
    try {
      return await fs.readFile(file);
    } catch {
      if (process.platform === "darwin") execFile("brctl", ["download", file], () => {}); // in iCloud but not on this Mac yet
      return null;
    }
  }

  async writeBlob(name: string, data: Buffer) {
    const file = this.blobPath(name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await this.writeAtomic(file, data);
  }

  /** Write to a temporary name, then rename, so other devices never see half a file. */
  private async writeAtomic(file: string, data: Buffer) {
    const target = this.contained(file);
    const tmp = this.contained(
      path.join(
        path.dirname(target),
        `.${path.basename(target)}.${randomBytes(4).toString("hex")}.tmp`,
      ),
    );
    await fs.writeFile(tmp, data, { mode: 0o600 });
    await fs.rename(tmp, target);
  }
}

/**
 * Older macOS versions show iCloud files that aren't on this Mac yet as ".<name>.icloud"
 * placeholders; ask iCloud to fetch them so they appear under their real name.
 */
function requestDownloads(dir: string, names: string[]) {
  if (process.platform !== "darwin") return;
  for (const n of names) {
    const m = /^\.(\d{12}\.tsc)\.icloud$/.exec(n);
    if (m) execFile("brctl", ["download", path.join(dir, m[1]!)], () => {});
  }
}
