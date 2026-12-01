import { useEffect, useState } from "react";
import { Check, CloudDownload, CloudUpload, RefreshCw } from "lucide-react";
import { actions, type State } from "@/lib/monefy-store";

type Token = { accessToken: string; expiresAt: number };
type DriveFile = { id: string; name: string; modifiedTime?: string };
type Backup = { schemaVersion: 1; updatedAt: string; state: State };

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (response: {
              access_token?: string;
              expires_in?: number | string;
              error?: string;
              error_description?: string;
            }) => void;
            error_callback: (error: { message?: string }) => void;
          }) => { requestAccessToken: (options?: { prompt?: string }) => void };
        };
      };
    };
  }
}

const CLIENT_ID = import.meta.env["VITE_GOOGLE_CLIENT_ID"]?.trim() ?? "";
const BACKUP_NAME = "pocketwise-daily-ledger.json";
const EMAIL_KEY = "pocketwise-google-drive-email";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata email";
let googleScript: Promise<void> | undefined;

function loadGoogleIdentity(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (googleScript) return googleScript;
  googleScript = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.onload = () =>
      window.google?.accounts?.oauth2
        ? resolve()
        : reject(new Error("Google sign-in could not be loaded."));
    script.onerror = () =>
      reject(new Error("Google sign-in could not be loaded. Check your internet connection."));
    document.head.appendChild(script);
  });
  return googleScript;
}

function requestToken(prompt: string): Promise<Token> {
  const tokenClient = window.google?.accounts?.oauth2;
  if (!tokenClient) return Promise.reject(new Error("Google sign-in is not ready yet."));
  return new Promise((resolve, reject) => {
    const client = tokenClient.initTokenClient({
      client_id: CLIENT_ID,
      scope: DRIVE_SCOPE,
      callback: (response) => {
        if (response.error || !response.access_token) {
          reject(
            new Error(
              response.error_description ??
                response.error ??
                "Google sign-in did not return an access token.",
            ),
          );
          return;
        }
        resolve({
          accessToken: response.access_token,
          expiresAt: Date.now() + Number(response.expires_in ?? 3600) * 1000,
        });
      },
      error_callback: (error) =>
        reject(new Error(error.message ?? "Google sign-in was interrupted.")),
    });
    client.requestAccessToken({ prompt });
  });
}

async function driveRequest(url: string, token: Token, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token.accessToken}`,
      ...init?.headers,
    },
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(
      `Google Drive request failed (${response.status})${detail ? `: ${detail}` : "."}`,
    );
  }
  return response;
}

async function getAccountEmail(token: Token): Promise<string> {
  const response = await driveRequest("https://www.googleapis.com/oauth2/v2/userinfo", token);
  const user = (await response.json()) as { email?: string };
  if (!user.email) throw new Error("Google did not provide an email address.");
  return user.email;
}

async function findBackup(token: Token): Promise<DriveFile | undefined> {
  const query = new URLSearchParams({
    spaces: "appDataFolder",
    pageSize: "10",
    fields: "files(id,name,modifiedTime)",
    q: `name = '${BACKUP_NAME}' and 'appDataFolder' in parents and trashed = false`,
  });
  const response = await driveRequest(`https://www.googleapis.com/drive/v3/files?${query}`, token);
  const result = (await response.json()) as { files?: DriveFile[] };
  return result.files?.[0];
}

