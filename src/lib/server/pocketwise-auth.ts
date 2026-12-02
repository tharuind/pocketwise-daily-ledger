import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export const SESSION_COOKIE = "__Host-pw_session";
export const CSRF_COOKIE = "__Host-pw_csrf";
export const NONCE_COOKIE_PREFIX = "__Host-pw_nonce_";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const CHALLENGE_TTL_SECONDS = 10 * 60;
const PASSWORD_ITERATIONS = 600_000;
const PASSWORD_MIN_LENGTH = 12;
const EMAIL_AUTH_BODY_LIMIT = 8_000;
const EMAIL_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const EMAIL_LOGIN_MAX_ATTEMPTS = 8;
const EMAIL_REGISTER_WINDOW_MS = 60 * 60 * 1000;
const EMAIL_REGISTER_MAX_ATTEMPTS = 10;
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const GOOGLE_JWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = unknown>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface D1Database {
  prepare(query: string): D1Statement;
  batch(statements: D1Statement[]): Promise<unknown[]>;
}

export interface PocketWiseAuthEnvironment {
  DB: D1Database;
  GOOGLE_CLIENT_ID?: string;
  APP_ORIGIN?: string;
  PW_PASSWORD_PEPPER?: string;
}

export interface VerifiedGoogleIdentity {
  sub: string;
  email: string;
}

interface VerifiedGoogleIdToken extends VerifiedGoogleIdentity {
  tokenExpiresAt: string;
}

export interface SessionUser {
  id: string;
  email: string;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomToken(): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function hashSessionToken(token: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return encodeBase64Url(new Uint8Array(hash));
}

export function cookieValue(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const item of header.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0) continue;
    if (item.slice(0, separator).trim() === name) return item.slice(separator + 1).trim();
  }
  return undefined;
}

export function nonceCookieName(challengeId: string): string {
  return `${NONCE_COOKIE_PREFIX}${challengeId}`;
}

function csrfTokenForRequest(request: Request): string {
  const existing = cookieValue(request, CSRF_COOKIE);
  return existing && /^[A-Za-z0-9_-]{43}$/.test(existing) ? existing : randomToken();
}

function nonceIsFresh(nonce: string, now: Date): boolean {
  // Google signs the nonce into the ID token, so its embedded issue time cannot
  // be changed while replaying that token.
  const [issuedAtText, randomPart, ...extra] = nonce.split(".");
  if (!issuedAtText || !randomPart || extra.length > 0 || !/^[0-9a-z]+$/.test(issuedAtText) || !/^[A-Za-z0-9_-]{43}$/.test(randomPart)) return false;
  const issuedAt = Number.parseInt(issuedAtText, 36);
  const nowSeconds = Math.floor(now.getTime() / 1000);
  return Number.isSafeInteger(issuedAt) && issuedAt <= nowSeconds + 60 && nowSeconds - issuedAt <= CHALLENGE_TTL_SECONDS;
}

function clearNonceCookies(request: Request): string[] {
  const header = request.headers.get("cookie");
  if (!header) return [];
  return header.split(";").flatMap((item) => {
    const separator = item.indexOf("=");
    if (separator < 0) return [];
    const name = item.slice(0, separator).trim();
    const challengeId = name.startsWith(NONCE_COOKIE_PREFIX) ? name.slice(NONCE_COOKIE_PREFIX.length) : "";
    return /^[A-Za-z0-9_-]{43}$/.test(challengeId) ? [clearCookie(name, true)] : [];
  });
}

async function readLimitedBody(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function cookie(name: string, value: string, maxAge: number, httpOnly: boolean): string {
  return `${name}=${value}; Path=/; Secure; SameSite=${name === SESSION_COOKIE ? "Lax" : "Strict"}; Max-Age=${maxAge}${httpOnly ? "; HttpOnly" : ""}`;
}

function clearCookie(name: string, httpOnly: boolean): string {
  return `${name}=; Path=/; Secure; SameSite=${name === SESSION_COOKIE ? "Lax" : "Strict"}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${httpOnly ? "; HttpOnly" : ""}`;
}

function json(data: unknown, status = 200, cookies: string[] = []): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(JSON.stringify(data), { status, headers });
}

