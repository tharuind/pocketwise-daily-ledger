// @vitest-environment node
import { webcrypto } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createLocalJWKSet, exportJWK, SignJWT } from "jose";

import {
  CSRF_COOKIE,
  NONCE_COOKIE_PREFIX,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  type D1Database,
  type D1Statement,
  type PocketWiseAuthEnvironment,
  handleAuthChallenge,
  handleAuthCsrfChallenge,
  handleAuthLogout,
  handleAuthSession,
  handleGoogleLogin,
  hashSessionToken,
  nonceCookieName,
  upsertUserByGoogleSub,
  verifyGoogleIdToken,
} from "./pocketwise-auth";

vi.stubGlobal("crypto", webcrypto as unknown as Crypto);

const CLIENT_ID = "pocketwise-test.apps.googleusercontent.com";
const ORIGIN = "https://ledger.test";
const NOW = new Date("2026-05-04T12:00:00.000Z");

type UserRow = { id: string; google_sub: string; email: string; created_at: string; updated_at: string };
type SessionRow = { id: string; user_id: string; token_hash: string; created_at: string; expires_at: string; last_used_at: string | null };

class MemoryStatement implements D1Statement {
  private values: unknown[] = [];
  constructor(private readonly db: MemoryD1, private readonly sql: string) {}
  bind(...values: unknown[]): D1Statement { this.values = values; return this; }
  async first<T>(): Promise<T | null> { return this.db.first<T>(this.sql, this.values); }
  async run(): Promise<unknown> { return this.db.run(this.sql, this.values); }
}

class MemoryD1 implements D1Database {
  readonly users = new Map<string, UserRow>();
  readonly sessions = new Map<string, SessionRow>();
  prepare(sql: string): D1Statement { return new MemoryStatement(this, sql); }
  async batch(statements: D1Statement[]): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
  async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (sql.includes("INSERT INTO users")) {
      const [id, googleSub, email, createdAt, updatedAt] = values as [string, string, string, string, string];
      const existing = [...this.users.values()].find((user) => user.google_sub === googleSub);
      const user = existing
        ? { ...existing, email, updated_at: updatedAt }
        : { id, google_sub: googleSub, email, created_at: createdAt, updated_at: updatedAt };
      this.users.set(user.id, user);
      return { id: user.id, email: user.email } as T;
    }
    if (sql.includes("INSERT INTO sessions") && sql.includes("ON CONFLICT(id) DO NOTHING")) {
      const [id, userId, tokenHash, createdAt, expiresAt] = values as [string, string, string, string, string];
      if ([...this.sessions.values()].some((session) => session.id === id)) return null;
      this.sessions.set(tokenHash, { id, user_id: userId, token_hash: tokenHash, created_at: createdAt, expires_at: expiresAt, last_used_at: null });
      return { id } as T;
    }
    if (sql.includes("FROM sessions INNER JOIN users")) {
      const [tokenHash, expiresAfter] = values as [string, string];
      const session = this.sessions.get(tokenHash);
      if (!session || session.expires_at <= expiresAfter || session.last_used_at === null) return null;
      const user = this.users.get(session.user_id);
      return user ? { id: user.id, email: user.email } as T : null;
    }
    throw new Error(`Unexpected D1 first query: ${sql}`);
  }
  async run(sql: string, values: unknown[]): Promise<unknown> {
    if (sql.includes("INSERT INTO sessions")) {
      const [id, userId, tokenHash, createdAt, expiresAt, lastUsedAt] = values as [string, string, string, string, string, string | null];
      this.sessions.set(tokenHash, { id, user_id: userId, token_hash: tokenHash, created_at: createdAt, expires_at: expiresAt, last_used_at: lastUsedAt });
      return { success: true };
    }
    if (sql.includes("DELETE FROM sessions WHERE user_id =") && sql.includes("google-nonce:%")) {
      const [userId, expiredAt] = values as [string, string];
      for (const [tokenHash, session] of this.sessions) {
        if (session.user_id === userId && session.id.startsWith("google-nonce:") && session.expires_at <= expiredAt) this.sessions.delete(tokenHash);
      }
      return { success: true };
    }
    if (sql.includes("DELETE FROM sessions")) {
      this.sessions.delete(values[0] as string);
      return { success: true };
    }
    throw new Error(`Unexpected D1 run query: ${sql}`);
  }
}

