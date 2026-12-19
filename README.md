# CardSmith

Card designer and clan database. A React (Vite) site on GitHub Pages
(https://reigansander-cloud.github.io/cardsmith/), with its data in the
**CardSmith Google Sheet** and uploaded pictures in the **CardSmith uploads**
folder in Google Drive. Pushing to `main` redeploys the site.

The Play Clans tabletop game is set aside on the `play-clans` branch.

## How it fits together

| What | Where |
|---|---|
| The sheet's web app (one page per record type, change log, picture uploads) | `sheet/Code.gs`, `sheet/appsscript.json` |
| Sheet link and key | `src/config.js` |
| Data layer: same `base44.*` calls the screens always used; loads everything once, saves in the background, polls for changes | `src/api/compat.js`, `src/api/base44Client.js` |
| What the old Base44 server functions did | `src/api/serverFunctions.js` |
| Built-in pictures and font | `public/app-assets/` |
| Tests | `npm test` |

No passwords: each browser picks a name from the User page once.

Editing the sheet by hand is fine: the site picks the change up within seconds.
Cells hold plain text; numbers, true/false, lists and objects are JSON, and
text that would read as one of those is in "quotes".

After changing `sheet/Code.gs`: paste it into the sheet's Apps Script editor,
then Deploy > Manage deployments > Edit > New version (keeps the same link).

## Run locally

```sh
npm install
npm run dev
```