function configuredOrigin(environment: PocketWiseAuthEnvironment): string | undefined {
  if (!environment.APP_ORIGIN) return undefined;
  try {
    const url = new URL(environment.APP_ORIGIN);
    if (url.origin !== environment.APP_ORIGIN) return undefined;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost")) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function validMutationOrigin(request: Request, environment: PocketWiseAuthEnvironment): boolean {
  const origin = configuredOrigin(environment);
  if (!origin || request.headers.get("origin") !== origin) return false;
  try {
    return new URL(request.url).origin === origin;
  } catch {
    return false;
  }
}

function csrfMatches(request: Request, csrfToken: string | undefined): boolean {
  const csrfCookie = cookieValue(request, CSRF_COOKIE);
  const headerToken = request.headers.get("x-csrf-token") ?? undefined;
  if (!csrfCookie || !headerToken || !csrfToken) return false;
  if (csrfCookie.length !== headerToken.length || csrfCookie.length !== csrfToken.length) return false;
  let difference = 0;
  for (let index = 0; index < csrfCookie.length; index += 1) {
    difference |= csrfCookie.charCodeAt(index) ^ headerToken.charCodeAt(index);
    difference |= csrfCookie.charCodeAt(index) ^ csrfToken.charCodeAt(index);
  }
  return difference === 0;
}

function validRuntimeConfig(environment: PocketWiseAuthEnvironment): boolean {
  return Boolean(environment.DB && environment.GOOGLE_CLIENT_ID?.trim() && configuredOrigin(environment));
}

function validEmailAuthConfig(environment: PocketWiseAuthEnvironment): boolean {
  return Boolean(environment.DB && configuredOrigin(environment) && environment.PW_PASSWORD_PEPPER?.trim() && environment.PW_PASSWORD_PEPPER.trim().length >= 32);
}

function validSessionConfig(environment: PocketWiseAuthEnvironment): boolean {
  return Boolean(environment.DB && configuredOrigin(environment));
}

export function validateAuthenticatedMutation(
  request: Request,
  environment: PocketWiseAuthEnvironment,
): boolean {
  const headerToken = request.headers.get("x-csrf-token") ?? undefined;
  return validMutationOrigin(request, environment) && csrfMatches(request, headerToken);
}

export async function getAuthenticatedUser(
  request: Request,
  environment: PocketWiseAuthEnvironment,
  now = new Date(),
): Promise<SessionUser | null> {
  if (!environment.DB) return null;
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token || token.length > 256) return null;
  const tokenHash = await hashSessionToken(token);
  return environment.DB.prepare(
    `SELECT users.id AS id, users.email AS email
     FROM sessions INNER JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND sessions.last_used_at IS NOT NULL
     LIMIT 1`,
  ).bind(tokenHash, now.toISOString()).first<SessionUser>();
}

export async function verifyGoogleIdToken(
  idToken: string,
  expectedNonce: string,
  clientId: string,
  jwks: JWTVerifyGetKey = GOOGLE_JWKS,
  now = new Date(),
): Promise<VerifiedGoogleIdToken> {
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: GOOGLE_ISSUERS,
    audience: clientId,
    algorithms: ["RS256"],
    currentDate: now,
  });

  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
    throw new Error("Google ID token is missing expiry claims");
  }
  if (payload.iat > Math.floor(now.getTime() / 1000) + 60 || payload.exp <= payload.iat) {
    throw new Error("Google ID token timestamps are invalid");
  }

  // Google normally returns a single audience. Requiring exact equality prevents
  // accepting a token minted for multiple audiences where this app is only one.
  if (payload.aud !== clientId) throw new Error("Google ID token audience mismatch");
  if (typeof payload.sub !== "string" || payload.sub.length === 0) throw new Error("Google ID token has no subject");
  if (typeof payload["email"] !== "string" || payload["email"].length === 0) throw new Error("Google ID token has no email");
  if (payload["email_verified"] !== true) throw new Error("Google email is not verified");
  if (typeof payload["nonce"] !== "string" || payload["nonce"] !== expectedNonce) throw new Error("Google ID token nonce mismatch");

  return { sub: payload.sub, email: payload["email"], tokenExpiresAt: new Date(payload.exp * 1000).toISOString() };
}

