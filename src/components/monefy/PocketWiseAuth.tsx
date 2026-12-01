import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { actions, clearActiveStore } from "@/lib/monefy-store";

export type AuthUser = { id: string; email: string };
type AuthState =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "signed-in"; user: AuthUser }
  | { status: "error"; message: string };
type LoginChallenge = { nonce: string; csrfToken: string; challengeId: string };
type GoogleCredentialResponse = { credential?: string };
type GoogleIdApi = {
  initialize: (config: { client_id: string; nonce: string; callback: (response: GoogleCredentialResponse) => void }) => void;
  renderButton: (parent: HTMLElement, options: { theme: "outline"; size: "large"; text: "signin_with"; shape: "rectangular"; width: number }) => void;
  disableAutoSelect: () => void;
};
type AuthContextValue = {
  state: AuthState;
  refreshSession: () => Promise<void>;
  logout: () => Promise<void>;
  completeSignIn: (credential: string, csrfToken: string, challengeId: string) => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);
const CLIENT_ID = import.meta.env["VITE_GOOGLE_CLIENT_ID"]?.trim() ?? "";

function googleIdApi(): GoogleIdApi | undefined {
  return (window as unknown as { google?: { accounts?: { id?: GoogleIdApi } } }).google?.accounts?.id;
}

async function fetchChallenge(): Promise<LoginChallenge> {
  const response = await fetch("/api/auth/challenge", { credentials: "same-origin", cache: "no-store" });
  const body = await response.json() as Partial<LoginChallenge> & { error?: string };
  if (!response.ok || typeof body.nonce !== "string" || typeof body.csrfToken !== "string" || typeof body.challengeId !== "string") {
    throw new Error(body.error ?? "Could not prepare Google sign-in.");
  }
  return { nonce: body.nonce, csrfToken: body.csrfToken, challengeId: body.challengeId };
}

function loadGoogleIdentity(): Promise<void> {
  if (googleIdApi()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let script = document.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]');
    const finish = () => googleIdApi() ? resolve() : reject(new Error("Google sign-in could not load."));
    if (!script) {
      script = document.createElement("script");
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.defer = true;
      script.addEventListener("load", finish, { once: true });
      script.addEventListener("error", () => reject(new Error("Google sign-in could not load.")), { once: true });
      document.head.appendChild(script);
      return;
    }
    script.addEventListener("load", finish, { once: true });
    script.addEventListener("error", () => reject(new Error("Google sign-in could not load.")), { once: true });
  });
}

export function PocketWiseAuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: "loading" });

  const refreshSession = useCallback(async () => {
    setState({ status: "loading" });
    try {
      const response = await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" });
      const body = await response.json() as { authenticated?: boolean; user?: AuthUser; error?: string };
      if (!response.ok) throw new Error(body.error ?? "Could not check the PocketWise account.");
      setState(body.authenticated && body.user?.id && body.user.email
        ? { status: "signed-in", user: { id: body.user.id, email: body.user.email } }
        : { status: "signed-out" });
    } catch (error) {
      setState({ status: "error", message: error instanceof Error ? error.message : "Could not check the PocketWise account." });
    }
  }, []);

  useEffect(() => { void refreshSession(); }, [refreshSession]);

  const completeSignIn = useCallback(async (credential: string, csrfToken: string, challengeId: string) => {
    const response = await fetch("/api/auth/google", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
      body: JSON.stringify({ credential, challengeId }),
    });
    const body = await response.json() as { error?: string };
    if (!response.ok) throw new Error(body.error ?? "Google sign-in failed.");
    await refreshSession();
  }, [refreshSession]);

  const logout = useCallback(async () => {
    const challenge = await fetchChallenge();
    const response = await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "x-csrf-token": challenge.csrfToken },
    });
    const body = await response.json() as { error?: string };
    if (!response.ok) throw new Error(body.error ?? "Could not sign out of PocketWise.");
    googleIdApi()?.disableAutoSelect();
    clearActiveStore();
    setState({ status: "signed-out" });
  }, []);

  return <AuthContext.Provider value={{ state, refreshSession, logout, completeSignIn }}>{children}</AuthContext.Provider>;
}

export function usePocketWiseAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("PocketWiseAuthProvider is missing.");
  return value;
}

export function PocketWiseAccount() {
  const { state, refreshSession, logout, completeSignIn } = usePocketWiseAuth();
  const buttonContainer = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (state.status !== "signed-out" || !CLIENT_ID || !buttonContainer.current) return;
    let cancelled = false;
    let refreshTimer: number | undefined;
    let challenge: LoginChallenge;
    const initializeButton = async () => {
      challenge = await fetchChallenge();
      await loadGoogleIdentity();
      if (cancelled || !buttonContainer.current) return;
      const api = googleIdApi();
      if (!api) throw new Error("Google sign-in is unavailable.");
      api.initialize({
        client_id: CLIENT_ID,
        nonce: challenge.nonce,
        callback: (response) => {
          if (!response.credential) {
            setMessage("Google did not return a sign-in credential. Please try again.");
            return;
          }
          setBusy(true);
          setMessage("");
          void completeSignIn(response.credential, challenge.csrfToken, challenge.challengeId)
            .catch(async (error: unknown) => {
              setMessage(error instanceof Error ? error.message : "Google sign-in failed.");
              try { await initializeButton(); } catch { /* Keep the sign-in error visible. */ }
            })
            .finally(() => setBusy(false));
        },
      });
      buttonContainer.current.replaceChildren();
      api.renderButton(buttonContainer.current, { theme: "outline", size: "large", text: "signin_with", shape: "rectangular", width: 190 });
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        void initializeButton().catch((error: unknown) => {
          if (!cancelled) setMessage(error instanceof Error ? error.message : "Google sign-in could not restart.");
        });
      }, 9 * 60 * 1000);
    };
    void initializeButton().catch((error: unknown) => {
      if (!cancelled) setMessage(error instanceof Error ? error.message : "Google sign-in could not start.");
    });
    return () => {
      cancelled = true;
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      buttonContainer.current?.replaceChildren();
    };
  }, [completeSignIn, state.status]);

  const onLogout = async () => {
    setBusy(true);
    setMessage("");
    try { await logout(); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Could not sign out of PocketWise."); }
    finally { setBusy(false); }
  };

  return (
    <div className="space-y-2 px-4 py-3 text-sm" aria-live="polite">
      {state.status === "loading" && <p>Checking PocketWise account…</p>}
      {state.status === "error" && (
        <div className="space-y-2">
          <p className="text-destructive">{state.message}</p>
          <button type="button" disabled={busy} onClick={() => void refreshSession()} className="rounded bg-section px-3 py-2 disabled:opacity-50">Try again</button>
        </div>
      )}
      {state.status === "signed-in" && (
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate">{state.user.email}</span>
          <button type="button" disabled={busy} onClick={() => void onLogout()} className="shrink-0 rounded bg-section px-3 py-2 disabled:opacity-50">
            {busy ? "Signing out…" : "Sign out"}
          </button>
        </div>
      )}
      {state.status === "signed-out" && (
        <>
          {CLIENT_ID
            ? <div ref={buttonContainer} aria-label="Sign in to PocketWise with Google" />
            : <p className="text-destructive">Google sign-in is not configured. Set VITE_GOOGLE_CLIENT_ID for the app build.</p>}
          {busy && <p>Signing in…</p>}
        </>
      )}
      {message && <p className="text-destructive">{message}</p>}
      <p className="text-xs opacity-75">PocketWise login is separate from Google Drive backup.</p>
    </div>
  );
}
