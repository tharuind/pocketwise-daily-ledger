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
npm i
npm run dev
```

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
