import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LEGACY_LEDGER_KEY,
  LEGACY_OWNER_KEY,
  LEGACY_SEALED_KEY,
  activateStore,
  actions,
  clearActiveStore,
  defaultState,
  useStore,
  userLedgerKey,
  userLedgerMetaKey,
  type State,
} from "@/lib/monefy-store";
import { PocketWiseAuthProvider, usePocketWiseAuth } from "./PocketWiseAuth";
import { PocketWiseCloudLedgerProvider, PocketWiseCloudSyncStatus } from "./PocketWiseCloudLedger";

const USER = { id: "account-b", email: "b@example.test" };
const originalFetch = globalThis.fetch;

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stateWithNote(note: string): State {
  const state = defaultState();
  state.records.push({
    id: `record-${note}`, type: "expense", amount: 4,
    categoryId: state.categories[0]!.id, accountId: state.accounts[0]!.id,
    date: "2026-01-01T00:00:00.000Z", note,
  });
  return state;
}

function DisplayLedger() {
  const state = useStore();
  return <div data-testid="ledger-notes">{state.records.map((record) => record.note).join(",")}</div>;
}

function RefreshAuthSession() {
  const auth = usePocketWiseAuth();
  return <button onClick={() => void auth.refreshSession()}>Refresh account session</button>;
}

function renderLedger() {
  return render(<PocketWiseAuthProvider><PocketWiseCloudLedgerProvider><><DisplayLedger /><PocketWiseCloudSyncStatus /><RefreshAuthSession /></></PocketWiseCloudLedgerProvider></PocketWiseAuthProvider>);
}

function installFetch(options: {
  cloud?: { ledger: State | null; version: string | null } | Promise<Response>;
  putStatus?: number;
  user?: { id: string; email: string };
  onPut?: (body: { state: State; version: string | null }) => void;
}) {
  let cloudResponse: { ledger: State | null; version: string | null } | Promise<Response> = options.cloud ?? { ledger: null, version: null };
  let activeUser = options.user ?? USER;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/auth/session")) return response({ authenticated: true, user: activeUser });
    if (url.endsWith("/api/auth/csrf")) return response({ csrfToken: "csrf" });
    if (url.endsWith("/api/ledger") && method === "GET") {
      return cloudResponse instanceof Promise ? cloudResponse : response(cloudResponse);
    }
    if (url.endsWith("/api/ledger") && method === "PUT") {
      const body = JSON.parse(String(init?.body)) as { state: State; version: string | null };
      options.onPut?.(body);
      if (options.putStatus && options.putStatus !== 200) return response({ error: "test save failed" }, options.putStatus);
      cloudResponse = { ledger: body.state, version: "saved-version" };
      return response(cloudResponse);
    }
    throw new Error(`Unexpected test fetch: ${method} ${url}`);
  }));
  return {
    setCloud: (cloud: { ledger: State | null; version: string | null }) => { cloudResponse = cloud; },
    setUser: (user: { id: string; email: string }) => { activeUser = user; },
  };
}

afterEach(() => {
  clearActiveStore();
  window.localStorage.clear();
  vi.stubGlobal("fetch", originalFetch);
  vi.useRealTimers();
});

