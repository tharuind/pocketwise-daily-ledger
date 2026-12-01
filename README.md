# Pocketwise Daily Ledger

i want to create clone app for minefy pro with same ui , same fetures, deeply study about monefy pro app and create pwa app that can use both android and i phones , but all features and ui want to clone of monefy pro app

This project was built with [Lovable](https://lovable.dev).

**Live app**: https://pocketwise-daily-ledger.lovable.app

## Build with Lovable

Continue developing this project in the [Lovable editor](https://lovable.dev/projects/9f179c15-77a9-44d9-a510-cd39b45898e7).

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: every change made in Lovable is committed straight to this repository.
- **Full ownership**: this code is yours. Push to `main` on GitHub and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm ci
npm run db:migrate:local
npm run dev:worker
```

`npm run dev:worker` builds the browser app and starts the Cloudflare Worker locally at
`http://localhost:8085`. This is the local command that provides the D1 binding and reads
`.dev.vars`. `npm run dev:vite` starts Vite without the local Cloudflare Worker runtime, so use it
for frontend-only work.

## Google Drive synchronization

Google Drive sync stores a Pocketwise backup in the signed-in Google account's private
`appDataFolder`. It requires a Google OAuth 2.0 Web application client ID:

1. Enable the Google Drive API in a Google Cloud project and configure the OAuth consent screen.
2. Create an OAuth client ID for a Web application. Add the deployed app origin (and your local development origin) to its authorized JavaScript origins.
3. Set `VITE_GOOGLE_CLIENT_ID` to that client ID in the app's local environment and deployment environment, then rebuild/redeploy.
4. Open **Settings → Synchronization**, connect the Google account, and choose **Synchronize**.

The first sync uploads local data if no Drive backup exists. If a cloud backup already exists,
choose whether to download it or replace it with this device's data; neither copy is overwritten
without that choice. Google access tokens are kept in memory, not local storage. The app-lock
passcode is excluded from Drive backups and remains local to each device.

## PocketWise Google sign-in

PocketWise sign-in uses Google's Sign in with Google ID-token flow and a server-side D1 session.
The PocketWise account is separate from the optional Google Drive backup account. Ledger data is
stored in D1 under the authenticated internal user ID, and the app-lock passcode is never uploaded.

### Local development

1. Create or use a Google OAuth **Web application** client ID. Add the exact local origin
   `http://localhost:8085` to its **Authorized JavaScript origins**. Do not add a path or trailing
   slash. Add another local origin only if you actually run the app on it.
2. Put the public client ID in the ignored `.env.local` file so Vite can expose it to GIS:

   ```dotenv
   VITE_GOOGLE_CLIENT_ID=your-web-client-id.apps.googleusercontent.com
   ```

3. For a local Cloudflare Worker preview, put these variables in the ignored `.dev.vars` file:

   ```dotenv
   GOOGLE_CLIENT_ID=your-web-client-id.apps.googleusercontent.com
   APP_ORIGIN=http://localhost:8085
   ```

   `GOOGLE_CLIENT_ID` must be the same Web client ID used by `VITE_GOOGLE_CLIENT_ID`. No Google
   client secret is used. Keep `.env.local` and `.dev.vars` out of Git. Run
   `npm run db:migrate:local` once for a fresh local D1 store; this command explicitly uses
   `--local` and does not connect to the remote database.

### Cloudflare and Google configuration

Set Worker variables `GOOGLE_CLIENT_ID` (the public Web client ID) and `APP_ORIGIN` (the exact
deployed origin, for example `https://your-worker.example.workers.dev`) in the Cloudflare dashboard.
Set the build variable `VITE_GOOGLE_CLIENT_ID` to the same value in the build environment. The
Google OAuth client must list that exact deployed origin under **Authorized JavaScript origins**.
Do not set a client secret. Production origins and dashboard values must be chosen and configured
by the project owner; they are not stored in this repository.

Google's GIS ID-token API supports a per-token nonce but does not expose a configurable scope list
on `google.accounts.id.initialize`. PocketWise does not request any Drive scope during sign-in and
only uses the ID token's `sub` and verified `email` claims. Drive access remains available only
through the separate Settings → Synchronization flow.

### PocketWise cloud ledger

After signing in, the app loads the current account's D1 ledger before showing it. Each account has
its own browser cache and its own D1 row. Changes save to D1 after a short pause; failed saves stay
in the account's local cache and can be retried. If another device saved a different version, the
app shows both versions and asks which one to keep.

On the first sign-in on a device, an existing `monefy-clone-v1` ledger is never uploaded by itself.
The app asks whether to import it into the signed-in account or start empty. The old key is kept as
a recovery copy. Local account caches use `monefy-clone-v1:<internal-user-id>`. Signing out clears
the active in-memory store and uses a separate offline cache after the first account sync.

Google Drive backup remains independent from PocketWise cloud sync. Drive backup and restore keep
their existing behavior, including leaving the app-lock passcode on each device.
