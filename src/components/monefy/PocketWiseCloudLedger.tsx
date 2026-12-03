import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import {
  LEGACY_LEDGER_KEY,
  LEGACY_OWNER_KEY,
  LEGACY_SEALED_KEY,
  OFFLINE_LEDGER_KEY,
  activateStore,
  actions,
  defaultState,
  getStoreSnapshot,
  readStoredState,
  readStoredText,
  subscribeStore,
  userLedgerKey,
  userLedgerMetaKey,
  writeStateToKey,
  writeStoredText,
  type State,
} from "@/lib/monefy-store";
import { usePocketWiseAuth } from "./PocketWiseAuth";

type CloudLedger = { ledger: State | null; version: string | null };
type PendingKind = "legacy" | "empty";
type SyncMeta = {
  version: string | null;
  pending: PendingKind | null;
  legacyDecision: "completed" | "declined" | null;
};
type Phase =
  | { kind: "loading"; userId: string | null }
  | { kind: "auth-error"; message: string }
  | { kind: "load-error"; userId: string; message: string }
  | { kind: "offline"; userId: null }
  | { kind: "migration"; userId: string; email: string; legacy: State | null; invalidLegacy: boolean; message: string }
  | { kind: "resume"; userId: string; email: string; state: State; pending: PendingKind; message: string }
  | { kind: "conflict"; userId: string; local: State; cloud: State | null; cloudVersion: string | null; message: string }
  | { kind: "ready"; userId: string; saveStatus: "pending" | "saving" | "synced" | "error"; needsInitialSave: boolean; message: string };

type SyncContextValue = {
  phase: Phase;
  retrySave: () => void;
  retryAuth: () => void;
  retryLoad: () => void;
  chooseLegacyImport: () => Promise<void>;
  chooseEmptyLedger: () => Promise<void>;
  retryPendingInitialization: () => Promise<void>;
  useCloudVersion: () => void;
  keepLocalVersion: () => Promise<void>;
};

const SyncContext = createContext<SyncContextValue | null>(null);
const EMPTY_META: SyncMeta = { version: null, pending: null, legacyDecision: null };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isImportableLegacyState(value: unknown): value is State {
  if (!isObject(value)) return false;
  const categories = value["categories"];
  const accounts = value["accounts"];
  const records = value["records"];
  const transfers = value["transfers"];
  const settings = value["settings"];
  if (!Array.isArray(categories) || !categories.every((item) => isObject(item) && typeof item["id"] === "string" && typeof item["name"] === "string" && (item["type"] === "expense" || item["type"] === "income") && typeof item["icon"] === "string" && typeof item["color"] === "string")) return false;
  if (!Array.isArray(accounts) || accounts.length === 0 || !accounts.every((item) => isObject(item) && typeof item["id"] === "string" && typeof item["name"] === "string" && typeof item["icon"] === "string" && typeof item["color"] === "string" && typeof item["initial"] === "number" && Number.isFinite(item["initial"]))) return false;
  if (!Array.isArray(records) || !records.every((item) => isObject(item) && typeof item["id"] === "string" && (item["type"] === "expense" || item["type"] === "income") && typeof item["amount"] === "number" && Number.isFinite(item["amount"]) && typeof item["categoryId"] === "string" && typeof item["accountId"] === "string" && typeof item["date"] === "string" && typeof item["note"] === "string")) return false;
  if (!Array.isArray(transfers) || !transfers.every((item) => isObject(item) && typeof item["id"] === "string" && typeof item["from"] === "string" && typeof item["to"] === "string" && typeof item["amount"] === "number" && Number.isFinite(item["amount"]) && typeof item["date"] === "string" && typeof item["note"] === "string")) return false;
  return isObject(settings) && typeof settings["currency"] === "string" && typeof settings["dark"] === "boolean" && typeof settings["budgetMode"] === "boolean" && typeof settings["budget"] === "number" && Number.isFinite(settings["budget"]) && typeof settings["carryOver"] === "boolean" && typeof settings["futureRecurring"] === "boolean" && (settings["firstDayOfWeek"] === 0 || settings["firstDayOfWeek"] === 1) && Number.isInteger(settings["firstDayOfMonth"]) && (settings["firstDayOfMonth"] as number) >= 1 && (settings["firstDayOfMonth"] as number) <= 28 && typeof settings["passcode"] === "string";
}

