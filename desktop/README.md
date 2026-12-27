# VidPull Desktop

A free Electron desktop app. **Everything runs on the user's own computer**: yt-dlp and ffmpeg ship inside the app. There is no server, no account, no payment, and no Pro tier. Every quality (up to 4K where the video has it) is open, and TikTok downloads come without the watermark when TikTok provides a clean version.

```
desktop/
├── main.js            Electron main process (window, downloads, folder choice)
├── preload.js         the only bridge between the page and the system
├── lib/
│   ├── engine.js      yt-dlp wrapper: analyze, download, progress, errors
│   └── updater.js     keeps yt-dlp up to date
├── renderer/          the UI (HTML/CSS/JS, no remote scripts)
├── scripts/fetch-binaries.js
├── test/              unit tests, real-yt-dlp test, UI smoke test
└── build/icon.png
```

The `backend/` and `frontend/` folders (the web version with crypto payments) are separate. The desktop app does not use them.

## Run it locally

Needs Node 22+.

```bash
cd desktop
npm install
npm run fetch-binaries     # downloads yt-dlp + ffmpeg for THIS computer into ./bin
npm start
npm test                   # 10 tests, includes a real download through yt-dlp
```

## Build installers

Installers must be built **on the OS they are for** (the binaries are per-OS). Easiest is GitHub Actions:

1. Push the whole repo to GitHub (the workflow is `.github/workflows/build-desktop.yml`).
2. Actions tab -> **Build desktop app** -> **Run workflow** (or push a tag like `v1.0.0`).
3. Download the artifacts: `.exe` (Windows), `.dmg` (macOS, Apple silicon), `.AppImage` (Linux).

Or on one machine: `npm run dist` (output in `dist/`).

## What to know before you share it

- **Unsigned installers.** Windows shows an "unknown publisher" warning and macOS says the app can't be verified (right-click -> Open). Removing that needs a code-signing certificate (Windows) and an Apple Developer account, $99/year (macOS).
- **Intel Macs.** The GitHub macOS runner builds for Apple silicon. For Intel, add a `macos-13` runner to the workflow matrix.
- **yt-dlp updates itself on each launch** into the user's data folder. Sites change often; if downloads suddenly fail, this is the first thing to check.
- **Licences.** ffmpeg comes from the `ffmpeg-static` package (GPL build). If you give the app to other people, include its license and source offer. yt-dlp is public domain (Unlicense).
- **Legal.** Downloading from YouTube/TikTok/etc. can breach their terms, and copyright applies to what users save. Keep the "personal use" wording in the app, and get a lawyer's view before distributing it widely.
- **TikTok clean-version pick is untested against live TikTok.** The logic is unit-tested on sample data shaped like yt-dlp's output, but TikTok changes often. Try one real TikTok link before sharing.

## Security (already handled)

The page runs sandboxed with context isolation and no Node access; strict CSP with no remote scripts and no network access from the page; links are validated by exact hostname (not substring) and passed to yt-dlp after `--` so they can't be read as options.
