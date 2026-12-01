import { afterEach, describe, expect, it } from "vitest";

import {
  LEGACY_LEDGER_KEY,
  activateStore,
  actions,
  clearActiveStore,
  defaultState,
  getStoreSnapshot,
  readStoredState,
  userLedgerKey,
  accountBalance,
} from "./monefy-store";

afterEach(() => {
  clearActiveStore();
  window.localStorage.clear();
});

describe("per-account ledger cache", () => {
  it("keeps each account's active store separate and leaves the original ledger key untouched", () => {
    const legacy = defaultState();
    legacy.records.push({ id: "legacy", type: "expense", amount: 3, categoryId: legacy.categories[0]!.id, accountId: legacy.accounts[0]!.id, date: "2026-01-01T00:00:00.000Z", note: "legacy" });
    const legacyJson = JSON.stringify(legacy);
    window.localStorage.setItem(LEGACY_LEDGER_KEY, legacyJson);

    const accountA = defaultState();
    accountA.records.push({ id: "a", type: "expense", amount: 10, categoryId: accountA.categories[0]!.id, accountId: accountA.accounts[0]!.id, date: "2026-01-02T00:00:00.000Z", note: "account A" });
    activateStore(userLedgerKey("google-sub-user-a"), accountA);
    actions.setSettings({ currency: "USD" });

    const accountB = defaultState();
    accountB.records.push({ id: "b", type: "income", amount: 25, categoryId: accountB.categories.find((category) => category.type === "income")!.id, accountId: accountB.accounts[0]!.id, date: "2026-01-03T00:00:00.000Z", note: "account B" });
    activateStore(userLedgerKey("google-sub-user-b"), accountB);
    expect(getStoreSnapshot().records.map((record) => record.note)).toEqual(["account B"]);
    actions.setSettings({ currency: "EUR" });

    activateStore(userLedgerKey("google-sub-user-a"), readStoredState(userLedgerKey("google-sub-user-a"))!);
    expect(getStoreSnapshot().records.map((record) => record.note)).toEqual(["account A"]);
    expect(getStoreSnapshot().settings.currency).toBe("USD");
    expect(window.localStorage.getItem(LEGACY_LEDGER_KEY)).toBe(legacyJson);
    expect(readStoredState(userLedgerKey("google-sub-user-b"))?.settings.currency).toBe("EUR");
  });

  it("resets the in-memory ledger without deleting account caches when signing out", () => {
    const state = defaultState();
    state.records.push({ id: "private", type: "expense", amount: 5, categoryId: state.categories[0]!.id, accountId: state.accounts[0]!.id, date: "2026-01-01T00:00:00.000Z", note: "private" });
    const key = userLedgerKey("account-id");
    activateStore(key, state);
    clearActiveStore();
    expect(getStoreSnapshot().records).toEqual([]);
    expect(readStoredState(key)?.records[0]?.note).toBe("private");
  });

  it("persists income, expenses, accounts, categories, transfers, and settings for reload", () => {
    const key = userLedgerKey("local-functional-test-user");
    const initial = defaultState();
    const cashId = initial.accounts[0]!.id;
    const cardId = initial.accounts[1]!.id;
    activateStore(key, initial);

    actions.saveAccount({ name: "Savings", icon: "piggy-bank", color: "#00aa88", initial: 100 });
    const savings = getStoreSnapshot().accounts.find((account) => account.name === "Savings")!;
    actions.saveCategory({ name: "Test income", type: "income", icon: "wallet", color: "#00aa88" });
    actions.saveCategory({ name: "Test expense", type: "expense", icon: "tag", color: "#cc3344" });
    const income = getStoreSnapshot().categories.find((category) => category.name === "Test income")!;
    const expense = getStoreSnapshot().categories.find((category) => category.name === "Test expense")!;

    actions.saveRecord({ type: "income", amount: 500, categoryId: income.id, accountId: savings.id, date: "2026-01-01T00:00:00.000Z", note: "pay" });
    actions.saveRecord({ type: "expense", amount: 120, categoryId: expense.id, accountId: savings.id, date: "2026-01-02T00:00:00.000Z", note: "food" });
    actions.addTransfer({ from: cashId, to: cardId, amount: 50, date: "2026-01-03T00:00:00.000Z", note: "move" });
    actions.setSettings({ currency: "USD" });

    const reloaded = readStoredState(key)!;
    expect(reloaded.records.map((record) => record.type)).toEqual(["income", "expense"]);
    expect(reloaded.categories.some((category) => category.name === "Test income")).toBe(true);
    expect(reloaded.accounts.some((account) => account.name === "Savings")).toBe(true);
    expect(reloaded.transfers).toHaveLength(1);
    expect(reloaded.settings.currency).toBe("USD");
    expect(accountBalance(reloaded, savings.id)).toBe(480);
    expect(accountBalance(reloaded, cashId)).toBe(-50);
    expect(accountBalance(reloaded, cardId)).toBe(50);
  });
});