export function makeBackup(state: State): Backup {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    state: { ...state, settings: { ...state.settings, passcode: "" } },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isState(value: unknown): value is State {
  if (!isObject(value)) return false;
  const categories = value["categories"];
  const accounts = value["accounts"];
  const records = value["records"];
  const transfers = value["transfers"];
  const settings = value["settings"];
  if (
    !Array.isArray(categories) ||
    !Array.isArray(accounts) ||
    !Array.isArray(records) ||
    !Array.isArray(transfers) ||
    !isObject(settings)
  )
    return false;
  return (
    categories.every(
      (item) =>
        isObject(item) &&
        typeof item["id"] === "string" &&
        typeof item["name"] === "string" &&
        (item["type"] === "expense" || item["type"] === "income") &&
        typeof item["icon"] === "string" &&
        typeof item["color"] === "string",
    ) &&
    accounts.length > 0 &&
    accounts.every(
      (item) =>
        isObject(item) &&
        typeof item["id"] === "string" &&
        typeof item["name"] === "string" &&
        typeof item["icon"] === "string" &&
        typeof item["color"] === "string" &&
        typeof item["initial"] === "number",
    ) &&
    records.every(
      (item) =>
        isObject(item) &&
        typeof item["id"] === "string" &&
        (item["type"] === "expense" || item["type"] === "income") &&
        typeof item["amount"] === "number" &&
        typeof item["categoryId"] === "string" &&
        typeof item["accountId"] === "string" &&
        typeof item["date"] === "string" &&
        typeof item["note"] === "string",
    ) &&
    transfers.every(
      (item) =>
        isObject(item) &&
        typeof item["id"] === "string" &&
        typeof item["from"] === "string" &&
        typeof item["to"] === "string" &&
        typeof item["amount"] === "number" &&
        typeof item["date"] === "string" &&
        typeof item["note"] === "string",
    ) &&
    typeof settings["currency"] === "string" &&
    typeof settings["dark"] === "boolean" &&
    typeof settings["budgetMode"] === "boolean" &&
    typeof settings["budget"] === "number" &&
    typeof settings["carryOver"] === "boolean" &&
    typeof settings["futureRecurring"] === "boolean" &&
    (settings["firstDayOfWeek"] === 0 || settings["firstDayOfWeek"] === 1) &&
    typeof settings["firstDayOfMonth"] === "number" &&
    typeof settings["passcode"] === "string"
  );
}

export function parseBackup(value: unknown): State {
  if (!isObject(value) || value["schemaVersion"] !== 1 || !isState(value["state"])) {
    throw new Error("The Google Drive file is not a valid Pocketwise backup.");
  }
  return value["state"];
}

export function restoreWithLocalPasscode(downloaded: State, localPasscode: string): State {
  return { ...downloaded, settings: { ...downloaded.settings, passcode: localPasscode } };
}

async function uploadBackup(token: Token, state: State, file?: DriveFile): Promise<void> {
  const backup = JSON.stringify(makeBackup(state));
  if (file) {
    await driveRequest(
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(file.id)}?uploadType=media`,
      token,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: backup,
      },
    );
    return;
  }

  const boundary = `pocketwise-${Date.now()}`;
  const metadata = JSON.stringify({ name: BACKUP_NAME, parents: ["appDataFolder"] });
  const body = [
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}`,
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${backup}`,
    `--${boundary}--`,
  ].join("\r\n");
  await driveRequest(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart",
    token,
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    },
  );
}

async function downloadBackup(token: Token, file: DriveFile): Promise<State> {
  const response = await driveRequest(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
    token,
  );
  return parseBackup((await response.json()) as unknown);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Google Drive synchronization failed.";
}

export function GoogleDriveSync({ currentState }: { currentState: State }) {
  const [ready, setReady] = useState(false);
  const [token, setToken] = useState<Token>();
  const [email, setEmail] = useState(() => {
    try {
      return window.localStorage.getItem(EMAIL_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [pendingFile, setPendingFile] = useState<DriveFile>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!CLIENT_ID) return;
    loadGoogleIdentity()
      .then(() => setReady(true))
      .catch((cause: unknown) => setError(errorMessage(cause)));
  }, []);

  const authorizedToken = async (prompt = "") => {
    if (token && token.expiresAt > Date.now() + 60_000) return token;
    const next = await requestToken(prompt);
    setToken(next);
    return next;
  };

  const setAccountEmail = (value: string) => {
    setEmail(value);
    try {
      window.localStorage.setItem(EMAIL_KEY, value);
    } catch {
      /* Email display is optional. */
    }
  };

  const connect = async () => {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const next = await requestToken("select_account");
      setToken(next);
      setAccountEmail(await getAccountEmail(next));
      setStatus("Google Drive account connected.");
      setPendingFile(undefined);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const synchronize = async () => {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const next = await authorizedToken();
      const accountEmail = await getAccountEmail(next);
      setAccountEmail(accountEmail);
      const file = await findBackup(next);
      if (file) {
        setPendingFile(file);
        setStatus(
          `A cloud backup exists${file.modifiedTime ? ` (updated ${new Date(file.modifiedTime).toLocaleString()})` : ""}. Choose which copy to use.`,
        );
      } else {
        await uploadBackup(next, currentState);
        setPendingFile(undefined);
        setStatus("Created your Google Drive backup from this device.");
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const uploadLocal = async () => {
    if (!pendingFile) return;
    setBusy(true);
    setError("");
    try {
      const next = await authorizedToken();
      await uploadBackup(next, actions.get(), pendingFile);
      setPendingFile(undefined);
      setStatus("Uploaded this device's data to Google Drive.");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const downloadCloud = async () => {
    if (!pendingFile) return;
    setBusy(true);
    setError("");
    try {
      const next = await authorizedToken();
      const downloaded = await downloadBackup(next, pendingFile);
      actions.replaceAll(restoreWithLocalPasscode(downloaded, actions.get().settings.passcode));
      setPendingFile(undefined);
      setStatus("Downloaded Google Drive data to this device.");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="px-4 py-3">
      <button
        onClick={connect}
        disabled={!ready || busy}
        className="flex w-full items-center gap-2 text-left disabled:opacity-50"
      >
        <span className="grid size-5 place-items-center border border-foreground/70">
          {email && <Check size={18} strokeWidth={2.5} />}
        </span>
        <span className="text-base">Google Drive</span>
      </button>
      {email && <div className="ml-7 truncate text-xs opacity-70">{email}</div>}
      {!CLIENT_ID ? (
        <p className="mt-2 text-xs opacity-70">
          Set VITE_GOOGLE_CLIENT_ID to enable Google Drive sync.
        </p>
      ) : (
        <div className="mt-3 flex gap-2">
          <button
            onClick={connect}
            disabled={!ready || busy}
            className="flex-1 rounded bg-section px-2 py-2 text-sm disabled:opacity-50"
          >
            {email ? "Change account" : "Connect account"}
          </button>
          <button
            onClick={synchronize}
            disabled={!ready || busy}
            className="flex flex-1 items-center justify-center gap-2 rounded bg-section px-2 py-2 text-sm disabled:opacity-50"
          >
            <RefreshCw size={18} className={busy ? "animate-spin" : ""} />
            Synchronize
          </button>
        </div>
      )}
      {pendingFile && (
        <div className="mt-3 space-y-2 border-l-2 border-teal pl-3">
          <button
            onClick={downloadCloud}
            disabled={busy}
            className="flex w-full items-center gap-2 text-left text-sm disabled:opacity-50"
          >
            <CloudDownload size={18} /> Download cloud data
          </button>
          <button
            onClick={uploadLocal}
            disabled={busy}
            className="flex w-full items-center gap-2 text-left text-sm disabled:opacity-50"
          >
            <CloudUpload size={18} /> Upload this device's data
          </button>
        </div>
      )}
      {status && (
        <p role="status" className="mt-2 text-xs text-teal">
          {status}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 break-words text-xs text-expense">
          {error}
        </p>
      )}
    </div>
  );
}