async function consumeGoogleNonce(
  db: D1Database,
  userId: string,
  nonce: string,
  tokenExpiresAt: string,
  now: Date,
): Promise<boolean> {
  // The marker uses the existing sessions table: its nonce-derived primary key
  // enforces one use, while a random token hash and NULL last_used_at keep it
  // from acting as a browser session. Expiration follows the verified ID token.
  const nonceHash = await hashSessionToken(`google-nonce:${nonce}`);
  const unusedRandomHash = await hashSessionToken(randomToken());
  await db.prepare("DELETE FROM sessions WHERE user_id = ? AND id LIKE 'google-nonce:%' AND expires_at <= ?")
    .bind(userId, now.toISOString()).run();
  const consumed = await db.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, NULL)
     ON CONFLICT(id) DO NOTHING
     RETURNING id`,
  ).bind(`google-nonce:${nonceHash}`, userId, unusedRandomHash, now.toISOString(), tokenExpiresAt)
    .first<{ id: string }>();
  return Boolean(consumed?.id);
}

export async function upsertUserByGoogleSub(
  db: D1Database,
  identity: VerifiedGoogleIdentity,
  now = new Date(),
): Promise<SessionUser> {
  const timestamp = now.toISOString();
  const userId = crypto.randomUUID();
  const user = await db.prepare(
    `INSERT INTO users (id, google_sub, email, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(google_sub) DO UPDATE SET email = excluded.email, updated_at = excluded.updated_at
     RETURNING id, email`,
  ).bind(userId, identity.sub, identity.email, timestamp, timestamp).first<SessionUser>();
  if (!user?.id || !user.email) throw new Error("User upsert did not return a user");
  return user;
}

async function createSession(
  db: D1Database,
  userId: string,
  request: Request,
  now = new Date(),
): Promise<{ token: string; cookie: string }> {
  const token = randomToken();
  const tokenHash = await hashSessionToken(token);
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();
  const id = crypto.randomUUID();
  const previousToken = cookieValue(request, SESSION_COOKIE);

  if (previousToken) {
    const previousHash = await hashSessionToken(previousToken);
    await db.batch([
      db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(previousHash),
      db.prepare("INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, userId, tokenHash, createdAt, expiresAt, createdAt),
    ]);
  } else {
    await db.prepare("INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, userId, tokenHash, createdAt, expiresAt, createdAt).run();
  }

  return { token, cookie: cookie(SESSION_COOKIE, token, SESSION_TTL_SECONDS, true) };
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function constantTimeBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index]! ^ right[index]!;
  return difference === 0;
}

async function protectPasswordVerifier(verifier: Uint8Array, environment: PocketWiseAuthEnvironment): Promise<Uint8Array> {
  const pepper = environment.PW_PASSWORD_PEPPER;
  if (!pepper) throw new Error("Email sign-in is not configured.");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const verifierBytes = new Uint8Array(verifier.length);
  verifierBytes.set(verifier);
  const signature = await crypto.subtle.sign("HMAC", key, verifierBytes);
  return new Uint8Array(signature);
}

function normalizedEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

async function parseJsonRequest(request: Request, maxBytes: number): Promise<{ body: unknown } | { error: Response }> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return { error: json({ error: "Expected a JSON request." }, 415) };
  }
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { error: json({ error: "Request is too large." }, 413) };
  }
  try {
    const text = await readLimitedBody(request, maxBytes);
    if (text === null) return { error: json({ error: "Request is too large." }, 413) };
    return { body: JSON.parse(text) as unknown };
  } catch {
    return { error: json({ error: "Invalid request body." }, 400) };
  }
}

async function takeEmailAuthAttempt(
  db: D1Database,
  key: string,
  maxAttempts: number,
  windowMs: number,
  now: Date,
): Promise<boolean> {
  const keyHash = await hashSessionToken(`email-auth:${key}`);
  const nowMs = now.getTime();
  const result = await db.prepare(
    `INSERT INTO email_auth_attempts (key_hash, attempts, window_started_at)
     VALUES (?, 1, ?)
     ON CONFLICT(key_hash) DO UPDATE SET
       attempts = CASE WHEN email_auth_attempts.window_started_at + ? <= ? THEN 1 ELSE email_auth_attempts.attempts + 1 END,
       window_started_at = CASE WHEN email_auth_attempts.window_started_at + ? <= ? THEN excluded.window_started_at ELSE email_auth_attempts.window_started_at END
     RETURNING attempts`,
  ).bind(keyHash, nowMs, windowMs, nowMs, windowMs, nowMs).first<{ attempts: number }>();
  await db.prepare("DELETE FROM email_auth_attempts WHERE window_started_at + ? <= ?")
    .bind(EMAIL_REGISTER_WINDOW_MS, nowMs).run().catch(() => undefined);
  return (result?.attempts ?? maxAttempts + 1) <= maxAttempts;
}

async function clearEmailAuthAttempts(db: D1Database, key: string): Promise<void> {
  const keyHash = await hashSessionToken(`email-auth:${key}`);
  await db.prepare("DELETE FROM email_auth_attempts WHERE key_hash = ?").bind(keyHash).run();
}

function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip")?.slice(0, 64) || "unknown";
}

export async function handleEmailRegister(
  request: Request,
  environment: PocketWiseAuthEnvironment,
  now = new Date(),
): Promise<Response> {
  if (!validEmailAuthConfig(environment) || !environment.DB) return json({ error: "Email sign-in is not configured." }, 503);
  if (!validMutationOrigin(request, environment)) return json({ error: "Request origin is not allowed." }, 403);
  const csrfToken = request.headers.get("x-csrf-token") ?? undefined;
  if (!csrfMatches(request, csrfToken)) return json({ error: "CSRF validation failed." }, 403);

  const parsed = await parseJsonRequest(request, EMAIL_AUTH_BODY_LIMIT);
  if ("error" in parsed) return parsed.error;
  if (!parsed.body || typeof parsed.body !== "object") return json({ error: "Enter a valid email and password." }, 400);
  const body = parsed.body as { email?: unknown; salt?: unknown; verifier?: unknown };
  const email = normalizedEmail(body.email);
  const salt = typeof body.salt === "string" ? decodeBase64Url(body.salt) : null;
  const verifier = typeof body.verifier === "string" ? decodeBase64Url(body.verifier) : null;
  if (!email || !salt || salt.length !== 16 || !verifier || verifier.length !== 32) {
    return json({ error: "Enter a valid email and password. Passwords must be at least 12 characters." }, 400);
  }

  const registerKey = `register:${clientIp(request)}`;
  try {
    if (!await takeEmailAuthAttempt(environment.DB, registerKey, EMAIL_REGISTER_MAX_ATTEMPTS, EMAIL_REGISTER_WINDOW_MS, now)) {
      return json({ error: "Too many account attempts. Please wait and try again." }, 429);
    }

    const existingEmailAuth = await environment.DB.prepare(
      "SELECT user_id FROM email_password_accounts WHERE email = ? LIMIT 1",
    ).bind(email).first<{ user_id: string }>();
    const existingUser = await environment.DB.prepare(
      "SELECT id FROM users WHERE lower(email) = ? LIMIT 1",
    ).bind(email).first<{ id: string }>();
    if (existingEmailAuth || existingUser) {
      return json({ error: "A PocketWise account already uses this email. Sign in with its original method." }, 409);
    }

    const passwordHash = await protectPasswordVerifier(verifier, environment);
    const userId = crypto.randomUUID();
    const timestamp = now.toISOString();
    await environment.DB.batch([
      environment.DB.prepare(
        "INSERT INTO users (id, google_sub, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(userId, `email:${crypto.randomUUID()}`, email, timestamp, timestamp),
      environment.DB.prepare(
        `INSERT INTO email_password_accounts (email, user_id, password_salt, password_hash, password_iterations, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(email, userId, encodeBase64Url(salt), encodeBase64Url(passwordHash), PASSWORD_ITERATIONS, timestamp),
    ]);
    const session = await createSession(environment.DB, userId, request, now);
    await clearEmailAuthAttempts(environment.DB, registerKey);
    return json({ authenticated: true }, 201, [session.cookie]);
  } catch {
    return json({ error: "Could not create the PocketWise account." }, 500);
  }
}

