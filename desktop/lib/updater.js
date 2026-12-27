'use strict';
/**
 * yt-dlp breaks whenever a site changes, so the app keeps its own writable copy
 * in the user data folder and updates it on every start. The copy inside the
 * installed app is read-only on most systems, so it is only the first-run seed.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);

function ensureYtDlp({ bundledDir, userDir }) {
  fs.mkdirSync(userDir, { recursive: true });
  const target = path.join(userDir, exe('yt-dlp'));
  const bundled = path.join(bundledDir, exe('yt-dlp'));
  if (!fs.existsSync(target)) {
    if (!fs.existsSync(bundled)) throw new Error(`yt-dlp is missing from the app (${bundled}).`);
    fs.copyFileSync(bundled, target);
    fs.chmodSync(target, 0o755);
  }
  return target;
}

/** Fire-and-forget self-update. Resolves with yt-dlp's own output; never rejects. */
function updateYtDlp(ytdlpPath, { timeoutMs = 90000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try { child = spawn(ytdlpPath, ['-U'], { windowsHide: true }); } catch (e) { return resolve(`update skipped: ${e.message}`); }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve(`update skipped: ${e.message}`); });
    child.on('close', () => { clearTimeout(timer); resolve(out.trim().split('\n').pop() || 'done'); });
  });
}

module.exports = { ensureYtDlp, updateYtDlp, exe };
