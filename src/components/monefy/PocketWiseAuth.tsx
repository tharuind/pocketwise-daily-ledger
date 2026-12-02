import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { actions, clearActiveStore } from "@/lib/monefy-store";

export type AuthUser = { id: string; email: string };
type AuthState =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "signed-in"; user: AuthUser }
  | { status: "error"; message: string };
type LoginChallenge = { nonce: string; csrfToken: string; challengeId: string };
type EmailAuthMode = "login" | "register";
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
  completeEmailSignIn: (email: string, password: string, mode: EmailAuthMode) => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);
const CLIENT_ID = import.meta.env["VITE_GOOGLE_CLIENT_ID"]?.trim() ?? "";
const EMAIL_PASSWORD_ITERATIONS = 600_000;

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Email sign-in could not be prepared.");
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function derivePasswordVerifier(password: string, salt: Uint8Array, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const saltBytes = new Uint8Array(salt.length);
  saltBytes.set(salt);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations }, key, 256);
  return encodeBase64Url(new Uint8Array(bits));
}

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

  const completeEmailSignIn = useCallback(async (email: string, password: string, mode: EmailAuthMode) => {
    if ([...password].length < 12 || new TextEncoder().encode(password).byteLength > 128) {
      throw new Error("Use a password with at least 12 characters and no more than 128 bytes.");
    }
    const challengeResponse = await fetch("/api/auth/csrf", { credentials: "same-origin", cache: "no-store" });
    const challenge = await challengeResponse.json() as { csrfToken?: string; error?: string };
    if (!challengeResponse.ok || typeof challenge.csrfToken !== "string") {
      throw new Error(challenge.error ?? "Could not prepare secure email sign-in.");
    }
    let salt: Uint8Array;
    let iterations = EMAIL_PASSWORD_ITERATIONS;
    if (mode === "register") {
      salt = crypto.getRandomValues(new Uint8Array(16));
    } else {
      const prepareResponse = await fetch("/api/auth/email/challenge", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json", "x-csrf-token": challenge.csrfToken },
        body: JSON.stringify({ email }),
      });
      const prepared = await prepareResponse.json() as { salt?: string; iterations?: number; error?: string };
      if (!prepareResponse.ok || typeof prepared.salt !== "string" || !Number.isInteger(prepared.iterations) || (prepared.iterations ?? 0) < EMAIL_PASSWORD_ITERATIONS || (prepared.iterations ?? 0) > 1_000_000) {
        throw new Error(prepared.error ?? "Could not prepare email sign-in.");
      }
      salt = decodeBase64Url(prepared.salt);
      if (salt.length !== 16) throw new Error("Email sign-in could not be prepared.");
      iterations = prepared.iterations!;
    }
    const verifier = await derivePasswordVerifier(password, salt, iterations);
    const response = await fetch(mode === "register" ? "/api/auth/email/register" : "/api/auth/email/login", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json", "x-csrf-token": challenge.csrfToken },
      body: JSON.stringify(mode === "register" ? { email, salt: encodeBase64Url(salt), verifier } : { email, verifier }),
    });
    const body = await response.json() as { error?: string };
    if (!response.ok) throw new Error(body.error ?? (mode === "register" ? "Could not create the account." : "Email sign-in failed."));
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

  return <AuthContext.Provider value={{ state, refreshSession, logout, completeSignIn, completeEmailSignIn }}>{children}</AuthContext.Provider>;
}

export function usePocketWiseAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("PocketWiseAuthProvider is missing.");
  return value;
}

export function PocketWiseAccount() {
  const { state, refreshSession, logout, completeSignIn, completeEmailSignIn } = usePocketWiseAuth();
  const buttonContainer = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [mode, setMode] = useState<EmailAuthMode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [googleReady, setGoogleReady] = useState(false);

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
      setGoogleReady(true);
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        void initializeButton().catch((error: unknown) => {
          if (!cancelled) {
            const text = error instanceof Error ? error.message : "Google sign-in could not restart.";
            setGoogleReady(false);
            setMessage(text === "Authentication is not configured." ? "" : text);
          }
        });
      }, 9 * 60 * 1000);
    };
    void initializeButton().catch((error: unknown) => {
      if (!cancelled) {
        const text = error instanceof Error ? error.message : "Google sign-in could not start.";
        setGoogleReady(false);
        setMessage(text === "Authentication is not configured." ? "" : text);
      }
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

  const onEmailSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      await completeEmailSignIn(email, password, mode);
      setPassword("");
      setMode("login");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Email sign-in failed.");
    } finally {
      setBusy(false);
    }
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
        <div className="space-y-3">
          <form onSubmit={(event) => void onEmailSubmit(event)} className="space-y-2">
            <label className="block space-y-1">
              <span className="text-xs opacity-75">Email</span>
              <input type="email" autoComplete="email" required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} className="w-full rounded bg-background px-3 py-2 text-foreground outline-none" />
            </label>
            <label className="block space-y-1">
              <span className="text-xs opacity-75">Password</span>
              <input type="password" autoComplete={mode === "register" ? "new-password" : "current-password"} required minLength={mode === "register" ? 12 : undefined} maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} className="w-full rounded bg-background px-3 py-2 text-foreground outline-none" />
            </label>
            {mode === "register" && <p className="text-xs opacity-75">Use at least 12 characters.</p>}
            <button type="submit" disabled={busy} className="w-full rounded bg-income px-3 py-2 text-income-foreground disabled:opacity-50">
              {busy ? (mode === "register" ? "Creating account…" : "Signing in…") : (mode === "register" ? "Create account" : "Sign in with email")}
            </button>
          </form>
          <button type="button" disabled={busy} onClick={() => { setMode(mode === "register" ? "login" : "register"); setMessage(""); }} className="w-full rounded bg-section px-3 py-2 disabled:opacity-50">
            {mode === "register" ? "Already have an account? Sign in" : "New here? Create an account"}
          </button>
          {CLIENT_ID && <><div hidden={!googleReady} className="text-center text-xs opacity-60">or</div><div hidden={!googleReady} ref={buttonContainer} aria-label="Sign in to PocketWise with Google" /></>}
          <p className="text-xs opacity-75">Use the same sign-in method on every device. Email/password and Google sign-ins are separate accounts. Email addresses are not verified and password reset email is not set up.</p>
        </div>
      )}
      {message && <p className="text-destructive">{message}</p>}
      <p className="text-xs opacity-75">PocketWise account sync is separate from Google Drive backup.</p>
    </div>
  );
}