export async function handleEmailChallenge(
  request: Request,
  environment: PocketWiseAuthEnvironment,
  now = new Date(),
): Promise<Response> {
  if (!validEmailAuthConfig(environment) || !environment.DB) return json({ error: "Email sign-in is not configured." }, 503);
  if (!validMutationOrigin(request, environment)) return json({ error: "Request origin is not allowed." }, 403);
  const csrfToken = request.headers.get("x-csrf-token") ?? undefined;
  if (!csrfMatches(request, csrfToken)) return json({ error: "CSRF validation failed." }, 403);

  const parsed = await parseJsonRequest(request, 1_000);
  if ("error" in parsed) return parsed.error;
  if (!parsed.body || typeof parsed.body !== "object") return json({ error: "Enter a valid email." }, 400);
  const email = normalizedEmail((parsed.body as { email?: unknown }).email);
  if (!email) return json({ error: "Enter a valid email." }, 400);

  const challengeKey = `challenge:${clientIp(request)}:${email}`;
  try {
    if (!await takeEmailAuthAttempt(environment.DB, challengeKey, EMAIL_LOGIN_MAX_ATTEMPTS, EMAIL_LOGIN_WINDOW_MS, now)) {
      return json({ error: "Too many sign-in attempts. Please wait and try again." }, 429);
    }
    const account = await environment.DB.prepare(
      "SELECT password_salt, password_iterations FROM email_password_accounts WHERE email = ? LIMIT 1",
    ).bind(email).first<{ password_salt: string; password_iterations: number }>();
    const storedSalt = account ? decodeBase64Url(account.password_salt) : null;
    const iterations = account?.password_iterations ?? 0;
    const validIterations = Number.isInteger(iterations) && iterations >= PASSWORD_ITERATIONS && iterations <= 1_000_000;
    if (!storedSalt || storedSalt.length !== 16 || !validIterations) {
      return json({ salt: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))), iterations: PASSWORD_ITERATIONS });
    }
    return json({ salt: encodeBase64Url(storedSalt), iterations });
  } catch {
    return json({ error: "Could not prepare email sign-in." }, 500);
  }
}