const db = new MemoryD1();
const environment: PocketWiseAuthEnvironment = { DB: db, GOOGLE_CLIENT_ID: CLIENT_ID, APP_ORIGIN: ORIGIN };
let signingKey: CryptoKey;
let wrongSigningKey: CryptoKey;
let localJwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  signingKey = pair.privateKey;
  const publicJwk = await exportJWK(pair.publicKey);
  publicJwk["kid"] = "test-key";
  publicJwk["alg"] = "RS256";
  localJwks = createLocalJWKSet({ keys: [publicJwk] });

  const wrongPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  wrongSigningKey = wrongPair.privateKey;
});

async function signedToken(
  claims: Record<string, unknown> = {},
  options: { key?: CryptoKey; issuer?: string; audience?: string | string[]; expiresAt?: number | null; issuedAt?: number | null; sub?: string | null } = {},
): Promise<string> {
  const nowSeconds = Math.floor(NOW.getTime() / 1000);
  const payload: Record<string, unknown> = {
    email: "person@example.test",
    email_verified: true,
    nonce: "test-nonce",
    ...claims,
    iss: options.issuer ?? "https://accounts.google.com",
    aud: options.audience ?? CLIENT_ID,
    exp: options.expiresAt === null ? undefined : options.expiresAt ?? nowSeconds + 300,
    iat: options.issuedAt === null ? undefined : options.issuedAt ?? nowSeconds,
  };
  if (options.expiresAt === null) delete payload["exp"];
  if (options.issuedAt === null) delete payload["iat"];
  if (options.sub !== null) payload["sub"] = options.sub ?? "google-sub-1";
  return new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid: "test-key" }).sign(options.key ?? signingKey);
}

function cookieLineFrom(response: Response, name: string): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const cookies = headers.getSetCookie?.() ?? (headers.get("set-cookie") ?? "").split(/, (?=__Host-pw_)/);
  const value = cookies.find((entry) => entry.startsWith(`${name}=`));
  if (!value) throw new Error(`Cookie ${name} not found`);
  return value;
}

function cookieFrom(response: Response, name: string): string { return cookieLineFrom(response, name).split(";", 1)[0] ?? ""; }

function cookieHeader(...cookies: string[]): string { return cookies.join("; "); }

async function challenge() {
  const response = await handleAuthChallenge(new Request(`${ORIGIN}/api/auth/challenge`), environment, NOW);
  return { body: await response.json() as { nonce: string; csrfToken: string; challengeId: string }, response };
}

function loginRequest(credential: string, challengeId: string, nonce: string, csrfToken: string, sessionCookie?: string): Request {
  const cookies = [`${nonceCookieName(challengeId)}=${nonce}`, `${CSRF_COOKIE}=${csrfToken}`];
  if (sessionCookie) cookies.push(sessionCookie);
  return new Request(`${ORIGIN}/api/auth/google`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "x-csrf-token": csrfToken, cookie: cookieHeader(...cookies) },
    body: JSON.stringify({ credential, challengeId }),
  });
}

describe("Google ID-token verification", () => {
  it("accepts a valid token and returns only stable identity claims", async () => {
    const token = await signedToken();
    await expect(verifyGoogleIdToken(token, "test-nonce", CLIENT_ID, localJwks, NOW)).resolves.toEqual({
      sub: "google-sub-1",
      email: "person@example.test",
      tokenExpiresAt: new Date(NOW.getTime() + 300_000).toISOString(),
    });
  });

  it.each([
    ["invalid signature", async () => signedToken({}, { key: wrongSigningKey })],
    ["invalid issuer", async () => signedToken({}, { issuer: "https://attacker.test" })],
    ["invalid audience", async () => signedToken({}, { audience: "other-client.apps.googleusercontent.com" })],
    ["multiple audiences", async () => signedToken({}, { audience: [CLIENT_ID, "another-client"] })],
    ["expired token", async () => signedToken({}, { expiresAt: Math.floor(NOW.getTime() / 1000) - 1 })],
    ["missing expiry", async () => signedToken({}, { expiresAt: null })],
    ["missing issued-at", async () => signedToken({}, { issuedAt: null })],
    ["future issued-at", async () => signedToken({}, { issuedAt: Math.floor(NOW.getTime() / 1000) + 61 })],
    ["missing sub", async () => signedToken({}, { sub: null })],
    ["invalid nonce", async () => signedToken({ nonce: "other-nonce" })],
    ["unverified email", async () => signedToken({ email_verified: false })],
  ])("rejects %s", async (_name, makeToken) => {
    const token = await makeToken();
    await expect(verifyGoogleIdToken(token, "test-nonce", CLIENT_ID, localJwks, NOW)).rejects.toThrow();
  });
});

