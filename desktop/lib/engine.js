'use strict';
/**
 * Download engine: wraps the yt-dlp binary. No Electron imports, so it can be
 * tested with plain Node.
 */
const { spawn } = require('node:child_process');

const SUPPORTED_DOMAINS = [
  'youtube.com', 'youtu.be', 'tiktok.com', 'twitter.com', 'x.com',
  'facebook.com', 'fb.watch', 'instagram.com',
];

/** Real hostname check (the web backend used a substring match, which is weaker). */
function isSupportedUrl(raw, extraHosts = []) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  return [...SUPPORTED_DOMAINS, ...extraHosts].some((d) => host === d || host.endsWith('.' + d));
}

/** Turn yt-dlp's JSON into the small structure the UI needs. */
function parseInfo(info) {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const sizeOf = (f) => f.filesize || f.filesize_approx || 0;

  const audioOnly = formats.filter((f) => f.vcodec === 'none' && f.acodec && f.acodec !== 'none');
  const bestAudioSize = audioOnly.reduce((m, f) => Math.max(m, sizeOf(f)), 0);

  const byHeight = new Map();
  for (const f of formats) {
    if (!f.height || f.vcodec === 'none' || f.ext === 'mhtml') continue;
    const needsAudio = !f.acodec || f.acodec === 'none';
    const size = sizeOf(f) ? sizeOf(f) + (needsAudio ? bestAudioSize : 0) : 0;
    const cur = byHeight.get(f.height);
    if (!cur || (f.tbr || 0) > cur.tbr) byHeight.set(f.height, { tbr: f.tbr || 0, size });
  }

  const qualities = [...byHeight.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([height, v]) => ({
      height,
      label: height >= 2160 ? '4K' : `${height}p`,
      sizeBytes: v.size || null,
    }));

  // Direct links often report no height at all: offer one "best" button.
  if (!qualities.length && formats.length) {
    qualities.push({ height: 0, label: 'Best available', sizeBytes: null });
  }

  // TikTok: yt-dlp lists a watermarked "download" format next to clean ones.
  const marked = (f) => /watermark/i.test(f.format_note || '') && !/no[- ]?watermark|without/i.test(f.format_note || '');
  const watermarked = formats.filter((f) => f.vcodec !== 'none' && marked(f));
  const clean = formats.filter((f) => f.vcodec !== 'none' && !marked(f) && f.height);
  const bestClean = clean.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.tbr || 0) - (a.tbr || 0))[0];
  const tiktok = watermarked.length && bestClean
    ? { watermarkedId: watermarked[0].format_id, cleanId: bestClean.format_id }
    : null;

  return {
    title: info.title || 'Untitled video',
    uploader: info.uploader || info.channel || '',
    duration: info.duration || null,
    thumbnail: info.thumbnail || null,
    extractor: info.extractor_key || info.extractor || '',
    qualities,
    tiktok,
    audioAvailable: formats.length > 0,
  };
}

/** Format selector. Prefers H.264 + AAC so the MP4 plays everywhere. */
function buildSelector(height) {
  if (!height) return 'bv*+ba/b';
  const h = Number(height);
  return `bv*[height<=${h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=${h}]+ba/b[height<=${h}]/b`;
}

