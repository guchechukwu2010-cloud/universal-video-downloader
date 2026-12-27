'use strict';
/**
 * Real end-to-end test: the bundled yt-dlp downloads from a local HTTP server
 * through the same engine the app uses. Skipped if the binaries are not in ./bin
 * (run `npm run fetch-binaries` first).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { createEngine } = require('../lib/engine');

const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n);
const YTDLP = path.join(__dirname, '..', 'bin', exe('yt-dlp'));
const FFMPEG = path.join(__dirname, '..', 'bin', exe('ffmpeg'));
const have = fs.existsSync(YTDLP) && fs.existsSync(FFMPEG);

test('analyze + download + cancel through real yt-dlp', { skip: !have && 'binaries not fetched' }, async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-int-'));
  const sample = path.join(work, 'sample.mp4');
  execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', sample]);

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fs.statSync(sample).size });
    fs.createReadStream(sample).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/sample.mp4`;

  const engine = createEngine({ ytdlpPath: YTDLP, ffmpegPath: FFMPEG, extraHosts: ['127.0.0.1'] });

  // a real platform check still blocks other hosts
  const strict = createEngine({ ytdlpPath: YTDLP, ffmpegPath: FFMPEG });
  await assert.rejects(() => strict.analyze(url), /Unsupported link/);

  const info = await engine.analyze(url);
  assert.ok(info.title);
  assert.ok(info.qualities.length >= 1);

  const progress = [];
  const out = path.join(work, 'out');
  fs.mkdirSync(out);
  const r = await engine.download({ url, kind: 'video', height: info.qualities[0].height, destDir: out, onProgress: (p) => progress.push(p) });
  assert.ok(r.filePath && fs.existsSync(r.filePath), `file reported: ${r.filePath}`);
  assert.ok(fs.statSync(r.filePath).size > 1000);
  assert.ok(path.dirname(r.filePath) === out);
  assert.ok(progress.length > 0, 'progress events were received');
  assert.equal(progress.at(-1).percent, 100);

  // audio extraction through ffmpeg
  const a = await engine.download({ url, kind: 'audio', destDir: out });
  assert.match(a.filePath, /\.mp3$/);
  assert.ok(fs.existsSync(a.filePath));

  // cancel
  const ctl = new AbortController();
  const p = engine.download({ url, kind: 'video', height: 0, destDir: out, signal: ctl.signal });
  ctl.abort();
  await assert.rejects(p, (e) => e.code === 'CANCELLED');
});
