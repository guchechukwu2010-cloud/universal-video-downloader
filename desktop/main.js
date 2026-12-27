'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { createEngine } = require('./lib/engine');
const { ensureYtDlp, updateYtDlp, exe } = require('./lib/updater');

let win = null;
let engine = null;
const analyzed = new Map();      // url -> parsed info (main decides format ids, not the UI)
const downloads = new Map();     // id -> AbortController

// ── paths / settings ─────────────────────────────────────────────────────────
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; }
}
function writeSettings(patch) {
  fs.writeFileSync(settingsFile(), JSON.stringify({ ...readSettings(), ...patch }));
}
const downloadDir = () => readSettings().downloadDir || app.getPath('downloads');
const bundledBin = () => (app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(__dirname, 'bin'));

// ── setup ────────────────────────────────────────────────────────────────────
function setup() {
  const ytdlp = ensureYtDlp({ bundledDir: bundledBin(), userDir: path.join(app.getPath('userData'), 'bin') });
  const ffmpeg = path.join(bundledBin(), exe('ffmpeg'));
  engine = createEngine({ ytdlpPath: ytdlp, ffmpegPath: fs.existsSync(ffmpeg) ? ffmpeg : null });
  updateYtDlp(ytdlp).then((msg) => console.log('[yt-dlp update]', msg));
}

function createWindow() {
  win = new BrowserWindow({
    width: 980, height: 760, minWidth: 560, minHeight: 600,
    backgroundColor: '#080b0f',
    title: 'VidPull',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Never let the app window navigate away or open new windows.
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function openExternal(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:') shell.openExternal(u.toString());
  } catch { /* ignore */ }
}

// ── IPC ──────────────────────────────────────────────────────────────────────
const fail = (e) => ({ ok: false, error: e.message || String(e), code: e.code });

ipcMain.handle('app:info', () => ({ version: app.getVersion(), downloadDir: downloadDir() }));

ipcMain.handle('video:analyze', async (_e, url) => {
  try {
    const info = await engine.analyze(url);
    analyzed.set(url, info);
    return { ok: true, info };
  } catch (e) { return fail(e); }
});

ipcMain.handle('video:download', async (_e, { id, url, kind, height }) => {
  try {
    const info = analyzed.get(url);
    if (!info) throw new Error('Please analyze the link again.');
    const isAudio = kind === 'audio';
    // TikTok: always take the clean (no watermark) version when yt-dlp offers one.
    const formatId = !isAudio && info.tiktok ? info.tiktok.cleanId : null;

    const ctl = new AbortController();
    downloads.set(id, ctl);
    const send = (p) => win && !win.isDestroyed() && win.webContents.send('download:progress', { id, ...p });
    try {
      const { filePath } = await engine.download({
        url, kind: isAudio ? 'audio' : 'video', height: Number(height) || 0, formatId,
        destDir: downloadDir(), onProgress: send, signal: ctl.signal,
      });
      return { ok: true, filePath };
    } finally {
      downloads.delete(id);
    }
  } catch (e) { return fail(e); }
});

ipcMain.handle('download:cancel', (_e, id) => {
  const ctl = downloads.get(id);
  if (ctl) ctl.abort();
  return true;
});

ipcMain.handle('folder:choose', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: downloadDir() });
  if (r.canceled || !r.filePaths[0]) return downloadDir();
  writeSettings({ downloadDir: r.filePaths[0] });
  return r.filePaths[0];
});
ipcMain.handle('shell:showItem', (_e, p) => { if (typeof p === 'string' && p) shell.showItemInFolder(p); });
ipcMain.handle('shell:openExternal', (_e, url) => openExternal(url));

// ── lifecycle ────────────────────────────────────────────────────────────────
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    try {
      setup();
    } catch (e) {
      dialog.showErrorBox('VidPull could not start', e.message);
      return app.quit();
    }
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