describe("PocketWise cloud-ledger startup and recovery", () => {
  it("does not show another account's cached ledger while the signed-in account is loading", async () => {
    const previousAccount = stateWithNote("account A secret");
    activateStore(userLedgerKey("account-a"), previousAccount);
    let resolveCloud!: (value: Response) => void;
    const cloudPromise = new Promise<Response>((resolve) => { resolveCloud = resolve; });
    installFetch({ cloud: cloudPromise });

    renderLedger();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).endsWith("/api/ledger"))).toBe(true));
    await waitFor(() => expect(screen.queryByText("account A secret")).not.toBeInTheDocument());
    expect(screen.getByText("Loading your ledger…")).toBeInTheDocument();

    await act(async () => resolveCloud(response({ ledger: stateWithNote("account B cloud"), version: "b-version" })));
    expect(await screen.findByText("account B cloud")).toBeInTheDocument();
  });

  it("cancels a pending save and switches caches when the authenticated user changes", async () => {
    const accountA = { id: "account-a", email: "a@example.test" };
    const putBodies: { state: State; version: string | null }[] = [];
    const fake = installFetch({ user: accountA, cloud: { ledger: stateWithNote("account A"), version: "a-version" }, onPut: (body) => putBodies.push(body) });
    renderLedger();
    await screen.findByText("account A");

    const state = actions.get();
    act(() => actions.saveRecord({ type: "expense", amount: 9, categoryId: state.categories[0]!.id, accountId: state.accounts[0]!.id, date: "2026-01-03T00:00:00.000Z", note: "account A pending edit" }));
    expect(putBodies).toHaveLength(0);

    fake.setUser(USER);
    fake.setCloud({ ledger: stateWithNote("account B"), version: "b-version" });
    fireEvent.click(screen.getByRole("button", { name: "Refresh account session" }));
    expect(await screen.findByText("account B")).toBeInTheDocument();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 750)));

    expect(putBodies).toHaveLength(0);
    expect(screen.queryByText("account A")).not.toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem(userLedgerKey(accountA.id))!).records).toEqual(expect.arrayContaining([expect.objectContaining({ note: "account A pending edit" })]));
  });

  it("asks before importing the legacy ledger and keeps its original recovery key", async () => {
    const legacy = stateWithNote("old local ledger");
    const oldValue = JSON.stringify(legacy);
    window.localStorage.setItem(LEGACY_LEDGER_KEY, oldValue);
    const putBodies: { state: State; version: string | null }[] = [];
    installFetch({ onPut: (body) => putBodies.push(body) });

    renderLedger();
    expect(await screen.findByRole("heading", { name: `Choose a ledger for ${USER.email}` })).toBeInTheDocument();
    expect(putBodies).toHaveLength(0);
    expect(window.localStorage.getItem(LEGACY_LEDGER_KEY)).toBe(oldValue);

    fireEvent.click(screen.getByRole("button", { name: "Import this device's ledger" }));
    expect(await screen.findByText("old local ledger")).toBeInTheDocument();
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0]?.state.records[0]?.note).toBe("old local ledger");
    expect(window.localStorage.getItem(LEGACY_LEDGER_KEY)).toBe(oldValue);
    expect(window.localStorage.getItem(LEGACY_SEALED_KEY)).toBe("1");
  });

  it("offers an empty-ledger recovery when legacy JSON parses but has an invalid shape", async () => {
    const oldValue = JSON.stringify({ categories: "malformed categories" });
    window.localStorage.setItem(LEGACY_LEDGER_KEY, oldValue);
    const putBodies: { state: State; version: string | null }[] = [];
    installFetch({ onPut: (body) => putBodies.push(body) });

    renderLedger();
    expect(await screen.findByRole("heading", { name: `Choose a ledger for ${USER.email}` })).toBeInTheDocument();
    expect(screen.getByText(/old local file could not be read/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import this device's ledger" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Start with an empty ledger" }));
    await screen.findByText("PocketWise cloud ledger is up to date.");
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0]?.state.records).toEqual([]);
    expect(window.localStorage.getItem(LEGACY_LEDGER_KEY)).toBe(oldValue);
  });

  it("does not overwrite an existing cloud ledger with legacy data", async () => {
    const legacy = stateWithNote("old shared ledger");
    const oldValue = JSON.stringify(legacy);
    window.localStorage.setItem(LEGACY_LEDGER_KEY, oldValue);
    const putBodies: { state: State; version: string | null }[] = [];
    installFetch({ cloud: { ledger: stateWithNote("existing cloud ledger"), version: "cloud-v1" }, onPut: (body) => putBodies.push(body) });

    renderLedger();
    expect(await screen.findByText("existing cloud ledger")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Choose a ledger/ })).not.toBeInTheDocument();
    expect(putBodies).toHaveLength(0);
    expect(window.localStorage.getItem(LEGACY_LEDGER_KEY)).toBe(oldValue);
  });

  it("does not import one account's legacy ledger into another account automatically", async () => {
    const legacy = stateWithNote("account A legacy data");
    const oldValue = JSON.stringify(legacy);
    window.localStorage.setItem(LEGACY_LEDGER_KEY, oldValue);
    window.localStorage.setItem(LEGACY_OWNER_KEY, "account-a");
    window.localStorage.setItem(LEGACY_SEALED_KEY, "1");
    const putBodies: { state: State; version: string | null }[] = [];
    installFetch({ onPut: (body) => putBodies.push(body) });

    renderLedger();
    expect(await screen.findByRole("heading", { name: "Your device copy is safe" })).toBeInTheDocument();
    expect(screen.getByText(/new empty ledger is ready/)).toBeInTheDocument();
    expect(putBodies).toHaveLength(0);
    expect(window.localStorage.getItem(LEGACY_LEDGER_KEY)).toBe(oldValue);

    fireEvent.click(screen.getByRole("button", { name: "Retry cloud save" }));
    await screen.findByText("PocketWise cloud ledger is up to date.");
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0]?.state.records).toEqual([]);
    expect(window.localStorage.getItem(LEGACY_LEDGER_KEY)).toBe(oldValue);
  });

  it("shows both copies on a version conflict and lets the user choose the cloud copy", async () => {
    const local = stateWithNote("device copy");
    window.localStorage.setItem(userLedgerKey(USER.id), JSON.stringify(local));
    window.localStorage.setItem(userLedgerMetaKey(USER.id), JSON.stringify({ version: "old-version", pending: null, legacyDecision: null }));
    installFetch({ cloud: { ledger: stateWithNote("cloud copy"), version: "new-version" } });

    renderLedger();
    expect(await screen.findByRole("heading", { name: "Ledger changes conflict" })).toBeInTheDocument();
    expect(screen.getByText("This device has 1 records. The cloud has 1 records.")).toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem(userLedgerKey(USER.id))!).records[0].note).toBe("device copy");
    fireEvent.click(screen.getByRole("button", { name: "Use cloud version" }));
    expect(await screen.findByText("cloud copy")).toBeInTheDocument();
    expect(screen.queryByText("device copy")).not.toBeInTheDocument();
  });

  it("lets the user keep the device copy after explicitly resolving a conflict", async () => {
    const local = stateWithNote("keep this device");
    window.localStorage.setItem(userLedgerKey(USER.id), JSON.stringify(local));
    window.localStorage.setItem(userLedgerMetaKey(USER.id), JSON.stringify({ version: "old-version", pending: null, legacyDecision: null }));
    const savedVersions: (string | null)[] = [];
    installFetch({
      cloud: { ledger: stateWithNote("keep cloud"), version: "new-version" },
      onPut: (body) => savedVersions.push(body.version),
    });

    renderLedger();
    await screen.findByRole("heading", { name: "Ledger changes conflict" });
    fireEvent.click(screen.getByRole("button", { name: "Keep this device's version" }));
    expect(await screen.findByText("keep this device")).toBeInTheDocument();
    expect(savedVersions).toEqual(["new-version"]);
  });

  it("keeps local edits when a cloud save fails and offers retry", async () => {
    installFetch({ cloud: { ledger: stateWithNote("cloud baseline"), version: "version-1" }, putStatus: 503 });
    renderLedger();
    await screen.findByText("cloud baseline");

    const current = actions.get();
    const category = current.categories[0]!;
    const account = current.accounts[0]!;
    act(() => actions.saveRecord({ type: "expense", amount: 7, categoryId: category.id, accountId: account.id, date: "2026-01-02T00:00:00.000Z", note: "offline edit" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Your device copy is preserved");
    expect(JSON.parse(window.localStorage.getItem(userLedgerKey(USER.id))!).records).toEqual(expect.arrayContaining([expect.objectContaining({ note: "offline edit" })]));
    expect(screen.getByRole("button", { name: "Retry cloud save" })).toBeInTheDocument();
  });
});