const ANSI = /\u001b\[[0-9;]*m/g;

function parseProgressLine(line) {
  const m = /^VPPROGRESS\s+([^|]*)\|([^|]*)\|(.*)$/.exec(line.replace(ANSI, '').trim());
  if (!m) return null;
  const percent = parseFloat(m[1]);
  if (Number.isNaN(percent)) return null;
  const clean = (s) => (/^(NA|Unknown.*)$/i.test(s.trim()) ? '' : s.trim());
  return { percent, speed: clean(m[2]), eta: clean(m[3]) };
}

function parseDoneLine(line) {
  const m = /^VPDONE\s+(.+)$/.exec(line.replace(ANSI, '').trim());
  return m ? m[1] : null;
}

function friendlyError(stderr) {
  const s = String(stderr || '');
  const rules = [
    [/Unsupported URL/i, 'This link is not a video page this app can read.'],
    [/Private video|private account|This video is private/i, 'This video is private.'],
    [/Sign in to confirm|confirm you.re not a bot/i, 'YouTube is asking for a sign-in check. Try again later or try a different video.'],
    [/login required|requires? login|Log in|cookies/i, 'This video needs a logged-in account, which this app does not support.'],
    [/not available in your country|geo/i, 'This video is blocked in your country.'],
    [/Video unavailable|has been removed|does not exist|404/i, 'This video is unavailable or was removed.'],
    [/HTTP Error 429|Too Many Requests/i, 'The platform is rate-limiting you. Wait a few minutes and try again.'],
    [/Unable to download|getaddrinfo|Temporary failure|timed out|Network is unreachable/i, 'Network problem. Check your internet connection.'],
    [/ffmpeg|ffprobe/i, 'ffmpeg problem while merging the video. Please reinstall the app.'],
  ];
  for (const [re, msg] of rules) if (re.test(s)) return msg;
  const last = s.trim().split('\n').filter(Boolean).pop();
  return last ? `Download failed: ${last.slice(0, 200)}` : 'Download failed.';
}

function createEngine({ ytdlpPath, ffmpegPath, extraHosts = [], spawnImpl = spawn }) {
  const common = ['--no-warnings', '--no-playlist', '--socket-timeout', '30', '--retries', '3'];

  function validate(url) {
    if (!isSupportedUrl(url, extraHosts)) {
      const e = new Error('Unsupported link. Supported: YouTube, TikTok, X/Twitter, Facebook, Instagram.');
      e.code = 'UNSUPPORTED';
      throw e;
    }
  }

  async function analyze(url, { timeoutMs = 90000 } = {}) {
    validate(url);
    return new Promise((resolve, reject) => {
      const child = spawnImpl(ytdlpPath, [...common, '-J', '--', url], { windowsHide: true });
      const out = [];
      let err = '';
      const timer = setTimeout(() => child.kill(), timeoutMs);
      child.stdout.on('data', (d) => out.push(d));
      child.stderr.on('data', (d) => { err = (err + d).slice(-8000); });
      child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Could not start yt-dlp: ${e.message}`)); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error(friendlyError(err)));
        try { resolve(parseInfo(JSON.parse(Buffer.concat(out).toString('utf8')))); }
        catch { reject(new Error('Could not read video details.')); }
      });
    });
  }

  /**
   * kind: 'video' | 'audio'. formatId overrides the height selector (TikTok).
   * Resolves with { filePath }.
   */
  async function download({ url, kind = 'video', height = 0, formatId = null, destDir, onProgress = () => {}, signal }) {
    validate(url);
    const args = [...common, '--windows-filenames', '--progress', '--newline',
      '--progress-template', 'download:VPPROGRESS %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s',
      '--print', 'after_move:VPDONE %(filepath)s',
      '-P', destDir, '-o', '%(title).120B [%(id)s].%(ext)s'];
    if (ffmpegPath) args.push('--ffmpeg-location', ffmpegPath);
    if (kind === 'audio') args.push('-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0');
    else args.push('-f', formatId || buildSelector(height), '--merge-output-format', 'mp4');
    args.push('--', url);

    return new Promise((resolve, reject) => {
      const child = spawnImpl(ytdlpPath, args, { windowsHide: true, signal });
      let err = '';
      let filePath = null;
      let buf = '';
      const onLine = (line) => {
        const p = parseProgressLine(line);
        if (p) return onProgress(p);
        const d = parseDoneLine(line);
        if (d) filePath = d;
      };
      child.stdout.on('data', (d) => {
        buf += d;
        const lines = buf.split(/\r?\n|\r/);
        buf = lines.pop();
        lines.forEach(onLine);
      });
      child.stderr.on('data', (d) => { err = (err + d).slice(-8000); });
      child.on('error', (e) => {
        if (e.name === 'AbortError' || e.code === 'ABORT_ERR') {
          const c = new Error('Cancelled'); c.code = 'CANCELLED'; return reject(c);
        }
        reject(new Error(`Could not start yt-dlp: ${e.message}`));
      });
      child.on('close', (code) => {
        if (buf) onLine(buf);
        if (signal && signal.aborted) { const c = new Error('Cancelled'); c.code = 'CANCELLED'; return reject(c); }
        if (code !== 0) return reject(new Error(friendlyError(err)));
        resolve({ filePath });
      });
    });
  }

  return { analyze, download };
}

module.exports = {
  SUPPORTED_DOMAINS, isSupportedUrl, parseInfo, buildSelector,
  parseProgressLine, parseDoneLine, friendlyError, createEngine,
};
