// @vitest-environment node
import { webcrypto } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { defaultState, type State } from "../monefy-store";
import { CSRF_COOKIE, SESSION_COOKIE, hashSessionToken, type D1Database, type D1Statement, type PocketWiseAuthEnvironment } from "./pocketwise-auth";
import { handleLedgerGet, handleLedgerPut } from "./ledger-api";

vi.stubGlobal("crypto", webcrypto as unknown as Crypto);

const ORIGIN = "https://ledger.test";
const NOW = new Date("2026-05-04T12:00:00.000Z");
const TOKEN = "session-for-user-a";
const TOKEN_B = "session-for-user-b";
const CSRF = "csrf-token-for-tests";
const SESSION_HASH = await hashSessionToken(TOKEN);
const SESSION_HASH_B = await hashSessionToken(TOKEN_B);

type User = { id: string; email: string };
type Session = { user_id: string; expires_at: string };
type Ledger = { state_json: string; updated_at: string };

class Statement implements D1Statement {
  private values: unknown[] = [];
  constructor(private readonly db: MemoryD1, private readonly sql: string) {}
  bind(...values: unknown[]): D1Statement { this.values = values; return this; }
  first<T>(): Promise<T | null> { return this.db.first<T>(this.sql, this.values); }
  run(): Promise<unknown> { return this.db.run(this.sql, this.values); }
}

class MemoryD1 implements D1Database {
  users = new Map<string, User>();
  sessions = new Map<string, Session>();
  ledgers = new Map<string, Ledger>();

  prepare(sql: string): D1Statement { return new Statement(this, sql); }
  async batch(statements: D1Statement[]): Promise<unknown[]> { return Promise.all(statements.map((statement) => statement.run())); }

  async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (sql.includes("FROM sessions INNER JOIN users")) {
      const [tokenHash, expiresAfter] = values as [string, string];
      const session = this.sessions.get(tokenHash);
      const user = session && this.users.get(session.user_id);
      return session && session.expires_at > expiresAfter && user ? user as T : null;
    }
    if (sql.includes("SELECT state_json, updated_at FROM ledger_data")) {
      return (this.ledgers.get(values[0] as string) ?? null) as T | null;
    }
    if (sql.includes("INSERT INTO ledger_data")) {
      const [userId, stateJson, updatedAt, insertVersion, existsUserId, existsVersion, expectedVersion] = values as [string, string, string, string | null, string, string | null, string | null];
      const current = this.ledgers.get(userId);
      if (!current) {
        if (insertVersion !== null || existsUserId !== userId || existsVersion !== null) return null;
        this.ledgers.set(userId, { state_json: stateJson, updated_at: updatedAt });
        return { updated_at: updatedAt } as T;
      }
      if (current.updated_at !== expectedVersion) return null;
      this.ledgers.set(userId, { state_json: stateJson, updated_at: updatedAt });
      return { updated_at: updatedAt } as T;
    }
    throw new Error(`Unexpected D1 query: ${sql}`);
  }

  async run(sql: string, _values: unknown[]): Promise<unknown> {
    throw new Error(`Unexpected D1 run query: ${sql}`);
  }
}

const db = new MemoryD1();
const environment: PocketWiseAuthEnvironment = { DB: db, GOOGLE_CLIENT_ID: "unused", APP_ORIGIN: ORIGIN };