function withoutPasscode(state: State): State {
  return { ...state, settings: { ...state.settings, passcode: "" } };
}

function withLocalPasscode(cloud: State, local?: State | null): State {
  return {
    ...cloud,
    settings: { ...cloud.settings, passcode: typeof local?.settings?.passcode === "string" ? local.settings.passcode : "" },
  };
}

function comparableState(state: State): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, sort(child)]));
    }
    return value;
  };
  return JSON.stringify(sort(withoutPasscode(state)));
}

function readMeta(userId: string): SyncMeta {
  const raw = readStoredText(userLedgerMetaKey(userId));
  if (!raw) return EMPTY_META;
  try {
    const value = JSON.parse(raw) as Partial<SyncMeta>;
    return {
      version: typeof value.version === "string" ? value.version : null,
      pending: value.pending === "legacy" || value.pending === "empty" ? value.pending : null,
      legacyDecision: value.legacyDecision === "completed" || value.legacyDecision === "declined" ? value.legacyDecision : null,
    };
  } catch {
    return EMPTY_META;
  }
}

function writeMeta(userId: string, meta: SyncMeta): void {
  writeStoredText(userLedgerMetaKey(userId), JSON.stringify(meta));
}

async function loadCloudLedger(): Promise<CloudLedger> {
  const response = await fetch("/api/ledger", { credentials: "same-origin", cache: "no-store" });
  const body = await response.json() as CloudLedger & { error?: string };
  if (!response.ok) throw new Error(body.error ?? "Could not load the cloud ledger.");
  if (body.ledger !== null && (!body.ledger || typeof body.version !== "string")) {
    throw new Error("The cloud ledger response is invalid.");
  }
  return body;
}

async function saveCloudLedger(state: State, version: string | null): Promise<CloudLedger & { conflict?: true }> {
  const challengeResponse = await fetch("/api/auth/csrf", { credentials: "same-origin", cache: "no-store" });
  const challenge = await challengeResponse.json() as { csrfToken?: string; error?: string };
  if (!challengeResponse.ok || typeof challenge.csrfToken !== "string") {
    throw new Error(challenge.error ?? "Could not prepare a secure cloud save.");
  }
  const response = await fetch("/api/ledger", {
    method: "PUT",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-csrf-token": challenge.csrfToken },
    body: JSON.stringify({ state: withoutPasscode(state), version }),
  });
  const body = await response.json() as CloudLedger & { error?: string };
  if (response.status === 409 && body.error === "conflict") return { ...body, conflict: true };
  if (!response.ok) throw new Error(body.error ?? "Could not save the cloud ledger.");
  if (!body.ledger || typeof body.version !== "string") throw new Error("The cloud save response is invalid.");
  return body;
}

function localStorageOwner(): string | null {
  return readStoredText(LEGACY_OWNER_KEY);
}

function readyPhase(userId: string, needsInitialSave = false): Phase {
  return { kind: "ready", userId, saveStatus: needsInitialSave ? "pending" : "synced", needsInitialSave, message: "" };
}

