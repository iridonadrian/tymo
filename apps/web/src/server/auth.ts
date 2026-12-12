/**
 * Optional password gate for self-hosted deployments (TYMO_PASSWORD).
 * The password itself is never stored by Tymo (it comes from the environment); it is only
 * ever run through scrypt, salted with a random per-install secret (DATA_DIR/session.key,
 * never in backups). That scrypt verifier is what login attempts are compared against and
 * what the session key is derived from.
 * Cookie = "<expiryMs>.<hmac>", keyed by HMAC(session.key, verifier), so:
 *  - a stolen cookie can't be used to guess the password offline,
 *  - each password guess costs an scrypt computation, and
 *  - changing the password (or deleting session.key) still signs everyone out.
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config";

export const SESSION_COOKIE = "tymo_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function authEnabled() {
  return !!process.env.TYMO_PASSWORD;
}

let secret: Buffer | null = null;

/** Loads DATA_DIR/session.key, creating it on first use. */
function sessionSecret(): Buffer {
  if (secret) return secret;
  const file = path.join(config.dataDir, "session.key");
  try {
    const existing = fs.readFileSync(file);
    if (existing.length >= 32) return (secret = existing);
  } catch {
    /* not created yet */
  }
  const fresh = randomBytes(32);
  try {
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    // "wx": if another process created it first, use theirs.
    fs.writeFileSync(file, fresh, { mode: 0o600, flag: "wx" });
    secret = fresh;
  } catch {
    try {
      const existing = fs.readFileSync(file);
      secret = existing.length >= 32 ? existing : fresh;
    } catch {
      // Read-only data folder: sessions last until the server restarts.
      secret = fresh;
    }
  }
  return secret;
}

/** scrypt cost: N=2^15, r=8 (~32 MB, tens of ms). Login is also rate-limited per IP. */
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;

function passwordHash(password: string): Buffer {
  const salt = createHmac("sha256", sessionSecret()).update("tymo-password-salt").digest();
  return scryptSync(password.normalize("NFC"), salt, 32, SCRYPT);
}

let verifierCache: { password: string; secret: Buffer; verifier: Buffer } | null = null;

/** scrypt(TYMO_PASSWORD), computed once per password (and per session.key). */
function verifier(): Buffer {
  const password = process.env.TYMO_PASSWORD ?? "";
  const s = sessionSecret();
  if (verifierCache?.password !== password || verifierCache.secret !== s)
    verifierCache = { password, secret: s, verifier: passwordHash(password) };
  return verifierCache.verifier;
}

function key() {
  return createHmac("sha256", sessionSecret())
    .update("tymo-session-v2\0")
    .update(verifier())
    .digest();
}

function sign(payload: string) {
  return createHmac("sha256", key()).update(payload).digest("base64url");
}

export function issueSessionCookie(now = Date.now()) {
  const exp = String(now + SESSION_TTL_MS);
  return `${exp}.${sign(exp)}`;
}

export function verifySessionCookie(value: string | undefined, now = Date.now()): boolean {
  if (!value || !authEnabled()) return false;
  const [exp, mac] = value.split(".");
  if (!exp || !mac || !/^\d+$/.test(exp) || Number(exp) < now) return false;
  const expected = Buffer.from(sign(exp));
  const given = Buffer.from(mac);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function checkPassword(input: string): boolean {
  if (!authEnabled()) return false;
  // Bound the work an attacker can ask for; real passphrases are far shorter.
  if (input.length > 1024) return false;
  return timingSafeEqual(verifier(), passwordHash(input));
}