function authorizedRequest(path: string, method: "GET" | "PUT", body?: unknown, token = TOKEN): Request {
  const headers = new Headers({ cookie: `${SESSION_COOKIE}=${token}` });
  if (method === "PUT") {
    headers.set("origin", ORIGIN);
    headers.set("content-type", "application/json");
    headers.set("x-csrf-token", CSRF);
    headers.set("cookie", `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${CSRF}`);
  }
  return new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

function sampleState(note = "coffee") {
  const state = defaultState();
  const account = state.accounts[0]!;
  const category = state.categories.find((item) => item.type === "expense")!;
  state.records.push({ id: `record-${note}`, type: "expense", amount: 12.5, categoryId: category.id, accountId: account.id, date: NOW.toISOString(), note });
  return state;
}

beforeEach(() => {
  db.users.clear();
  db.sessions.clear();
  db.ledgers.clear();
  db.users.set("internal-user-a", { id: "internal-user-a", email: "a@example.test" });
  db.users.set("internal-user-b", { id: "internal-user-b", email: "b@example.test" });
  db.sessions.set(SESSION_HASH, { user_id: "internal-user-a", expires_at: new Date(NOW.getTime() + 60_000).toISOString() });
  db.sessions.set(SESSION_HASH_B, { user_id: "internal-user-b", expires_at: new Date(NOW.getTime() + 60_000).toISOString() });
});

describe("user-scoped cloud ledger API", () => {
  it("requires a valid session and returns private, uncached responses", async () => {
    const unauthorized = await handleLedgerGet(new Request(`${ORIGIN}/api/ledger`), environment, NOW);
    expect(unauthorized.status).toBe(401);
    const expiredToken = "expired-ledger-session";
    db.sessions.set(await hashSessionToken(expiredToken), { user_id: "internal-user-a", expires_at: new Date(NOW.getTime() - 1).toISOString() });
    expect((await handleLedgerGet(authorizedRequest("/api/ledger", "GET", undefined, expiredToken), environment, NOW)).status).toBe(401);
    const response = await handleLedgerGet(authorizedRequest("/api/ledger", "GET"), environment, NOW);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ ledger: null, version: null });
  });

  it("ignores browser user IDs, strips passcodes, and retains all ledger and future fields", async () => {
    const state = sampleState("note stays");
    state.settings.passcode = "1234";
    state.settings.currency = "USD";
    state.settings.budgetMode = true;
    state.settings.budget = 500;
    const incomeCategory = state.categories.find((item) => item.type === "income")!;
    state.records.push({ id: "income-record", type: "income", amount: 250, categoryId: incomeCategory.id, accountId: state.accounts[0]!.id, date: NOW.toISOString(), note: "paycheck" });
    state.transfers.push({ id: "transfer-1", from: state.accounts[0]!.id, to: state.accounts[1]!.id, amount: 20, date: NOW.toISOString(), note: "cash move" });
    (state as State & { futureLedgerField?: unknown }).futureLedgerField = { enabled: true };
    (state.records[0] as State["records"][number] & { futureRecordField?: string }).futureRecordField = "preserve";
    const response = await handleLedgerPut(authorizedRequest("/api/ledger", "PUT", { userId: "internal-user-b", state, version: null }), environment, NOW);
    expect(response.status).toBe(200);
    expect(db.ledgers.has("internal-user-a")).toBe(true);
    expect(db.ledgers.has("internal-user-b")).toBe(false);
    const stored = JSON.parse(db.ledgers.get("internal-user-a")!.state_json) as State & { futureLedgerField: unknown };
    expect(stored.settings.passcode).toBe("");
    expect(stored.records[0]?.note).toBe("note stays");
    expect(stored.records[1]?.type).toBe("income");
    expect(stored.records[1]?.note).toBe("paycheck");
    expect((stored.records[0] as typeof stored.records[number] & { futureRecordField?: string }).futureRecordField).toBe("preserve");
    expect(stored.transfers[0]?.note).toBe("cash move");
    expect(stored.settings.currency).toBe("USD");
    expect(stored.settings.budget).toBe(500);
    expect(stored.categories.length).toBeGreaterThan(0);
    expect(stored.accounts.length).toBeGreaterThan(0);
    expect(stored.futureLedgerField).toEqual({ enabled: true });
  });

  it("loads only the authenticated user's ledger", async () => {
    const a = sampleState("private A");
    const b = sampleState("private B");
    db.ledgers.set("internal-user-a", { state_json: JSON.stringify(a), updated_at: "v-a" });
    db.ledgers.set("internal-user-b", { state_json: JSON.stringify(b), updated_at: "v-b" });
    const response = await handleLedgerGet(authorizedRequest("/api/ledger", "GET"), environment, NOW);
    const result = await response.json() as { ledger: State; version: string };
    expect(result.version).toBe("v-a");
    expect(result.ledger.records[0]?.note).toBe("private A");
  });

  it("keeps two independently authenticated users' ledgers isolated for reads and writes", async () => {
    const stateA = sampleState("A original");
    const stateB = sampleState("B original");
    db.ledgers.set("internal-user-a", { state_json: JSON.stringify(stateA), updated_at: "a-v1" });
    db.ledgers.set("internal-user-b", { state_json: JSON.stringify(stateB), updated_at: "b-v1" });

    const readA = await handleLedgerGet(authorizedRequest("/api/ledger", "GET", undefined, TOKEN), environment, NOW);
    const readB = await handleLedgerGet(authorizedRequest("/api/ledger?userId=internal-user-a", "GET", undefined, TOKEN_B), environment, NOW);
    expect((await readA.json() as { ledger: State }).ledger.records[0]?.note).toBe("A original");
    expect((await readB.json() as { ledger: State }).ledger.records[0]?.note).toBe("B original");

    const updatedB = sampleState("B changed");
    const writeB = await handleLedgerPut(authorizedRequest("/api/ledger", "PUT", { userId: "internal-user-a", state: updatedB, version: "b-v1" }, TOKEN_B), environment, NOW);
    expect(writeB.status).toBe(200);
    expect(JSON.parse(db.ledgers.get("internal-user-a")!.state_json).records[0].note).toBe("A original");
    expect(JSON.parse(db.ledgers.get("internal-user-b")!.state_json).records[0].note).toBe("B changed");
  });

  it("rejects missing CSRF/origin and invalid ledger JSON before saving", async () => {
    const noCsrf = new Request(`${ORIGIN}/api/ledger`, {
      method: "PUT", headers: { origin: ORIGIN, "content-type": "application/json", cookie: `${SESSION_COOKIE}=${TOKEN}` },
      body: JSON.stringify({ state: sampleState(), version: null }),
    });
    expect((await handleLedgerPut(noCsrf, environment, NOW)).status).toBe(403);
    const badOrigin = new Request(`${ORIGIN}/api/ledger`, {
      method: "PUT",
      headers: { origin: "https://attacker.test", "content-type": "application/json", "x-csrf-token": CSRF, cookie: `${SESSION_COOKIE}=${TOKEN}; ${CSRF_COOKIE}=${CSRF}` },
      body: JSON.stringify({ state: sampleState(), version: null }),
    });
    expect((await handleLedgerPut(badOrigin, environment, NOW)).status).toBe(403);
    const invalid = await handleLedgerPut(authorizedRequest("/api/ledger", "PUT", { state: { records: [] }, version: null }), environment, NOW);
    expect(invalid.status).toBe(400);
    expect(db.ledgers.size).toBe(0);
  });

  it("rejects oversized request bodies before parsing or saving", async () => {
    const oversized = new Request(`${ORIGIN}/api/ledger`, {
      method: "PUT",
      headers: { origin: ORIGIN, "content-type": "application/json", "x-csrf-token": CSRF, cookie: `${SESSION_COOKIE}=${TOKEN}; ${CSRF_COOKIE}=${CSRF}` },
      body: `{"state":{},"version":null,"extra":"${"x".repeat(1024 * 1024)}"}`,
    });
    expect((await handleLedgerPut(oversized, environment, NOW)).status).toBe(413);
    expect(db.ledgers.size).toBe(0);
  });

  it("uses atomic version checks and treats a deleted cloud row as a conflict for stale clients", async () => {
    db.ledgers.set("internal-user-a", { state_json: JSON.stringify(sampleState("newer")), updated_at: "cloud-version" });
    const staleUpdate = await handleLedgerPut(authorizedRequest("/api/ledger", "PUT", { state: sampleState("stale"), version: "old-version" }), environment, NOW);
    expect(staleUpdate.status).toBe(409);
    expect((await staleUpdate.json() as { version: string }).version).toBe("cloud-version");
    db.ledgers.delete("internal-user-a");
    const staleResurrection = await handleLedgerPut(authorizedRequest("/api/ledger", "PUT", { state: sampleState("stale"), version: "old-version" }), environment, NOW);
    expect(staleResurrection.status).toBe(409);
    expect(db.ledgers.size).toBe(0);
  });

  it("allows only one concurrent write from the same ledger version", async () => {
    db.ledgers.set("internal-user-a", { state_json: JSON.stringify(sampleState("base")), updated_at: "shared-version" });
    const first = handleLedgerPut(authorizedRequest("/api/ledger", "PUT", { state: sampleState("edit one"), version: "shared-version" }), environment, NOW);
    const second = handleLedgerPut(authorizedRequest("/api/ledger", "PUT", { state: sampleState("edit two"), version: "shared-version" }), environment, NOW);
    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const finalNote = JSON.parse(db.ledgers.get("internal-user-a")!.state_json).records[0].note;
    expect(["edit one", "edit two"]).toContain(finalNote);
  });
});