export function PocketWiseCloudLedgerProvider({ children }: { children: ReactNode }) {
  const auth = usePocketWiseAuth();
  const authStatus = auth.state.status;
  const user = auth.state.status === "signed-in" ? auth.state.user : null;
  const userId = user?.id ?? null;
  const [phase, setPhase] = useState<Phase>({ kind: "loading", userId: null });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const versionRef = useRef<string | null>(null);
  const bootstrap = useCallback(async (accountId: string, email: string, cancelled: () => boolean) => {
    const cacheKey = userLedgerKey(accountId);
    const initialCache = readStoredState(cacheKey);
    const initialMeta = readMeta(accountId);
    const localPreview = getStoreSnapshot();
    if (initialCache) {
      activateStore(cacheKey, initialCache);
      versionRef.current = initialMeta.version;
    } else {
      versionRef.current = null;
    }
    setPhase({ kind: "loading", userId: accountId });
    writeStoredText(LEGACY_SEALED_KEY, "1");
    try {
      const cloud = await loadCloudLedger();
      if (cancelled()) return;
      const cached = readStoredState(cacheKey);
      const meta = readMeta(accountId);
      const previewNow = getStoreSnapshot();
      const previewChanged = comparableState(previewNow) !== comparableState(localPreview);

      if (cloud.ledger) {
        if (cached && comparableState(cached) !== comparableState(cloud.ledger)) {
          if (meta.version === cloud.version) {
            activateStore(cacheKey, cached);
            versionRef.current = cloud.version;
            writeMeta(accountId, { ...meta, version: cloud.version, pending: null });
            setPhase(readyPhase(accountId, true));
            return;
          }
          setPhase({ kind: "conflict", userId: accountId, local: cached, cloud: cloud.ledger, cloudVersion: cloud.version, message: "This device and the cloud have different changes." });
          return;
        }

        if (!cached && previewChanged) {
          setPhase({ kind: "conflict", userId: accountId, local: previewNow, cloud: cloud.ledger, cloudVersion: cloud.version, message: "This device changed while the cloud ledger was loading." });
          return;
        }

        const state = withLocalPasscode(cloud.ledger, cached);
        activateStore(cacheKey, state);
        versionRef.current = cloud.version;
        const completedImport = meta.pending === "legacy";
        writeMeta(accountId, {
          version: cloud.version,
          pending: null,
          legacyDecision: completedImport ? "completed" : meta.legacyDecision,
        });
        if (completedImport) writeStoredText(LEGACY_OWNER_KEY, accountId);
        setPhase(readyPhase(accountId));
        return;
      }

      if (cached) {
        setPhase({
          kind: "resume",
          userId: accountId,
          email,
          state: cached,
          pending: meta.pending ?? "empty",
          message: "A previous save did not finish. Your device copy is preserved.",
        });
        return;
      }

      const owner = localStorageOwner();
      const legacyRaw = readStoredText(LEGACY_LEDGER_KEY);
      const parsedLegacy = legacyRaw ? readStoredState(LEGACY_LEDGER_KEY) : null;
      const legacy = previewChanged
        ? (isImportableLegacyState(previewNow) ? previewNow : null)
        : (isImportableLegacyState(parsedLegacy) ? parsedLegacy : null);
      if (previewChanged) {
        setPhase({
          kind: "migration",
          userId: accountId,
          email,
          legacy,
          invalidLegacy: !legacy,
          message: "Changes made on this device are ready to import.",
        });
        return;
      }
      if (!owner && legacyRaw && !meta.legacyDecision) {
        setPhase({
          kind: "migration",
          userId: accountId,
          email,
          legacy,
          invalidLegacy: !legacy,
          message: "",
        });
        return;
      }

      if (meta.legacyDecision === "completed" || owner === accountId || (owner && owner !== accountId)) {
        const empty = defaultState();
        setPhase({ kind: "resume", userId: accountId, email, state: empty, pending: "empty", message: "A new empty ledger is ready to initialize for this account." });
        return;
      }

      // A fresh account without legacy data starts with the normal default ledger.
      await initializeAccount(accountId, email, defaultState(), "empty", cancelled);
    } catch (error) {
      if (!cancelled()) setPhase({ kind: "load-error", userId: accountId, message: error instanceof Error ? error.message : "Could not load the cloud ledger." });
    }
  }, []);

  const initializeAccount = useCallback(async (
    accountId: string,
    email: string,
    state: State,
    pending: PendingKind,
    cancelled: () => boolean,
  ) => {
    const cacheKey = userLedgerKey(accountId);
    const meta = readMeta(accountId);
    const nextMeta: SyncMeta = {
      version: null,
      pending,
      legacyDecision: pending === "empty" ? "declined" : meta.legacyDecision,
    };
    // Save a local recovery copy before making the network request.
    writeMeta(accountId, nextMeta);
    activateStore(cacheKey, state);
    setPhase({ kind: "resume", userId: accountId, email, state, pending, message: "Saving this account's initial ledger…" });

    try {
      const result = await saveCloudLedger(state, null);
      if (cancelled()) return;
      if (result.conflict) {
        if (!result.ledger || comparableState(result.ledger) !== comparableState(state)) {
          setPhase({ kind: "conflict", userId: accountId, local: state, cloud: result.ledger, cloudVersion: result.version, message: "A cloud ledger was created at the same time." });
          return;
        }
      }
      if (!result.ledger || typeof result.version !== "string") throw new Error("The cloud service did not confirm the initial save.");
      versionRef.current = result.version;
      writeMeta(accountId, { version: result.version, pending: null, legacyDecision: pending === "legacy" ? "completed" : "declined" });
      if (pending === "legacy") writeStoredText(LEGACY_OWNER_KEY, accountId);
      setPhase(readyPhase(accountId));
    } catch (error) {
      if (cancelled()) return;
      setPhase({
        kind: "resume",
        userId: accountId,
        email,
        state,
        pending,
        message: error instanceof Error ? error.message : "The initial save failed. Your device copy is preserved.",
      });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (authStatus === "loading") {
      setPhase({ kind: "loading", userId: null });
      return () => { cancelled = true; };
    }
    if (auth.state.status === "error") {
      setPhase({ kind: "auth-error", message: auth.state.message });
      return () => { cancelled = true; };
    }
    if (auth.state.status === "signed-out") {
      const key = localStorageOwner() || readStoredText(LEGACY_SEALED_KEY) ? OFFLINE_LEDGER_KEY : LEGACY_LEDGER_KEY;
      activateStore(key, readStoredState(key) ?? defaultState());
      setPhase({ kind: "offline", userId: null });
      return () => { cancelled = true; };
    }

    void bootstrap(auth.state.user.id, auth.state.user.email, () => cancelled);
    return () => { cancelled = true; };
  }, [auth.state, authStatus, bootstrap, loadAttempt]);

  const retryLoad = useCallback(() => setLoadAttempt((attempt) => attempt + 1), []);

  const chooseLegacyImport = useCallback(async () => {
    if (phase.kind !== "migration" || !phase.legacy) return;
    await initializeAccount(phase.userId, phase.email, phase.legacy, "legacy", () => false);
  }, [initializeAccount, phase]);

  const chooseEmptyLedger = useCallback(async () => {
    if (phase.kind !== "migration") return;
    await initializeAccount(phase.userId, phase.email, defaultState(), "empty", () => false);
  }, [initializeAccount, phase]);

  const retryPendingInitialization = useCallback(async () => {
    if (phase.kind !== "resume") return;
    await initializeAccount(phase.userId, phase.email, phase.state, phase.pending, () => false);
  }, [initializeAccount, phase]);

  const useCloudVersion = useCallback(() => {
    if (phase.kind !== "conflict") return;
    const cacheKey = userLedgerKey(phase.userId);
    const cloud = withLocalPasscode(phase.cloud ?? defaultState(), phase.local);
    activateStore(cacheKey, cloud);
    versionRef.current = phase.cloudVersion;
    writeMeta(phase.userId, { version: phase.cloudVersion, pending: null, legacyDecision: null });
    setPhase(readyPhase(phase.userId, phase.cloud === null));
  }, [phase]);

  const keepLocalVersion = useCallback(async () => {
    if (phase.kind !== "conflict") return;
    const conflict = phase;
    setPhase({ ...conflict, message: "Saving this device's version…" });
    try {
      const result = await saveCloudLedger(conflict.local, conflict.cloudVersion);
      if (result.conflict && result.ledger && comparableState(result.ledger) !== comparableState(conflict.local)) {
        setPhase({ ...conflict, cloud: result.ledger, cloudVersion: result.version, message: "The cloud changed again. Both copies are still preserved." });
        return;
      }
      if (result.conflict && !result.ledger) {
        setPhase({ ...conflict, cloud: null, cloudVersion: null, message: "The cloud ledger was removed. Both copies are still preserved." });
        return;
      }
      if (typeof result.version !== "string") throw new Error("The cloud service did not confirm the selected version.");
      versionRef.current = result.version;
      writeStateToKey(userLedgerKey(conflict.userId), conflict.local);
      writeMeta(conflict.userId, {
        version: result.version,
        pending: null,
        legacyDecision: readMeta(conflict.userId).legacyDecision,
      });
      activateStore(userLedgerKey(conflict.userId), conflict.local);
      setPhase(readyPhase(conflict.userId));
    } catch (error) {
      setPhase({ ...conflict, message: error instanceof Error ? error.message : "Could not save this device's version." });
    }
  }, [phase]);

  const retrySaveRef = useRef<(() => void) | null>(null);
  const authenticatedUserId = auth.state.status === "signed-in" ? auth.state.user.id : null;
  const readyUserId = phase.kind === "ready" && phase.userId === authenticatedUserId ? phase.userId : null;
  const initialSave = phase.kind === "ready" && readyUserId !== null && phase.needsInitialSave;

  useEffect(() => {
    if (!readyUserId) return;
    let timer: number | undefined;
    let saving = false;
    let changedWhileSaving = false;
    let conflicted = false;
    let disposed = false;
    const accountId = readyUserId;

    const setReadyStatus = (saveStatus: "pending" | "saving" | "synced" | "error", message = "", needsInitialSave = false) => {
      setPhase((current) => current.kind === "ready" && current.userId === accountId
        ? { ...current, saveStatus, message, needsInitialSave }
        : current);
    };

    const schedule = () => {
      if (disposed || conflicted) return;
      if (saving) { changedWhileSaving = true; return; }
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => { void saveLatest(); }, 700);
      setReadyStatus("pending");
    };

    const saveLatest = async () => {
      if (disposed || conflicted || saving) return;
      saving = true;
      changedWhileSaving = false;
      const snapshot = actions.get();
      const expectedVersion = versionRef.current;
      setReadyStatus("saving");
      try {
        const result = await saveCloudLedger(snapshot, expectedVersion);
        if (disposed) return;
        if (result.conflict) {
          conflicted = true;
          writeMeta(accountId, { ...readMeta(accountId), version: expectedVersion, pending: null });
          setPhase({ kind: "conflict", userId: accountId, local: actions.get(), cloud: result.ledger, cloudVersion: result.version, message: "Another device saved a newer ledger. Both copies are preserved." });
          return;
        }

        versionRef.current = result.version;
        writeMeta(accountId, { ...readMeta(accountId), version: result.version, pending: null });
        const unchanged = comparableState(actions.get()) === comparableState(snapshot);
        setReadyStatus(unchanged ? "synced" : "pending", "", false);
        if (!unchanged) changedWhileSaving = true;
      } catch (error) {
        if (!disposed) setReadyStatus("error", error instanceof Error ? error.message : "Cloud save failed.");
      } finally {
        saving = false;
        if (changedWhileSaving && !conflicted && !disposed) schedule();
      }
    };

    retrySaveRef.current = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      void saveLatest();
    };

    const unsubscribe = subscribeStore(() => {
      schedule();
    });

    if (initialSave) schedule();
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
      unsubscribe();
      retrySaveRef.current = null;
    };
  }, [initialSave, readyUserId]);

  const retrySave = useCallback(() => retrySaveRef.current?.(), []);
  const retryAuth = useCallback(() => { void auth.refreshSession(); }, [auth.refreshSession]);
  const context: SyncContextValue = {
    phase,
    retrySave,
    retryAuth,
    retryLoad,
    chooseLegacyImport,
    chooseEmptyLedger,
    retryPendingInitialization,
    useCloudVersion,
    keepLocalVersion,
  };

  if (phase.kind === "migration") {
    return <div className="grid min-h-screen place-items-center bg-background p-6 text-foreground"><div className="max-w-md space-y-4 rounded bg-drawer p-5"><h1 className="text-xl">Choose a ledger for {phase.email}</h1><p>An older ledger was found on this device. Importing uploads its existing entries to this PocketWise account. The app-lock passcode stays on this device.</p>{phase.invalidLegacy && <p role="alert" className="text-expense">The old local file could not be read. It will remain untouched; you can start with an empty ledger.</p>}{!phase.invalidLegacy && <button onClick={() => void chooseLegacyImport()} className="w-full rounded bg-section px-4 py-3">Import this device's ledger</button>}<button onClick={() => void chooseEmptyLedger()} className="w-full rounded bg-section px-4 py-3">Start with an empty ledger</button></div></div>;
  }
  if (phase.kind === "resume") {
    return <div className="grid min-h-screen place-items-center bg-background p-6 text-foreground"><div className="max-w-md space-y-4 rounded bg-drawer p-5"><h1 className="text-xl">Your device copy is safe</h1><p>{phase.message || `Finish setting up the ledger for ${phase.email}.`}</p><button onClick={() => void retryPendingInitialization()} className="w-full rounded bg-section px-4 py-3">Retry cloud save</button></div></div>;
  }
  if (phase.kind === "conflict") {
    const localCount = phase.local.records.length;
    const cloudCount = phase.cloud?.records.length ?? 0;
    const resolving = phase.message === "Saving this device's version…";
    return <div className="grid min-h-screen place-items-center bg-background p-6 text-foreground"><div className="max-w-md space-y-4 rounded bg-drawer p-5"><h1 className="text-xl">Ledger changes conflict</h1><p role="alert">{phase.message || "This device and the cloud changed separately. Both copies are preserved until you choose which one to continue with."}</p><p>This device has {localCount} records. The cloud has {cloudCount} records.</p><button disabled={resolving} onClick={useCloudVersion} className="w-full rounded bg-section px-4 py-3 disabled:opacity-50">Use cloud version</button><button disabled={resolving} onClick={() => void keepLocalVersion()} className="w-full rounded bg-section px-4 py-3 disabled:opacity-50">Keep this device's version</button></div></div>;
  }

  if (phase.kind === "ready" && (auth.state.status === "signed-out" || (auth.state.status === "signed-in" && phase.userId !== auth.state.user.id))) {
    return <div className="grid min-h-screen place-items-center bg-background text-foreground">Opening your device ledger…</div>;
  }

  return <SyncContext.Provider value={context}>{children}</SyncContext.Provider>;
}