describe("PocketWise users and sessions", () => {
  it("keeps separate Google subjects separate and updates email for the same subject", async () => {
    const first = await upsertUserByGoogleSub(db, { sub: "google-sub-a", email: "old@example.test" }, NOW);
    const second = await upsertUserByGoogleSub(db, { sub: "google-sub-b", email: "old@example.test" }, NOW);
    const updated = await upsertUserByGoogleSub(db, { sub: "google-sub-a", email: "new@example.test" }, new Date(NOW.getTime() + 1000));
    expect(first.id).not.toBe(second.id);
    expect(updated.id).toBe(first.id);
    expect(updated.email).toBe("new@example.test");
    expect(db.users.size).toBe(2);
  });

  it("creates a hashed server session cookie, rotates it, validates expiry, and revokes on logout", async () => {
    db.users.clear();
    db.sessions.clear();
    const { body: firstChallenge } = await challenge();
    const token = await signedToken({ nonce: firstChallenge.nonce });
    const fixedToken = "attacker-chosen-fixed-token";
    const fixedTokenHash = await hashSessionToken(fixedToken);
    const firstLogin = await handleGoogleLogin(loginRequest(token, firstChallenge.challengeId, firstChallenge.nonce, firstChallenge.csrfToken, `${SESSION_COOKIE}=${fixedToken}`), environment, localJwks, NOW);
    expect(firstLogin.status).toBe(200);
    const firstCookie = cookieFrom(firstLogin, SESSION_COOKIE);
    const rawFirstSession = firstCookie.slice(`${SESSION_COOKIE}=`.length);
    const firstHash = await hashSessionToken(rawFirstSession);
    expect(rawFirstSession).not.toBe(fixedToken);
    expect(db.sessions.has(fixedTokenHash)).toBe(false);
    expect(db.sessions.has(rawFirstSession)).toBe(false);
    expect(db.sessions.has(firstHash)).toBe(true);
    expect(cookieLineFrom(firstLogin, SESSION_COOKIE)).toContain("Path=/; Secure; SameSite=Lax; Max-Age=604800; HttpOnly");
    expect(cookieLineFrom(firstLogin, SESSION_COOKIE)).not.toMatch(/;\s*Domain=/i);
    expect(db.sessions.get(firstHash)?.expires_at).toBe(new Date(NOW.getTime() + SESSION_TTL_SECONDS * 1000).toISOString());

    const current = await handleAuthSession(new Request(`${ORIGIN}/api/auth/session`, { headers: { cookie: firstCookie } }), environment, NOW);
    expect(await current.json()).toEqual({ authenticated: true, user: { id: expect.any(String), email: "person@example.test" } });

    const { body: secondChallenge } = await challenge();
    const rotatedToken = await signedToken({ nonce: secondChallenge.nonce });
    const secondLogin = await handleGoogleLogin(
      loginRequest(rotatedToken, secondChallenge.challengeId, secondChallenge.nonce, secondChallenge.csrfToken, firstCookie),
      environment,
      localJwks,
      new Date(NOW.getTime() + 1000),
    );
    expect(secondLogin.status).toBe(200);
    expect(db.sessions.has(firstHash)).toBe(false);
    const secondCookie = cookieFrom(secondLogin, SESSION_COOKIE);
    const secondHash = await hashSessionToken(secondCookie.slice(`${SESSION_COOKIE}=`.length));
    expect(db.sessions.has(secondHash)).toBe(true);

    const logoutChallenge = await challenge();
    const logout = await handleAuthLogout(new Request(`${ORIGIN}/api/auth/logout`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "x-csrf-token": logoutChallenge.body.csrfToken,
        cookie: cookieHeader(secondCookie, `${CSRF_COOKIE}=${logoutChallenge.body.csrfToken}`, `${nonceCookieName(logoutChallenge.body.challengeId)}=${logoutChallenge.body.nonce}`),
      },
    }), environment);
    expect(logout.status).toBe(200);
    expect(db.sessions.has(secondHash)).toBe(false);
    const revoked = await handleAuthSession(new Request(`${ORIGIN}/api/auth/session`, { headers: { cookie: secondCookie } }), environment, NOW);
    expect(await revoked.json()).toEqual({ authenticated: false });
    expect(cookieLineFrom(logout, SESSION_COOKIE)).toContain("Max-Age=0");
    expect(cookieLineFrom(logout, CSRF_COOKIE)).toContain("Max-Age=0");
    expect(cookieLineFrom(logout, nonceCookieName(logoutChallenge.body.challengeId))).toContain("Max-Age=0");
  });

  it("rejects a replayed Google ID token nonce without revoking its first session", async () => {
    db.users.clear();
    db.sessions.clear();
    const { body } = await challenge();
    const token = await signedToken({ nonce: body.nonce });
    const first = await handleGoogleLogin(loginRequest(token, body.challengeId, body.nonce, body.csrfToken), environment, localJwks, NOW);
    expect(first.status).toBe(200);
    const sessionCookie = cookieFrom(first, SESSION_COOKIE);
    const sessionHash = await hashSessionToken(sessionCookie.slice(`${SESSION_COOKIE}=`.length));

    const replay = await handleGoogleLogin(loginRequest(token, body.challengeId, body.nonce, body.csrfToken), environment, localJwks, NOW);
    expect(replay.status).toBe(401);
    expect(db.sessions.has(sessionHash)).toBe(true);
    const current = await handleAuthSession(new Request(`${ORIGIN}/api/auth/session`, { headers: { cookie: sessionCookie } }), environment, NOW);
    expect((await current.json() as { authenticated: boolean }).authenticated).toBe(true);
  });

  it("creates independent sessions for two different Google subjects", async () => {
    db.users.clear();
    db.sessions.clear();
    const firstChallenge = await challenge();
    const firstToken = await signedToken({ nonce: firstChallenge.body.nonce, email: "first@example.test" });
    const firstLogin = await handleGoogleLogin(loginRequest(firstToken, firstChallenge.body.challengeId, firstChallenge.body.nonce, firstChallenge.body.csrfToken), environment, localJwks, NOW);
    const firstCookie = cookieFrom(firstLogin, SESSION_COOKIE);

    const secondChallenge = await challenge();
    const secondToken = await signedToken({ nonce: secondChallenge.body.nonce, email: "second@example.test" }, { sub: "google-sub-second" });
    const secondLogin = await handleGoogleLogin(loginRequest(secondToken, secondChallenge.body.challengeId, secondChallenge.body.nonce, secondChallenge.body.csrfToken), environment, localJwks, NOW);
    const secondCookie = cookieFrom(secondLogin, SESSION_COOKIE);

    const firstSession = await handleAuthSession(new Request(`${ORIGIN}/api/auth/session`, { headers: { cookie: firstCookie } }), environment, NOW);
    const secondSession = await handleAuthSession(new Request(`${ORIGIN}/api/auth/session`, { headers: { cookie: secondCookie } }), environment, NOW);
    const firstUser = (await firstSession.json() as { user: { id: string; email: string } }).user;
    const secondUser = (await secondSession.json() as { user: { id: string; email: string } }).user;
    expect(firstUser.email).toBe("first@example.test");
    expect(secondUser.email).toBe("second@example.test");
    expect(firstUser.id).not.toBe(secondUser.id);
    expect(firstCookie).not.toBe(secondCookie);
  });

  it("sets secure, host-only cookie flags for OAuth challenges", async () => {
    const { body, response } = await challenge();
    const nonceCookie = cookieLineFrom(response, nonceCookieName(body.challengeId));
    expect(nonceCookie.startsWith(NONCE_COOKIE_PREFIX)).toBe(true);
    expect(nonceCookie).toContain("Path=/; Secure; SameSite=Strict; Max-Age=600; HttpOnly");
    expect(nonceCookie).not.toMatch(/;\s*Domain=/i);
    for (const name of [CSRF_COOKIE]) {
      const line = cookieLineFrom(response, name);
      expect(line).toContain("Path=/; Secure; SameSite=Strict; Max-Age=600; HttpOnly");
      expect(line).not.toMatch(/;\s*Domain=/i);
    }
  });

  it("allows HTTP only for localhost development origins", async () => {
    const localResponse = await handleAuthChallenge(new Request("http://localhost:5173/api/auth/challenge"), {
      ...environment,
      APP_ORIGIN: "http://localhost:5173",
    });
    const nonLocalHttpResponse = await handleAuthChallenge(new Request("http://127.0.0.1:5173/api/auth/challenge"), {
      ...environment,
      APP_ORIGIN: "http://127.0.0.1:5173",
    });
    expect(localResponse.status).toBe(200);
    expect(nonLocalHttpResponse.status).toBe(503);
  });

  it("reuses the CSRF cookie across tabs while keeping OAuth nonce cookies independent", async () => {
    const first = await challenge();
    const priorCookies = cookieHeader(
      `${CSRF_COOKIE}=${first.body.csrfToken}`,
      `${nonceCookieName(first.body.challengeId)}=${first.body.nonce}`,
    );
    const csrfOnly = await handleAuthCsrfChallenge(new Request(`${ORIGIN}/api/auth/csrf`, { headers: { cookie: priorCookies } }), environment);
    expect((await csrfOnly.json() as { csrfToken: string }).csrfToken).toBe(first.body.csrfToken);
    expect(cookieLineFrom(csrfOnly, CSRF_COOKIE).split(";", 1)[0]).toBe(`${CSRF_COOKIE}=${first.body.csrfToken}`);

    const secondResponse = await handleAuthChallenge(new Request(`${ORIGIN}/api/auth/challenge`, { headers: { cookie: priorCookies } }), environment, new Date(NOW.getTime() + 1000));
    const second = await secondResponse.json() as { nonce: string; csrfToken: string; challengeId: string };
    expect(second.csrfToken).toBe(first.body.csrfToken);
    expect(second.challengeId).not.toBe(first.body.challengeId);
    expect(cookieLineFrom(secondResponse, nonceCookieName(second.challengeId))).toContain(`${nonceCookieName(second.challengeId)}=${second.nonce}`);
    const cookies = (secondResponse.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    expect(cookies.some((cookie) => cookie.startsWith(`${nonceCookieName(first.body.challengeId)}=`))).toBe(false);
  });

  it("rejects a token tied to an expired login nonce even while the ID token itself is valid", async () => {
    db.users.clear();
    db.sessions.clear();
    const { body } = await challenge();
    const token = await signedToken({ nonce: body.nonce }, { expiresAt: Math.floor(NOW.getTime() / 1000) + 3600 });
    const response = await handleGoogleLogin(
      loginRequest(token, body.challengeId, body.nonce, body.csrfToken),
      environment,
      localJwks,
      new Date(NOW.getTime() + 601_000),
    );
    expect(response.status).toBe(401);
    expect(db.users.size).toBe(0);
    expect(db.sessions.size).toBe(0);
  });

  it("rejects missing or mismatched CSRF data and an untrusted Origin", async () => {
    const { body } = await challenge();
    const token = await signedToken({ nonce: body.nonce });
    const missingCsrf = await handleGoogleLogin(new Request(`${ORIGIN}/api/auth/google`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ credential: token }),
    }), environment, localJwks, NOW);
    expect(missingCsrf.status).toBe(403);

    const wrongOrigin = await handleAuthLogout(new Request(`${ORIGIN}/api/auth/logout`, {
      method: "POST",
      headers: { origin: "https://attacker.test", "x-csrf-token": body.csrfToken, cookie: `${CSRF_COOKIE}=${body.csrfToken}` },
    }), environment);
    expect(wrongOrigin.status).toBe(403);

    const mismatchedCsrf = await handleAuthLogout(new Request(`${ORIGIN}/api/auth/logout`, {
      method: "POST",
      headers: { origin: ORIGIN, "x-csrf-token": "wrong", cookie: `${CSRF_COOKIE}=${body.csrfToken}` },
    }), environment);
    expect(mismatchedCsrf.status).toBe(403);
  });

  it("rejects oversized sign-in bodies even when Content-Length is absent", async () => {
    const { body } = await challenge();
    const oversized = new Request(`${ORIGIN}/api/auth/google`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "x-csrf-token": body.csrfToken, cookie: `${CSRF_COOKIE}=${body.csrfToken}` },
      body: JSON.stringify({ credential: "x".repeat(8_000), challengeId: body.challengeId, extra: "y".repeat(8_000) }),
    });
    expect((await handleGoogleLogin(oversized, environment, localJwks, NOW)).status).toBe(413);
  });

  it("returns unauthenticated for missing and expired sessions", async () => {
    const missing = await handleAuthSession(new Request(`${ORIGIN}/api/auth/session`), environment, NOW);
    expect(await missing.json()).toEqual({ authenticated: false });
    const expiredHash = await hashSessionToken("expired-session");
    const user = await upsertUserByGoogleSub(db, { sub: "expired-user", email: "expired@example.test" }, NOW);
    db.sessions.set(expiredHash, {
      id: "expired-session-id",
      user_id: user.id,
      token_hash: expiredHash,
      created_at: NOW.toISOString(),
      expires_at: new Date(NOW.getTime() - 1000).toISOString(),
      last_used_at: NOW.toISOString(),
    });
    const expired = await handleAuthSession(new Request(`${ORIGIN}/api/auth/session`, {
      headers: { cookie: `${SESSION_COOKIE}=expired-session` },
    }), environment, NOW);
    expect(await expired.json()).toEqual({ authenticated: false });
  });
});