export async function handleEmailLogin(
  request: Request,
  environment: PocketWiseAuthEnvironment,
  now = new Date(),
): Promise<Response> {
  if (!validEmailAuthConfig(environment) || !environment.DB) return json({ error: "Email sign-in is not configured." }, 503);
  if (!validMutationOrigin(request, environment)) return json({ error: "Request origin is not allowed." }, 403);
  const csrfToken = request.headers.get("x-csrf-token") ?? undefined;
  if (!csrfMatches(request, csrfToken)) return json({ error: "CSRF validation failed." }, 403);

  const parsed = await parseJsonRequest(request, EMAIL_AUTH_BODY_LIMIT);
  if ("error" in parsed) return parsed.error;
  if (!parsed.body || typeof parsed.body !== "object") return json({ error: "Enter a valid email and password." }, 400);
  const body = parsed.body as { email?: unknown; verifier?: unknown };
  const email = normalizedEmail(body.email);
  const verifier = typeof body.verifier === "string" ? decodeBase64Url(body.verifier) : null;
  if (!email || !verifier || verifier.length !== 32) return json({ error: "Enter a valid email and password." }, 400);

  const loginKey = `login:${clientIp(request)}:${email}`;
  try {
    if (!await takeEmailAuthAttempt(environment.DB, loginKey, EMAIL_LOGIN_MAX_ATTEMPTS, EMAIL_LOGIN_WINDOW_MS, now)) {
      return json({ error: "Too many sign-in attempts. Please wait and try again." }, 429);
    }
    const account = await environment.DB.prepare(
      `SELECT users.id AS id, users.email AS email, email_password_accounts.password_salt AS password_salt,
              email_password_accounts.password_hash AS password_hash, email_password_accounts.password_iterations AS password_iterations
       FROM email_password_accounts INNER JOIN users ON users.id = email_password_accounts.user_id
       WHERE email_password_accounts.email = ? LIMIT 1`,
    ).bind(email).first<{ id: string; email: string; password_salt: string; password_hash: string; password_iterations: number }>();
    const accountHash = account ? decodeBase64Url(account.password_hash) : null;
    const iterationsValue = account?.password_iterations ?? 0;
    const validIterations = Number.isInteger(iterationsValue) && iterationsValue >= PASSWORD_ITERATIONS && iterationsValue <= 1_000_000;
    const storedHash = accountHash?.length === 32 ? accountHash : new Uint8Array(32);
    const candidate = await protectPasswordVerifier(verifier, environment);
    if (!account || !accountHash || accountHash.length !== 32 || !validIterations || !constantTimeBytesEqual(candidate, storedHash)) {
      return json({ error: "Email or password is incorrect." }, 401);
    }

    const session = await createSession(environment.DB, account.id, request, now);
    await clearEmailAuthAttempts(environment.DB, loginKey);
    return json({ authenticated: true }, 200, [session.cookie]);
  } catch {
    return json({ error: "Could not sign in to PocketWise." }, 500);
  }
}

