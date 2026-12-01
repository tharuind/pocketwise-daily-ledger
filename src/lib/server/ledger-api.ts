import type { Account, Category, Rec, State, Transfer } from "../monefy-store";
import {
  getAuthenticatedUser,
  validateAuthenticatedMutation,
  type PocketWiseAuthEnvironment,
} from "./pocketwise-auth";

const MAX_LEDGER_BYTES = 1024 * 1024;

type LedgerRow = { state_json: string; updated_at: string };
type LedgerResponse = { ledger: State | null; version: string | null };

function json(data: unknown, status: number, headers: HeadersInit = {}): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json; charset=utf-8");
  responseHeaders.set("cache-control", "private, no-store");
  responseHeaders.set("x-content-type-options", "nosniff");
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isCategory(value: unknown): value is Category {
  if (!isObject(value)) return false;
  return typeof value["id"] === "string" && typeof value["name"] === "string" &&
    (value["type"] === "expense" || value["type"] === "income") &&
    typeof value["icon"] === "string" && typeof value["color"] === "string";
}

function isAccount(value: unknown): value is Account {
  if (!isObject(value)) return false;
  return typeof value["id"] === "string" && typeof value["name"] === "string" &&
    typeof value["icon"] === "string" && typeof value["color"] === "string" &&
    isFiniteNumber(value["initial"]);
}

function isRecord(value: unknown): value is Rec {
  if (!isObject(value)) return false;
  return typeof value["id"] === "string" &&
    (value["type"] === "expense" || value["type"] === "income") &&
    isFiniteNumber(value["amount"]) && typeof value["categoryId"] === "string" &&
    typeof value["accountId"] === "string" && typeof value["date"] === "string" &&
    typeof value["note"] === "string";
}

function isTransfer(value: unknown): value is Transfer {
  if (!isObject(value)) return false;
  return typeof value["id"] === "string" && typeof value["from"] === "string" &&
    typeof value["to"] === "string" && isFiniteNumber(value["amount"]) &&
    typeof value["date"] === "string" && typeof value["note"] === "string";
}

export function sanitizeLedgerState(value: unknown): State {
  if (!isObject(value)) throw new Error("Ledger state must be an object.");
  const categories = value["categories"];
  const accounts = value["accounts"];
  const records = value["records"];
  const transfers = value["transfers"];
  const settings = value["settings"];
  if (!Array.isArray(categories) || !categories.every(isCategory)) throw new Error("Ledger categories are invalid.");
  if (!Array.isArray(accounts) || accounts.length === 0 || !accounts.every(isAccount)) throw new Error("Ledger accounts are invalid.");
  if (!Array.isArray(records) || !records.every(isRecord)) throw new Error("Ledger records are invalid.");
  if (!Array.isArray(transfers) || !transfers.every(isTransfer)) throw new Error("Ledger transfers are invalid.");
  if (!isObject(settings) ||
      typeof settings["currency"] !== "string" || typeof settings["dark"] !== "boolean" ||
      typeof settings["budgetMode"] !== "boolean" || !isFiniteNumber(settings["budget"]) ||
      typeof settings["carryOver"] !== "boolean" || typeof settings["futureRecurring"] !== "boolean" ||
      (settings["firstDayOfWeek"] !== 0 && settings["firstDayOfWeek"] !== 1) ||
      !Number.isInteger(settings["firstDayOfMonth"]) || (settings["firstDayOfMonth"] as number) < 1 ||
      (settings["firstDayOfMonth"] as number) > 28 || typeof settings["passcode"] !== "string") {
    throw new Error("Ledger settings are invalid.");
  }

  // Retain unknown top-level and nested fields for forward compatibility.
  const sanitized = JSON.parse(JSON.stringify(value)) as State;
  sanitized.settings = { ...sanitized.settings, passcode: "" };
  return sanitized;
}

function parseCloudRow(row: LedgerRow): State | null {
  try {
    return sanitizeLedgerState(JSON.parse(row.state_json) as unknown);
  } catch {
    return null;
  }
}

