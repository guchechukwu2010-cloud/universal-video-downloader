'use strict';
/**
 * Launches the real app, checks the UI wired up, and saves screenshots.
 *   xvfb-run -a npx electron --no-sandbox test/smoke.js <outDir>
 */
const { app } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const out = process.argv[process.argv.length - 1].endsWith('smoke.js') ? os.tmpdir() : process.argv[process.argv.length - 1];
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'vp-smoke-')));
app.commandLine.appendSwitch('no-sandbox');

const problems = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

require('../main.js');

app.on('browser-window-created', (_e, win) => {
  win.webContents.on('console-message', (ev) => { if (ev.level === 'error' || ev.level === 'warning') problems.push(`console: ${ev.message}`); });
  win.webContents.once('did-finish-load', async () => {
    try {
      const ev = (code) => win.webContents.executeJavaScript(code);
      await sleep(1200);

      const state = await ev(`({
        folder: document.getElementById('folderPath').textContent,
        bridge: Object.keys(window.vidpull || {}).sort().join(','),
        nodeLeak: typeof require + '/' + typeof process,
      })`);
      console.log('STATE', JSON.stringify(state));
      if (!state.folder || state.folder === '…') problems.push('folder path never filled in (renderer script did not run?)');
      if (state.nodeLeak !== 'undefined/undefined') problems.push(`renderer can see node: ${state.nodeLeak}`);
      const expected = 'analyze,cancel,chooseFolder,download,info,onProgress,openExternal,showItem';
      if (state.bridge !== expected) problems.push(`bridge should only expose ${expected}, got ${state.bridge}`);

      // Bad link must give a friendly error, not a crash.
      await ev(`document.getElementById('urlInput').value='https://evil.example/?u=youtube.com'; document.getElementById('btnAnalyze').click();`);
      await sleep(600);
      const err = await ev(`document.getElementById('statusMsg').textContent`);
      console.log('BAD LINK ->', err);
      if (!/Unsupported link/.test(err)) problems.push(`bad link message wrong: ${err}`);

      // Fake a result so the quality grid is on screen, then check nothing about payments is visible.
      await ev(`(() => {
        const q = [2160,1440,1080,720,480,360].map(h => ({height:h,label:h>=2160?'4K':h+'p',sizeBytes:h*90000}));
        document.getElementById('vTitle').textContent='Sample video title that is fairly long to test wrapping';
        document.getElementById('vSub').textContent='Some Channel · 4:12';
        document.getElementById('thumb').hidden = true;
        const g = document.getElementById('qualityGrid'); g.textContent='';
        q.forEach(x => { const b=document.createElement('button'); b.className='q'; b.innerHTML='<span class="res">'+x.label+'</span><span class="meta">MP4 · '+(x.sizeBytes/1048576).toFixed(1)+' MB</span>'; g.append(b); });
        document.getElementById('progress').hidden=false; document.getElementById('progFill').style.width='46%'; document.getElementById('progLabel').textContent='46% · 3.2MiB/s · 00:09 left';
        document.getElementById('resultCard').hidden=false;
      })()`);
      await sleep(300);
      const visible = await ev(`document.body.innerText`);
      const bad = visible.match(/\bpro\b|\bpay\w*|token|unlock|upgrade|🔒|wallet|usdt|usdc/i);
      if (bad) problems.push(`payment/Pro wording still visible: "${bad[0]}"`);
      const html = await ev(`document.documentElement.outerHTML`);
      if (/btnUnlock|btnToken|payModal|tokenModal/.test(html)) problems.push('payment UI elements still in the page');
      fs.writeFileSync(path.join(out, 'shot-result.png'), (await win.webContents.capturePage()).toPNG());
    } catch (e) {
      problems.push(`smoke crashed: ${e.message}`);
    }
    console.log(problems.length ? `SMOKE FAIL\n - ${problems.join('\n - ')}` : 'SMOKE OK');
    app.exit(problems.length ? 1 : 0);
  });
});