export async function handleAuthChallenge(
  request: Request,
  environment: PocketWiseAuthEnvironment,
  now = new Date(),
): Promise<Response> {
  if (!validRuntimeConfig(environment)) return json({ error: "Authentication is not configured." }, 503);
  const challengeId = randomToken();
  const nonce = `${Math.floor(now.getTime() / 1000).toString(36)}.${randomToken()}`;
  const csrfToken = csrfTokenForRequest(request);
  return json({ nonce, csrfToken, challengeId }, 200, [
    cookie(nonceCookieName(challengeId), nonce, CHALLENGE_TTL_SECONDS, true),
    cookie(CSRF_COOKIE, csrfToken, CHALLENGE_TTL_SECONDS, true),
  ]);
}

export async function handleAuthCsrfChallenge(
  request: Request,
  environment: PocketWiseAuthEnvironment,
): Promise<Response> {
  if (!validSessionConfig(environment)) return json({ error: "Authentication is not configured." }, 503);
  const csrfToken = csrfTokenForRequest(request);
  return json({ csrfToken }, 200, [cookie(CSRF_COOKIE, csrfToken, CHALLENGE_TTL_SECONDS, true)]);
}

export async function handleGoogleLogin(
  request: Request,
  environment: PocketWiseAuthEnvironment,
  jwks: JWTVerifyGetKey = GOOGLE_JWKS,
  now = new Date(),
): Promise<Response> {
  if (!validRuntimeConfig(environment)) return json({ error: "Authentication is not configured." }, 503);
  if (!validMutationOrigin(request, environment)) return json({ error: "Request origin is not allowed." }, 403);

  const csrfToken = request.headers.get("x-csrf-token") ?? undefined;
  if (!csrfMatches(request, csrfToken)) return json({ error: "CSRF validation failed." }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ error: "Expected a JSON request." }, 415);
  }
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > 12_000) return json({ error: "Request is too large." }, 413);

  let body: unknown;
  try {
    const text = await readLimitedBody(request, 12_000);
    if (text === null) return json({ error: "Request is too large." }, 413);
    body = JSON.parse(text) as unknown;
  } catch {
    return json({ error: "Invalid request body." }, 400);
  }
  const idToken = body && typeof body === "object" && "credential" in body
    ? (body as { credential?: unknown }).credential
    : undefined;
  const challengeId = body && typeof body === "object" && "challengeId" in body
    ? (body as { challengeId?: unknown }).challengeId
    : undefined;
  if (typeof idToken !== "string" || idToken.length === 0 || idToken.length > 8_000 || typeof challengeId !== "string") {
    return json({ error: "Google sign-in could not be verified." }, 401);
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(challengeId)) {
    return json({ error: "Google sign-in could not be verified." }, 401);
  }
  const nonceCookie = nonceCookieName(challengeId);
  const nonce = cookieValue(request, nonceCookie);
  if (!nonce || !nonceIsFresh(nonce, now)) return json({ error: "Google sign-in could not be verified." }, 401, [clearCookie(nonceCookie, true)]);

  let identity: VerifiedGoogleIdToken;
  try {
    identity = await verifyGoogleIdToken(idToken, nonce, environment.GOOGLE_CLIENT_ID ?? "", jwks, now);
  } catch {
    return json({ error: "Google sign-in could not be verified." }, 401);
  }

  try {
    const user = await upsertUserByGoogleSub(environment.DB, identity, now);
    const nonceConsumed = await consumeGoogleNonce(environment.DB, user.id, nonce, identity.tokenExpiresAt, now);
    if (!nonceConsumed) {
      return json({ error: "Google sign-in could not be verified." }, 401, [clearCookie(nonceCookie, true)]);
    }
    const session = await createSession(environment.DB, user.id, request, now);
    return json({ authenticated: true, user: { email: user.email } }, 200, [
      session.cookie,
      clearCookie(nonceCookie, true),
    ]);
  } catch {
    return json({ error: "Could not create the PocketWise session." }, 500);
  }
}

