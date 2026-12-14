import { rawFetch } from "./_fetch";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WIN } from "./_os";

process.env.NOOKDECK_HOME = mkdtempSync(join(tmpdir(), "nd-manage-auth-"));

const { ManageAuth, MANAGE_COOKIE_NAME, clearManageCookie, manageCookie, manageCookieToken } = await import("../src/manage-auth");
const { extraAllowedHosts, proxyHostAllowed, proxyOriginAllowed } = await import("../src/guard");
const { startServer } = await import("../src/server");
const { SoundLibrary } = await import("../src/sounds");

describe("ManageAuth unit", () => {
  test("mint, single-use redeem, verify, persistence across reload, and revoke", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nd-ma-unit-"));
    const file = join(dir, "manage-sessions.json");
    let now = 1_700_000_000_000;

    const auth = new ManageAuth({ file, now: () => now, unlockTtlMs: 60_000, sessionTtlMs: 3600_000 });
    await auth.load();
    expect(auth.list()).toEqual([]);

    const minted = auth.mintUnlock();
    expect(minted.token.length).toBeGreaterThanOrEqual(40);
    expect(minted.expiresIn).toBe(60);

    // Wrong token fails
    expect(await auth.redeemUnlock("wrong")).toBeNull();

    // Valid token succeeds once
    const redeemed = await auth.redeemUnlock(minted.token, "192.168.1.42");
    expect(redeemed).not.toBeNull();
    expect(redeemed!.session.label).toBe("192.168.1.42");
    expect(auth.verify(redeemed!.sessionToken)?.id).toBe(redeemed!.session.id);

    // Replay of the same one-time token fails
    expect(await auth.redeemUnlock(minted.token)).toBeNull();

    // Plaintext session token is never written to disk; file mode is 0600 on POSIX
    const disk = readFileSync(file, "utf8");
    expect(disk).not.toContain(redeemed!.sessionToken);
    expect(disk).not.toContain(minted.token);
    if (!WIN) expect(statSync(file).mode & 0o777).toBe(0o600);

    // Reloaded instance still verifies the session
    const reloaded = new ManageAuth({ file, now: () => now, unlockTtlMs: 60_000, sessionTtlMs: 3600_000 });
    await reloaded.load();
    expect(reloaded.verify(redeemed!.sessionToken)?.id).toBe(redeemed!.session.id);
    expect(reloaded.list().length).toBe(1);

    // Expired unlock token fails
    const exp = reloaded.mintUnlock();
    now += 61_000;
    expect(await reloaded.redeemUnlock(exp.token)).toBeNull();

    // Session expires after sessionTtlMs
    now += 3_600_000;
    expect(reloaded.verify(redeemed!.sessionToken)).toBeUndefined();
    expect(reloaded.list()).toEqual([]);
  });

  test("revokeSession and revokeAll clear active sessions and pending unlocks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nd-ma-rev-"));
    const auth = new ManageAuth({ file: join(dir, "manage-sessions.json") });
    await auth.load();

    const a = (await auth.redeemUnlock(auth.mintUnlock().token, "10.0.0.1"))!;
    const b = (await auth.redeemUnlock(auth.mintUnlock().token, "10.0.0.2"))!;
    const pending = auth.mintUnlock();

    expect(await auth.revokeSession(a.sessionToken)).toBe(true);
    expect(auth.verify(a.sessionToken)).toBeUndefined();
    expect(auth.verify(b.sessionToken)).toBeDefined();

    const r = await auth.revokeAll();
    expect(r).toEqual({ sessions: 1, pending: 1 });
    expect(auth.verify(b.sessionToken)).toBeUndefined();
    expect(await auth.redeemUnlock(pending.token)).toBeNull();
  });

  test("cookie helpers parse and format nd_manage", () => {
    const c = manageCookie("abc123", 3600);
    expect(c).toContain(`${MANAGE_COOKIE_NAME}=abc123`);
    expect(c).toContain("HttpOnly");
    expect(c).toContain("SameSite=Lax");
    expect(manageCookieToken(`pd_token=phone; ${MANAGE_COOKIE_NAME}=abc123; other=1`)).toBe("abc123");
    expect(manageCookieToken("pd_token=phone")).toBeUndefined();
    expect(clearManageCookie()).toContain("Max-Age=0");
  });
});

