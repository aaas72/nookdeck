import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HOME } from "./config";

export const MANAGE_COOKIE_NAME = "nd_manage";
/** One-time unlock link lifetime: long enough to copy from SSH to a browser, short enough to stay tight. */
export const UNLOCK_TTL_MS = 10 * 60_000;
/** Remote manage browser session lifetime (30 days). */
export const SESSION_TTL_MS = 30 * 24 * 3600_000;
const MAX_PENDING_UNLOCKS = 20;

export interface ManageSessionRecord {
  id: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  lastSeen?: string;
  label?: string;
}

export type ManageSessionInfo = Omit<ManageSessionRecord, "tokenHash">;

export interface ManageAuthOptions {
  /** Override persistence path (tests use a temp directory, never real HOME). */
  file?: string;
  now?: () => number;
  unlockTtlMs?: number;
  sessionTtlMs?: number;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** HttpOnly, SameSite=Lax: plain HTTP on the LAN (so no Secure); mutating routes still require Host, Origin, JSON and X-Nookdeck. */
export const manageCookie = (token: string, maxAgeSec = Math.floor(SESSION_TTL_MS / 1000)) =>
  `${MANAGE_COOKIE_NAME}=${token}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}; HttpOnly; SameSite=Lax`;

export const clearManageCookie = () =>
  `${MANAGE_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;

export function manageCookieToken(header: string | null | undefined): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === MANAGE_COOKIE_NAME) return part.slice(i + 1).trim() || undefined;
  }
  return undefined;
}

function isSessionExpired(s: ManageSessionRecord, now: number): boolean {
  const end = Date.parse(s.expiresAt);
  return !Number.isFinite(end) || now > end;
}

/**
 * One-time unlock links and persistent session cookies for accessing `/manage/` from another computer (e.g. a headless Linux host).
 * Unlock tokens live in memory only and expire after 10 minutes or first use.
 * Active sessions store only SHA-256 token hashes on disk (0600) so restarts do not lock out an already-authorized browser.
 */
export class ManageAuth {
  private readonly file: string;
  private readonly nowFn: () => number;
  private readonly unlockTtlMs: number;
  private readonly sessionTtlMs: number;
  private pending = new Map<string, number>(); // tokenHash -> expiresAt (ms)
  private sessions: ManageSessionRecord[] = [];
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(opts: ManageAuthOptions = {}) {
    this.file = opts.file ?? join(HOME, "manage-sessions.json");
    this.nowFn = opts.now ?? Date.now;
    this.unlockTtlMs = opts.unlockTtlMs ?? UNLOCK_TTL_MS;
    this.sessionTtlMs = opts.sessionTtlMs ?? SESSION_TTL_MS;
  }

  private now(): number {
    return this.nowFn();
  }

  private prunePending(now = this.now()): void {
    for (const [h, exp] of this.pending) {
      if (now >= exp) this.pending.delete(h);
    }
  }

  private pruneSessions(now = this.now()): boolean {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => !isSessionExpired(s, now));
    return this.sessions.length !== before;
  }

  private persist(): Promise<void> {
    const snapshot = this.sessions.map((s) => ({ ...s }));
    const run = this.writeChain.then(async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify({ sessions: snapshot }, null, 2) + "\n", { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, this.file);
    });
    this.writeChain = run.catch(() => {});
    return run;
  }

  /** Loads persisted sessions from disk (missing/corrupt file starts empty). */
  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8"));
      const list = Array.isArray(raw?.sessions) ? raw.sessions : [];
      const now = this.now();
      this.sessions = list.filter(
        (s: any): s is ManageSessionRecord =>
          !!s &&
          typeof s.id === "string" &&
          typeof s.tokenHash === "string" &&
          typeof s.createdAt === "string" &&
          typeof s.expiresAt === "string" &&
          !isSessionExpired(s, now),
      );
    } catch {
      this.sessions = [];
    }
  }

  /** Mints a single-use unlock token (in-memory only). */
  mintUnlock(): { token: string; expiresAt: string; expiresIn: number } {
    const now = this.now();
    this.prunePending(now);
    while (this.pending.size >= MAX_PENDING_UNLOCKS) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    const token = randomBytes(32).toString("base64url");
    const exp = now + this.unlockTtlMs;
    this.pending.set(hashToken(token), exp);
    return { token, expiresAt: new Date(exp).toISOString(), expiresIn: Math.floor(this.unlockTtlMs / 1000) };
  }

  /** Consumes a one-time unlock token and creates a persistent browser session. Returns null if invalid/expired/used. */
  async redeemUnlock(token: string | null | undefined, label?: string): Promise<{ sessionToken: string; session: ManageSessionInfo; maxAgeSec: number } | null> {
    if (!token || typeof token !== "string") return null;
    const now = this.now();
    this.prunePending(now);
    const h = hashToken(token);
    let matchedKey: string | undefined;
    for (const [k, exp] of this.pending) {
      if (safeEqual(k, h) && now < exp) {
        matchedKey = k;
        break;
      }
    }
    if (!matchedKey) return null;
    this.pending.delete(matchedKey);

    this.pruneSessions(now);
    const sessionToken = randomBytes(32).toString("hex");
    const cleanLabel = typeof label === "string" && label.trim() ? label.trim().slice(0, 80) : undefined;
    const rec: ManageSessionRecord = {
      id: randomBytes(8).toString("hex"),
      tokenHash: hashToken(sessionToken),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.sessionTtlMs).toISOString(),
      lastSeen: new Date(now).toISOString(),
      ...(cleanLabel ? { label: cleanLabel } : {}),
    };
    this.sessions.push(rec);
    await this.persist();
    const { tokenHash: _, ...info } = rec;
    return { sessionToken, session: info, maxAgeSec: Math.floor(this.sessionTtlMs / 1000) };
  }

  /** Verifies a browser session cookie synchronously against the in-memory cache (zero disk I/O per request). */
  verify(sessionToken: string | null | undefined): ManageSessionInfo | undefined {
    if (!sessionToken || typeof sessionToken !== "string") return undefined;
    const now = this.now();
    const h = hashToken(sessionToken);
    for (const s of this.sessions) {
      if (safeEqual(s.tokenHash, h)) {
        if (isSessionExpired(s, now)) return undefined;
        s.lastSeen = new Date(now).toISOString();
        const { tokenHash: _, ...info } = s;
        return info;
      }
    }
    return undefined;
  }

  /** Active remote manage sessions (never includes token hashes). */
  list(): ManageSessionInfo[] {
    this.pruneSessions();
    return this.sessions.map(({ tokenHash: _, ...info }) => ({ ...info }));
  }

  /** Revokes one session (e.g. sign out from the manage browser). */
  async revokeSession(sessionToken: string | null | undefined): Promise<boolean> {
    if (!sessionToken) return false;
    const h = hashToken(sessionToken);
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => !safeEqual(s.tokenHash, h));
    if (this.sessions.length === before) return false;
    await this.persist();
    return true;
  }

  /** Revokes every active remote manage session and every pending one-time unlock link. */
  async revokeAll(): Promise<{ sessions: number; pending: number }> {
    this.prunePending();
    this.pruneSessions();
    const sessions = this.sessions.length;
    const pending = this.pending.size;
    this.sessions = [];
    this.pending.clear();
    await this.persist();
    return { sessions, pending };
  }
}