export async function handleAuthSession(
  request: Request,
  environment: PocketWiseAuthEnvironment,
  now = new Date(),
): Promise<Response> {
  if (!environment.DB) return json({ error: "Authentication is not configured." }, 503);
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token || token.length > 256) return json({ authenticated: false });

  try {
    const user = await getAuthenticatedUser(request, environment, now);
    if (!user?.email) return json({ authenticated: false }, 200, [clearCookie(SESSION_COOKIE, true)]);
    return json({ authenticated: true, user: { id: user.id, email: user.email } });
  } catch {
    return json({ error: "Could not check the PocketWise session." }, 500);
  }
}

export async function handleAuthLogout(
  request: Request,
  environment: PocketWiseAuthEnvironment,
): Promise<Response> {
  if (!validSessionConfig(environment)) return json({ error: "Authentication is not configured." }, 503);
  if (!validMutationOrigin(request, environment)) return json({ error: "Request origin is not allowed." }, 403);

  const csrfToken = request.headers.get("x-csrf-token") ?? undefined;
  if (!csrfMatches(request, csrfToken)) return json({ error: "CSRF validation failed." }, 403);
  const token = cookieValue(request, SESSION_COOKIE);
  try {
    if (token && token.length <= 256) {
      await environment.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await hashSessionToken(token)).run();
    }
    return json({ authenticated: false }, 200, [
      clearCookie(SESSION_COOKIE, true),
      clearCookie(CSRF_COOKIE, true),
      ...clearNonceCookies(request),
    ]);
  } catch {
    return json({ error: "Could not sign out of PocketWise." }, 500);
  }
}