async function readLimitedBody(request: Request): Promise<{ text: string; tooLarge: boolean }> {
  const reader = request.body?.getReader();
  if (!reader) return { text: "", tooLarge: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_LEDGER_BYTES) {
      await reader.cancel();
      return { text: "", tooLarge: true };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes), tooLarge: false };
}

async function currentLedger(
  environment: PocketWiseAuthEnvironment,
  userId: string,
): Promise<LedgerResponse | null> {
  const row = await environment.DB.prepare(
    "SELECT state_json, updated_at FROM ledger_data WHERE user_id = ? LIMIT 1",
  ).bind(userId).first<LedgerRow>();
  if (!row) return { ledger: null, version: null };
  const ledger = parseCloudRow(row);
  return ledger ? { ledger, version: row.updated_at } : null;
}

export async function handleLedgerGet(
  request: Request,
  environment: PocketWiseAuthEnvironment,
  now = new Date(),
): Promise<Response> {
  if (!environment.DB) return json({ error: "Ledger service is not configured." }, 503);
  try {
    const user = await getAuthenticatedUser(request, environment, now);
    if (!user) return json({ error: "Authentication required." }, 401);
    const ledger = await currentLedger(environment, user.id);
    if (!ledger) return json({ error: "Stored ledger data is invalid." }, 500);
    return json(ledger, 200);
  } catch {
    return json({ error: "Could not load the cloud ledger." }, 500);
  }
}

export async function handleLedgerPut(
  request: Request,
  environment: PocketWiseAuthEnvironment,
  now = new Date(),
): Promise<Response> {
  if (!environment.DB) return json({ error: "Ledger service is not configured." }, 503);
  if (!validateAuthenticatedMutation(request, environment)) {
    return json({ error: "Request origin or CSRF validation failed." }, 403);
  }
  const user = await getAuthenticatedUser(request, environment, now).catch(() => null);
  if (!user) return json({ error: "Authentication required." }, 401);
  const contentType = (request.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return json({ error: "Expected a JSON request." }, 415);
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_LEDGER_BYTES) {
    return json({ error: "Ledger request is too large." }, 413);
  }
  let limitedBody: { text: string; tooLarge: boolean };
  try {
    limitedBody = await readLimitedBody(request);
  } catch {
    return json({ error: "Could not read the ledger request." }, 400);
  }
  if (limitedBody.tooLarge) return json({ error: "Ledger request is too large." }, 413);

  let body: unknown;
  try {
    body = JSON.parse(limitedBody.text) as unknown;
  } catch {
    return json({ error: "Invalid JSON request." }, 400);
  }
  if (!isObject(body) || !("state" in body) || !("version" in body) ||
      (body["version"] !== null && (typeof body["version"] !== "string" || body["version"].length > 64))) {
    return json({ error: "Ledger state or version is invalid." }, 400);
  }

  let state: State;
  try {
    state = sanitizeLedgerState(body["state"]);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Ledger state is invalid." }, 400);
  }

  const expectedVersion = body["version"] as string | null;
  let updatedAt = now.toISOString();
  if (updatedAt === expectedVersion) updatedAt = new Date(now.getTime() + 1).toISOString();
  const stateJson = JSON.stringify(state);

  try {
    const saved = await environment.DB.prepare(
      `INSERT INTO ledger_data (user_id, state_json, updated_at)
       SELECT ?, ?, ?
       WHERE ? IS NULL OR EXISTS (
         SELECT 1 FROM ledger_data WHERE user_id = ? AND updated_at = ?
       )
       ON CONFLICT(user_id) DO UPDATE SET
         state_json = excluded.state_json,
         updated_at = excluded.updated_at
       WHERE ledger_data.updated_at = ?
       RETURNING updated_at`,
    ).bind(user.id, stateJson, updatedAt, expectedVersion, user.id, expectedVersion, expectedVersion).first<{ updated_at: string }>();

    if (!saved) {
      const cloud = await currentLedger(environment, user.id);
      return json({ error: "conflict", ...(cloud ?? { ledger: null, version: null }) }, 409);
    }
    return json({ ledger: state, version: saved.updated_at }, 200);
  } catch {
    return json({ error: "Could not save the cloud ledger." }, 500);
  }
}
