'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const api = window.vidpull;

  let currentUrl = '';
  let currentInfo = null;
  let activeId = null;
  let lastFile = null;

  // ── helpers ────────────────────────────────────────────────────────────────
  function show(el, text, kind = 'error') {
    el.textContent = text;
    el.className = `status ${kind}`;
    el.hidden = false;
  }
  const hide = (el) => { el.hidden = true; };
  function fmtSize(b) { return b ? `${(b / 1048576).toFixed(b > 1e9 ? 0 : 1)} MB` : ''; }
  function fmtDuration(s) {
    if (!s) return '';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
    return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(sec).padStart(2, '0')}`;
  }
  function setBusy(busy) {
    $('btnAnalyze').disabled = busy;
    document.querySelector('#btnAnalyze .spin').hidden = !busy;
    document.querySelector('#btnAnalyze .label').textContent = busy ? 'Analyzing…' : 'Analyze';
  }

  // ── analyze ────────────────────────────────────────────────────────────────
  async function analyze() {
    const url = $('urlInput').value.trim();
    if (!url) return show($('statusMsg'), 'Paste a video link first.');
    hide($('statusMsg')); hide($('doneBox'));
    setBusy(true);
    const r = await api.analyze(url);
    setBusy(false);
    if (!r.ok) { $('resultCard').hidden = true; return show($('statusMsg'), r.error); }
    currentUrl = url;
    currentInfo = r.info;
    renderResult();
  }

  function renderResult() {
    const i = currentInfo;
    $('vTitle').textContent = i.title;
    $('vSub').textContent = [i.uploader, fmtDuration(i.duration)].filter(Boolean).join(' · ');
    const t = $('thumb');
    if (i.thumbnail) { t.src = i.thumbnail; t.hidden = false; } else { t.hidden = true; }
    $('btnMp3').disabled = !i.audioAvailable;

    const grid = $('qualityGrid');
    grid.textContent = '';
    for (const q of i.qualities) {
      const b = document.createElement('button');
      b.className = 'q';
      const res = document.createElement('span'); res.className = 'res'; res.textContent = q.label;
      const meta = document.createElement('span'); meta.className = 'meta'; meta.textContent = ['MP4', fmtSize(q.sizeBytes)].filter(Boolean).join(' · ');
      b.append(res, meta);
      b.addEventListener('click', () => start({ kind: 'video', height: q.height }));
      grid.append(b);
    }
    $('resultCard').hidden = false;
  }

  // ── download ───────────────────────────────────────────────────────────────
  async function start({ kind, height }) {
    if (activeId) return;
    activeId = `d${Date.now()}`;
    hide($('statusMsg')); hide($('doneBox'));
    $('progress').hidden = false;
    $('progFill').style.width = '0%';
    $('progLabel').textContent = 'Starting…';
    document.querySelectorAll('.q').forEach((b) => (b.disabled = true));

    const r = await api.download({ id: activeId, url: currentUrl, kind, height });
    activeId = null;
    $('progress').hidden = true;
    document.querySelectorAll('.q').forEach((b) => (b.disabled = false));
    $('btnMp3').disabled = !currentInfo.audioAvailable;

    if (r.ok) {
      lastFile = r.filePath;
      $('doneText').textContent = '✅ Saved.';
      $('doneBox').hidden = false;
      return;
    }
    if (r.code === 'CANCELLED') return;
    show($('statusMsg'), r.error);
  }

  api.onProgress((p) => {
    if (p.id !== activeId) return;
    $('progFill').style.width = `${Math.min(100, p.percent)}%`;
    const bits = [`${p.percent.toFixed(0)}%`, p.speed, p.eta && `${p.eta} left`].filter(Boolean);
    $('progLabel').textContent = p.percent >= 100 ? 'Finishing…' : bits.join(' · ');
  });

  // ── buttons ────────────────────────────────────────────────────────────────
  $('btnAnalyze').addEventListener('click', analyze);
  $('urlInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') analyze(); });
  $('btnMp3').addEventListener('click', () => start({ kind: 'audio', height: 0 }));
  $('btnCancel').addEventListener('click', () => { if (activeId) api.cancel(activeId); });
  $('btnShow').addEventListener('click', () => lastFile && api.showItem(lastFile));
  $('btnFolder').addEventListener('click', async () => { $('folderPath').textContent = await api.chooseFolder(); });

  // ── init ───────────────────────────────────────────────────────────────────
  (async () => {
    const info = await api.info();
    $('folderPath').textContent = info.downloadDir;
    $('ver').textContent = `v${info.version}`;
  })();
})();
