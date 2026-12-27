'use strict';
/**
 * Puts yt-dlp and ffmpeg for the CURRENT build machine into ./bin.
 * Run this on each OS you build for (the GitHub workflow does that).
 *   node scripts/fetch-binaries.js
 */
const fs = require('node:fs');
const path = require('node:path');

const BIN = path.join(__dirname, '..', 'bin');
const plat = process.platform;
const arch = process.arch;

const ASSETS = {
  win32: 'yt-dlp.exe',
  darwin: 'yt-dlp_macos',                       // universal2 binary
  linux: arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux',
};

async function main() {
  const asset = ASSETS[plat];
  if (!asset) throw new Error(`Unsupported platform: ${plat}`);
  fs.mkdirSync(BIN, { recursive: true });
  const exe = (n) => (plat === 'win32' ? `${n}.exe` : n);

  // yt-dlp
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
  console.log(`Downloading ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`yt-dlp download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1_000_000) throw new Error(`yt-dlp download looks wrong (${buf.length} bytes)`);
  const ytdlpOut = path.join(BIN, exe('yt-dlp'));
  fs.writeFileSync(ytdlpOut, buf);
  fs.chmodSync(ytdlpOut, 0o755);
  console.log(`  -> ${ytdlpOut} (${(buf.length / 1048576).toFixed(1)} MB)`);

  // ffmpeg (npm package downloads the right binary for this machine at install time)
  const ffmpegSrc = require('ffmpeg-static');
  if (!ffmpegSrc || !fs.existsSync(ffmpegSrc)) throw new Error('ffmpeg-static did not provide a binary. Run npm install again.');
  const ffmpegOut = path.join(BIN, exe('ffmpeg'));
  fs.copyFileSync(ffmpegSrc, ffmpegOut);
  fs.chmodSync(ffmpegOut, 0o755);
  console.log(`  -> ${ffmpegOut}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