export function PocketWiseCloudSyncStatus() {
  const sync = usePocketWiseCloudLedger();
  const phase = sync.phase;
  if (phase.kind === "offline") return <p className="px-4 py-3 text-sm">This device is using its local ledger. Create an account or sign in to sync it automatically and open it on your other devices.</p>;
  if (phase.kind === "loading") return <p className="px-4 py-3 text-sm" role="status">Your device ledger opens first. Checking PocketWise sync in the background…</p>;
  if (phase.kind === "auth-error") return <div className="space-y-2 px-4 py-3 text-sm"><p role="alert">Your device ledger is available. {phase.message}</p><button onClick={sync.retryAuth} className="rounded bg-section px-3 py-2">Retry account check</button></div>;
  if (phase.kind === "load-error") return <div className="space-y-2 px-4 py-3 text-sm"><p role="alert">Your device ledger is available. Cloud sync could not load: {phase.message}</p><button onClick={sync.retryLoad} className="rounded bg-section px-3 py-2">Retry cloud load</button></div>;
  if (phase.kind !== "ready") return null;
  const message = phase.saveStatus === "saving" ? "Saving changes to PocketWise…"
    : phase.saveStatus === "pending" ? "Changes are saved on this device and waiting to sync."
    : phase.saveStatus === "error" ? `Cloud save failed. Your device copy is preserved. ${phase.message}`
    : "PocketWise cloud ledger is up to date.";
  return <div className="space-y-2 px-4 py-3 text-sm"><p role={phase.saveStatus === "error" ? "alert" : "status"}>{message}</p>{phase.saveStatus === "error" && <button onClick={sync.retrySave} className="rounded bg-section px-3 py-2">Retry cloud save</button>}</div>;
}

export function usePocketWiseCloudLedger(): SyncContextValue {
  const value = useContext(SyncContext);
  if (!value) throw new Error("PocketWiseCloudLedgerProvider is missing.");
  return value;
}