describe("remote manage unlock HTTP flow", () => {
  const hookDir = mkdtempSync(join(tmpdir(), "nd-ma-hooks-"));
  const sessionsFile = join(mkdtempSync(join(tmpdir(), "nd-ma-srv-")), "manage-sessions.json");
  let app: Awaited<ReturnType<typeof startServer>>;
  let base: string;
  let lanHost: string;
  const localJson = { "content-type": "application/json", "x-nookdeck": "1" };

  beforeAll(async () => {
    app = await startServer({
      port: 0,
      pin: "222222",
      manageSessionsFile: sessionsFile,
      extraHosts: ["deck.example.com"],
      hostName: async () => "debian-box",
      interfaces: () => ({
        eth0: [{ address: "192.168.50.10", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "192.168.50.10/24" }],
      }),
      tailnetName: async () => "debian-box.tail123.ts.net",
      deps: {
        runAction: async () => {},
        startStats: () => () => {},
        setVolume: async () => {},
        readVolume: async () => null,
        readMedia: async () => null,
        fetchArtwork: async () => undefined,
        topProcesses: async () => [],
      },
      aiSources: {
        claude: async () => ({ id: "claude", name: "claude", windows: [], updatedAt: 1 }),
        codex: async () => ({ id: "codex", name: "codex", windows: [], updatedAt: 1 }),
        antigravity: async () => ({ id: "antigravity", name: "antigravity", windows: [], updatedAt: 1 }),
        sessions: async () => [],
      },
      hookSecret: "test-secret",
      sounds: new SoundLibrary({ home: mkdtempSync(join(tmpdir(), "nd-ma-snd-")), run: async () => "estimated duration: 1.0 sec" }),
      soundSpawn: () => ({ kill: () => {}, exited: Promise.resolve() }),
      soundWhich: () => "/usr/bin/aplay",
      hookPaths: { claude: join(hookDir, "claude.json"), codex: join(hookDir, "codex.json") },
    });
    base = `http://127.0.0.1:${app.port}`;
    lanHost = `192.168.50.10:${app.port}`;
  });
  afterAll(() => app.stop());

  test("unlock link grants remote manage session, enforces Host/Origin/CSRF, and stays strictly local for admin unlock/hook routes", async () => {
    // 1. Without cookie, LAN Host is refused with the HTML forbidden page mentioning `nookdeck manage`
    const blocked = await rawFetch(`${base}/manage/`, { headers: { host: lanHost, accept: "text/html" } });
    expect(blocked.status).toBe(403);
    const blockedHtml = await blocked.text();
    expect(blockedHtml).toContain("nookdeck manage");

    // 2. Phone pairing token does NOT unlock /manage/
    const pairRes = await rawFetch(`${base}/api/pair`, { method: "POST", headers: { host: lanHost }, body: JSON.stringify({ pin: "222222", name: "iPhone" }) });
    expect(pairRes.status).toBe(200);
    const { token: phoneToken } = (await pairRes.json()) as { token: string };
    const phoneOnManage = await rawFetch(`${base}/manage/`, { headers: { host: lanHost, cookie: `pd_token=${phoneToken}` } });
    expect(phoneOnManage.status).toBe(403);

    // 3. Local CLI mints one-time unlock link
    const mintRes = await rawFetch(`${base}/api/manage/unlock`, { method: "POST", headers: localJson, body: "{}" });
    expect(mintRes.status).toBe(200);
    const minted = (await mintRes.json()) as { token: string; addresses: Array<{ url: string; host: string }> };
    expect(minted.token).toBeTruthy();
    expect(minted.addresses.some((a) => a.url === `http://${lanHost}/manage/?unlock=${minted.token}`)).toBe(true);

    // 4. HEAD does not consume the one-time token
    const headRes = await rawFetch(`${base}/manage/?unlock=${minted.token}`, { method: "HEAD", headers: { host: lanHost } });
    expect(headRes.status).toBe(403);

    // 5. Foreign Host cannot redeem the unlock token
    const foreignRedeem = await rawFetch(`${base}/manage/?unlock=${minted.token}`, { headers: { host: `evil.example:${app.port}` } });
    expect(foreignRedeem.status).toBe(403);

    // 6. Legit LAN Host redeems the one-time token -> 302 to /manage/ + Set-Cookie nd_manage
    const redeemRes = await rawFetch(`${base}/manage/?unlock=${minted.token}`, { headers: { host: lanHost }, redirect: "manual" });
    expect(redeemRes.status).toBe(302);
    expect(redeemRes.headers.get("location")).toBe("/manage/");
    expect(redeemRes.headers.get("cache-control")).toBe("no-store");
    expect(redeemRes.headers.get("referrer-policy")).toBe("no-referrer");
    const setCookie = redeemRes.headers.get("set-cookie") ?? "";
    const sessionToken = manageCookieToken(setCookie);
    expect(sessionToken).toBeTruthy();
    const cookieHeader = `${MANAGE_COOKIE_NAME}=${sessionToken}`;

    // 7. Reusing the same one-time token without the session cookie fails (403)
    const replay = await rawFetch(`${base}/manage/?unlock=${minted.token}`, { headers: { host: lanHost } });
    expect(replay.status).toBe(403);

    // 8. Re-visiting the old ?unlock= URL WITH the already-unlocked cookie redirects cleanly to /manage/
    const revisit = await rawFetch(`${base}/manage/?unlock=${minted.token}`, { headers: { host: lanHost, cookie: cookieHeader }, redirect: "manual" });
    expect(revisit.status).toBe(302);
    expect(revisit.headers.get("location")).toBe("/manage/");

    // 9. Remote manage browser can read /manage/, /api/layout, and save layout with CSRF header + matching Origin
    expect((await rawFetch(`${base}/manage/`, { headers: { host: lanHost, cookie: cookieHeader } })).status).toBe(200);
    const layoutRes = await rawFetch(`${base}/api/layout`, { headers: { host: lanHost, cookie: cookieHeader } });
    expect(layoutRes.status).toBe(200);
    const layout = await layoutRes.json();

    // Missing X-Nookdeck header is still refused (CSRF protection)
    expect((await rawFetch(`${base}/api/layout`, { method: "PUT", headers: { host: lanHost, cookie: cookieHeader, "content-type": "application/json" }, body: JSON.stringify(layout) })).status).toBe(403);
    // Cross-site Origin is still refused
    expect((await rawFetch(`${base}/api/layout`, { method: "PUT", headers: { ...localJson, host: lanHost, cookie: cookieHeader, origin: "http://evil.example" }, body: JSON.stringify(layout) })).status).toBe(403);
    // Foreign Host even with valid cookie is still refused (DNS rebinding protection)
    expect((await rawFetch(`${base}/api/layout`, { headers: { host: `evil.example:${app.port}`, cookie: cookieHeader } })).status).toBe(403);
    // Valid remote PUT succeeds (works over LAN IP and Tailscale MagicDNS)
    expect((await rawFetch(`${base}/api/layout`, { method: "PUT", headers: { ...localJson, host: lanHost, origin: `http://${lanHost}`, cookie: cookieHeader }, body: JSON.stringify(layout) })).status).toBe(200);
    expect((await rawFetch(`${base}/api/layout`, { headers: { host: `debian-box.tail123.ts.net:${app.port}`, cookie: cookieHeader } })).status).toBe(200);

    // 10. Remote manage cookie CANNOT mint new unlock links, inspect/revoke sessions, or hit local hook routes
    expect((await rawFetch(`${base}/api/manage/unlock`, { method: "POST", headers: { ...localJson, host: lanHost, cookie: cookieHeader }, body: "{}" })).status).toBe(403);
    expect((await rawFetch(`${base}/api/manage/sessions`, { headers: { host: lanHost, cookie: cookieHeader } })).status).toBe(403);
    expect((await rawFetch(`${base}/api/manage/sessions`, { method: "DELETE", headers: { ...localJson, host: lanHost, cookie: cookieHeader }, body: "{}" })).status).toBe(403);
    expect((await rawFetch(`${base}/api/hooks/permission`, { method: "POST", headers: { ...localJson, host: lanHost, cookie: cookieHeader }, body: "{}" })).status).toBe(403);

    // 11. Local status shows 1 active session, and local revoke cuts off the remote browser immediately
    const st = await (await rawFetch(`${base}/api/manage/sessions`)).json() as { count: number; sessions: any[] };
    expect(st.count).toBe(1);
    const rev = await (await rawFetch(`${base}/api/manage/sessions`, { method: "DELETE", headers: localJson, body: "{}" })).json() as { ok: boolean; sessions: number };
    expect(rev.ok).toBe(true);
    expect(rev.sessions).toBe(1);
    expect((await rawFetch(`${base}/api/layout`, { headers: { host: lanHost, cookie: cookieHeader } })).status).toBe(403);

    // 12. Logout revokes only that session and clears cookie
    const minted2 = (await (await rawFetch(`${base}/api/manage/unlock`, { method: "POST", headers: localJson, body: "{}" })).json()) as { token: string };
    const r2 = await rawFetch(`${base}/manage/?unlock=${minted2.token}`, { headers: { host: lanHost }, redirect: "manual" });
    const cookie2 = `${MANAGE_COOKIE_NAME}=${manageCookieToken(r2.headers.get("set-cookie"))}`;
    const out = await rawFetch(`${base}/api/manage/logout`, { method: "POST", headers: { ...localJson, host: lanHost, origin: `http://${lanHost}`, cookie: cookie2 }, body: "{}" });
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await rawFetch(`${base}/api/layout`, { headers: { host: lanHost, cookie: cookie2 } })).status).toBe(403);
  });

  test("NOOKDECK_HOSTS allows reverse-proxy custom domains (HTTPS / any port) on phone and unlocked manage routes", async () => {
    expect(extraAllowedHosts("https://deck.example.com:8443/path, 10.0.0.5 *.evil.com")).toEqual(["deck.example.com", "10.0.0.5"]);
    expect(proxyHostAllowed("deck.example.com", ["deck.example.com"])).toBe(true);
    expect(proxyHostAllowed("deck.example.com:8443", ["deck.example.com"])).toBe(true);
    expect(proxyHostAllowed("other.example.com", ["deck.example.com"])).toBe(false);
    expect(proxyOriginAllowed("https://deck.example.com", "deck.example.com")).toBe(true);
    expect(proxyOriginAllowed("http://evil.example", "deck.example.com")).toBe(false);

    // Phone route works over reverse-proxy Host without :port
    expect((await rawFetch(`${base}/`, { headers: { host: "deck.example.com" } })).status).toBe(200);
    expect((await rawFetch(`${base}/`, { headers: { host: "unknown.example.com" } })).status).toBe(403);

    // Unlocked remote manage works over HTTPS reverse-proxy Host + Origin, still refuses foreign Origin / missing CSRF
    const minted = (await (await rawFetch(`${base}/api/manage/unlock`, { method: "POST", headers: localJson, body: "{}" })).json()) as { token: string };
    const redeemed = await rawFetch(`${base}/manage/?unlock=${minted.token}`, { headers: { host: "deck.example.com" }, redirect: "manual" });
    expect(redeemed.status).toBe(302);
    const cookie = `${MANAGE_COOKIE_NAME}=${manageCookieToken(redeemed.headers.get("set-cookie"))}`;
    const layout = await (await rawFetch(`${base}/api/layout`, { headers: { host: "deck.example.com", cookie } })).json();
    expect((await rawFetch(`${base}/api/layout`, { method: "PUT", headers: { ...localJson, host: "deck.example.com", origin: "https://deck.example.com", cookie }, body: JSON.stringify(layout) })).status).toBe(200);
    expect((await rawFetch(`${base}/api/layout`, { method: "PUT", headers: { ...localJson, host: "deck.example.com", origin: "https://evil.example", cookie }, body: JSON.stringify(layout) })).status).toBe(403);
    expect((await rawFetch(`${base}/api/layout`, { method: "PUT", headers: { "content-type": "application/json", host: "deck.example.com", origin: "https://deck.example.com", cookie }, body: JSON.stringify(layout) })).status).toBe(403);
    await rawFetch(`${base}/api/manage/sessions`, { method: "DELETE", headers: localJson, body: "{}" });
  });
});
