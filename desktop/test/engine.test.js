'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isSupportedUrl, parseInfo, buildSelector, parseProgressLine, parseDoneLine, friendlyError,
} = require('../lib/engine');

test('isSupportedUrl accepts real platform hosts and subdomains', () => {
  for (const u of [
    'https://www.youtube.com/watch?v=abc', 'https://youtu.be/abc', 'https://m.youtube.com/watch?v=1',
    'https://www.tiktok.com/@a/video/1', 'https://vm.tiktok.com/xyz', 'https://x.com/a/status/1',
    'https://twitter.com/a/status/1', 'https://fb.watch/abc', 'https://www.instagram.com/reel/abc/',
  ]) assert.equal(isSupportedUrl(u), true, u);
});

test('isSupportedUrl rejects lookalikes, odd schemes and junk', () => {
  for (const u of [
    'https://evil.com/?u=youtube.com', 'https://youtube.com.evil.com/x', 'https://notyoutube.com/x',
    'file:///etc/passwd', 'javascript:alert(1)', 'ftp://youtube.com/x', 'youtube.com/watch', '', '--exec=calc',
  ]) assert.equal(isSupportedUrl(u), false, u);
});

const youtubeLike = {
  title: 'Demo', uploader: 'Chan', duration: 125, thumbnail: 'https://i.example/t.jpg', extractor_key: 'Youtube',
  formats: [
    { format_id: '140', vcodec: 'none', acodec: 'mp4a', ext: 'm4a', filesize: 2_000_000 },
    { format_id: '18', vcodec: 'avc1', acodec: 'mp4a', ext: 'mp4', height: 360, filesize: 8_000_000, tbr: 500 },
    { format_id: '137', vcodec: 'avc1', acodec: 'none', ext: 'mp4', height: 1080, filesize: 40_000_000, tbr: 4000 },
    { format_id: '248', vcodec: 'vp9', acodec: 'none', ext: 'webm', height: 1080, filesize: 30_000_000, tbr: 2500 },
    { format_id: '313', vcodec: 'vp9', acodec: 'none', ext: 'webm', height: 2160, filesize: 200_000_000, tbr: 15000 },
    { format_id: '136', vcodec: 'avc1', acodec: 'none', ext: 'mp4', height: 720, tbr: 1500 },
    { format_id: 'sb0', vcodec: 'none', acodec: 'none', ext: 'mhtml' },
  ],
};

test('parseInfo builds sorted, de-duplicated qualities', () => {
  const r = parseInfo(youtubeLike);
  assert.deepEqual(r.qualities.map((q) => q.height), [2160, 1080, 720, 360]);
  assert.ok(r.qualities.every((q) => !('isPro' in q)), 'no Pro flags any more');
  assert.equal(r.qualities[0].label, '4K');
  assert.equal(r.title, 'Demo');
  assert.equal(r.tiktok, null);
});

test('parseInfo adds the audio size to video-only streams', () => {
  const q1080 = parseInfo(youtubeLike).qualities.find((q) => q.height === 1080);
  assert.equal(q1080.sizeBytes, 42_000_000);
  const q360 = parseInfo(youtubeLike).qualities.find((q) => q.height === 360);
  assert.equal(q360.sizeBytes, 8_000_000);   // already has audio
});

test('parseInfo handles a direct link with no height information', () => {
  const r = parseInfo({ title: 'x', formats: [{ format_id: '0', ext: 'mp4', vcodec: 'h264', acodec: 'aac' }] });
  assert.deepEqual(r.qualities, [{ height: 0, label: 'Best available', sizeBytes: null }]);
});

test('parseInfo finds the TikTok watermarked and clean formats', () => {
  const r = parseInfo({
    title: 't', extractor_key: 'TikTok',
    formats: [
      { format_id: 'download', format_note: 'Download video, watermarked', vcodec: 'h264', acodec: 'aac', height: 1024 },
      { format_id: 'bytevc1_720p', vcodec: 'h265', acodec: 'aac', height: 1280, tbr: 900 },
      { format_id: 'h264_540p', vcodec: 'h264', acodec: 'aac', height: 960, tbr: 700 },
    ],
  });
  assert.deepEqual(r.tiktok, { watermarkedId: 'download', cleanId: 'bytevc1_720p' });
});

test('buildSelector', () => {
  assert.equal(buildSelector(0), 'bv*+ba/b');
  assert.match(buildSelector(1080), /height<=1080/);
  assert.ok(buildSelector('720; rm -rf').includes('NaN'), 'non-numeric heights never reach the selector as text');
});

test('progress and done line parsing', () => {
  assert.deepEqual(parseProgressLine('VPPROGRESS  42.5%|1.20MiB/s|00:12'), { percent: 42.5, speed: '1.20MiB/s', eta: '00:12' });
  assert.deepEqual(parseProgressLine('VPPROGRESS 100.0%|Unknown B/s|NA'), { percent: 100, speed: '', eta: '' });
  assert.equal(parseProgressLine('[download] something else'), null);
  assert.equal(parseDoneLine('VPDONE /home/u/Videos/a b [id].mp4'), '/home/u/Videos/a b [id].mp4');
  assert.equal(parseDoneLine('nope'), null);
});

test('friendlyError maps common failures to plain language', () => {
  assert.match(friendlyError('ERROR: Private video. Sign in'), /private/i);
  assert.match(friendlyError('ERROR: Unsupported URL: https://x'), /not a video page/i);
  assert.match(friendlyError('HTTP Error 429: Too Many Requests'), /rate-limit/i);
  assert.match(friendlyError('weird thing happened'), /weird thing happened/);
});
