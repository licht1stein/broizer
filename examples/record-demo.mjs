#!/usr/bin/env node
// Record a crisp 1080p demo video of broizer in action using the REAL daemon,
// REAL page overlay (client/t.js), and a REAL MCP agent driving the browser.
// Styled in myke.blog's Swiss editorial aesthetic (warm paper #faf9f6 / #fff,
// electric blue #0000ff, crisp hairlines, PP Supply Sans + Inter + FiraCode).
//
// Usage: node examples/record-demo.mjs [output.mp4] [--pass-key elevenlabs/api/tts-key] [--audio-cache dir]
// Default output: docs/demo.mp4
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startDaemon } from '../src/daemon.js';
import { browserPath } from '../src/browser/session.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const argv = process.argv.slice(2);
const flagVal = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v || null;
};
const PASS_KEY = flagVal('--pass-key');
const VOICE_ID = flagVal('--voice-id') || 'XB0fDUnXU5powFXDhCwa'; // Charlotte (silky, warm, seductive)
const AUDIO_CACHE = flagVal('--audio-cache');
const OUT = path.resolve(argv[0] || path.join(ROOT, 'docs', 'demo.mp4'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Load myke.blog's bundled fonts when available on this machine (graceful fallback otherwise).
const MYKE_FONTS_DIR = path.resolve(ROOT, '..', 'myke.blog', 'assets', 'fonts');
function fontFaceCss() {
  const specs = [
    ['PPSupply', 'PPSupplySans-Regular.otf', 'opentype', 'font/otf'],
    ['Inter', 'Inter-VariableFont_opsz,wght.ttf', 'truetype', 'font/ttf'],
    ['FiraCode', 'FiraCode-VF.ttf', 'truetype', 'font/ttf'],
  ];
  const rules = [];
  for (const [family, file, fmt, mime] of specs) {
    const full = path.join(MYKE_FONTS_DIR, file);
    if (!fs.existsSync(full)) continue;
    const b64 = fs.readFileSync(full).toString('base64');
    rules.push(`@font-face { font-family: '${family}'; src: url('data:${mime};base64,${b64}') format('${fmt}'); }`);
  }
  return rules.join('\n');
}

function resolveElevenLabsKey() {
  if (process.env.ELEVENLABS_API_KEY) return process.env.ELEVENLABS_API_KEY.trim();
  if (!PASS_KEY) return null;
  return execFileSync('pass', [PASS_KEY], { encoding: 'utf8' }).split('\n')[0].trim();
}

async function elevenTts(apiKey, text, outFile) {
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      text,
      model_id: 'eleven_multilingual_v2',
      voice_settings: { stability: 0.38, similarity_boost: 0.78, style: 0.45, use_speaker_boost: true },
    }),
  });
  if (!res.ok) throw new Error(`ElevenLabs TTS failed (${res.status}): ${await res.text()}`);
  fs.writeFileSync(outFile, Buffer.from(await res.arrayBuffer()));
}

async function elevenMusic(apiKey, prompt, lengthMs, outFile) {
  const res = await fetch('https://api.elevenlabs.io/v1/music', {
    method: 'POST',
    headers: { 'xi-api-key': apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt, music_length_ms: lengthMs }),
  });
  if (!res.ok) throw new Error(`ElevenLabs Music failed (${res.status}): ${await res.text()}`);
  fs.writeFileSync(outFile, Buffer.from(await res.arrayBuffer()));
}

function mediaDuration(file) {
  return Number(execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file,
  ], { encoding: 'utf8' }).trim());
}

const DEMO_HTML = (daemonBase, fontsCss) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Acme — Workspace &amp; Billing</title>
  <script src="${daemonBase}/t.js" data-broizer></script>
  <style>
    ${fontsCss}
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font: 400 15px/1.55 'Inter', ui-sans-serif, system-ui, -apple-system, sans-serif;
      background: #ffffff;
      color: #1a1a1a;
      -webkit-font-smoothing: antialiased;
    }
    /* Signature myke.blog left accent rail */
    .accent-rail {
      position: fixed; left: 0; top: 0; bottom: 0; width: 10px;
      background: #0000ff; z-index: 10; pointer-events: none;
    }
    /* Editorial chapter strip across the top */
    #__demo-cap {
      position: fixed; top: 0; left: 10px; right: 0; height: 42px;
      z-index: 2147483640; pointer-events: none;
      display: flex; align-items: center; justify-content: space-between;
      padding: 0 36px;
      background: #faf9f6;
      border-bottom: 1px solid #d8d6d0;
      opacity: 0; transition: opacity .25s ease;
    }
    #__demo-cap.show { opacity: 1; }
    #__demo-cap .left { display: flex; align-items: center; gap: 12px; }
    #__demo-cap .step {
      font-family: 'PPSupply', sans-serif;
      font-size: 12px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase;
      color: #0000ff;
    }
    #__demo-cap .sep { color: #c7c5be; }
    #__demo-cap .txt { font-size: 13.5px; color: #222222; font-weight: 450; }
    #__demo-cap .tag {
      font-family: 'PPSupply', sans-serif;
      font-size: 11.5px; letter-spacing: .06em; text-transform: uppercase;
      color: #666666;
    }

    /* Top site nav modeled on myke.blog */
    .site-nav {
      max-width: 900px;
      margin: 0 auto;
      padding: 62px 32px 18px;
      display: flex; align-items: center; justify-content: space-between;
      border-bottom: 1px solid #e5e4df;
    }
    .site-brand {
      font-family: 'PPSupply', sans-serif;
      font-size: 17px; letter-spacing: .04em; text-transform: uppercase;
      color: #151515; text-decoration: none;
    }
    .nav-links {
      display: flex; align-items: center; gap: 6px;
      font-family: 'PPSupply', sans-serif; font-size: 12.5px; letter-spacing: .04em; text-transform: uppercase;
    }
    .nav-links span.active { color: #0000ff; }
    .nav-links span.item { color: #666666; }
    .nav-links span.div { color: #cccccc; padding: 0 4px; }

    /* Centered Swiss editorial content */
    .wrap {
      max-width: 900px;
      margin: 0 auto;
      padding: 26px 32px 72px;
    }
    .kicker {
      font-family: 'PPSupply', sans-serif;
      font-size: 12px; letter-spacing: .08em; text-transform: uppercase;
      color: #0000ff; margin-bottom: 4px;
    }
    h1 {
      margin: 0;
      font-family: 'PPSupply', sans-serif;
      font-weight: 400; font-size: 34px; line-height: 1.15; color: #151515;
    }
    .sub { margin: 6px 0 24px; color: #666666; font-size: 14.5px; }

    .section {
      padding: 20px 0 22px;
      border-top: 1px solid #d8d6d0;
    }
    .section h2 {
      margin: 0 0 14px;
      font-family: 'PPSupply', sans-serif;
      font-weight: 400; font-size: 19px; line-height: 1.25; color: #151515;
    }
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
    label {
      display: block;
      font-family: 'PPSupply', sans-serif;
      font-size: 12px; letter-spacing: .04em; text-transform: uppercase;
      color: #555555;
    }
    input[type="text"] {
      display: block; width: 100%; margin-top: 6px;
      padding: 9px 12px; border-radius: 4px;
      border: 1px solid #c9c7c0; background: #ffffff;
      font: 400 15px/1.4 'Inter', sans-serif; color: #151515;
      transition: border-color .15s;
    }
    input[type="text"]:focus { outline: none; border-color: #0000ff; }
    .actions { display: flex; align-items: center; gap: 12px; margin-top: 16px; }
    button.btn {
      font-family: 'PPSupply', sans-serif;
      font-size: 13.5px; letter-spacing: .03em;
      padding: 9px 16px; border-radius: 4px;
      border: 1px solid #1a1a1a; background: #ffffff; color: #1a1a1a;
      cursor: pointer;
      transition: width .4s ease, padding .3s ease, background .15s;
    }
    /* Intentional bug #1: Save button is clipped */
    button.save {
      width: 78px;
      padding: 9px 10px;
      overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
      background: #0000ff; border-color: #0000ff; color: #ffffff;
    }
    button.save.fixed {
      width: 142px;
      padding: 9px 18px;
    }
    .saved-banner {
      display: none;
      margin-left: 6px;
      padding: 6px 12px;
      border-left: 3px solid #0000ff;
      background: #faf9f6;
      color: #151515;
      font-size: 13.5px;
    }
    .saved-banner.show { display: inline-flex; align-items: center; gap: 6px; }
    .saved-banner .ok { color: #0000ff; font-weight: 700; }

    .plans { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
    .plan {
      position: relative;
      border: 1px solid #d8d6d0;
      border-radius: 4px;
      padding: 18px 20px;
      background: #ffffff;
      transition: border-color .35s ease, background .35s ease;
    }
    .plan.pro.featured {
      border: 2px solid #0000ff;
      background: #faf9f6;
    }
    .plan .badge {
      display: none;
      position: absolute; top: 14px; right: 16px;
      padding: 3px 9px; border-radius: 3px;
      background: #0000ff; color: #ffffff;
      font-family: 'PPSupply', sans-serif;
      font-size: 11px; letter-spacing: .06em; text-transform: uppercase;
    }
    .plan.pro.featured .badge { display: inline-block; animation: badgein .3s ease; }
    @keyframes badgein { from { opacity: 0; transform: translateY(-3px); } to { opacity: 1; transform: none; } }
    .plan h3 {
      margin: 0 0 4px;
      font-family: 'PPSupply', sans-serif;
      font-weight: 400; font-size: 17px; color: #151515;
    }
    .price {
      font-family: 'PPSupply', sans-serif;
      font-size: 26px; color: #151515; margin: 4px 0 8px;
    }
    .price span { font-family: 'Inter', sans-serif; font-size: 13px; color: #666666; }
    .plan ul { margin: 0; padding-left: 18px; color: #444444; font-size: 13.5px; }
    .plan li { margin: 3px 0; }

    /* Demo-only human cursor (sharp black pointer, white outline) */
    #__demo-cur {
      position: fixed; left: 0; top: 0;
      z-index: 2147483647; pointer-events: none;
      transform: translate(-100px, -100px);
      filter: drop-shadow(0 2px 3px rgba(0,0,0,.28));
      transition: opacity .2s ease;
    }
    #__demo-ring {
      position: fixed; left: 0; top: 0; width: 22px; height: 22px;
      margin: -11px 0 0 -11px; border-radius: 50%;
      border: 2px solid #0000ff; background: rgba(0,0,255,.10);
      z-index: 2147483646; pointer-events: none; opacity: 0;
    }
    @keyframes hclick { 0% { transform: scale(.4); opacity: .9; } 100% { transform: scale(1.9); opacity: 0; } }
    #__demo-ring.pop { animation: hclick .36s ease-out forwards; }
  </style>
</head>
<body>
  <div class="accent-rail"></div>
  <div id="__demo-cap">
    <div class="left"><span class="step"></span><span class="sep">/</span><span class="txt"></span></div>
    <span class="tag">broizer live demo</span>
  </div>
  <div id="__demo-ring"></div>
  <div id="__demo-cur">
    <svg width="22" height="22" viewBox="0 0 24 24">
      <path d="M4 2.5l14.5 9.2-6.2 1.3-3.1 6.2z" fill="#151515" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>
    </svg>
  </div>

  <nav class="site-nav">
    <span class="site-brand">ACME STUDIO</span>
    <div class="nav-links">
      <span class="active">WORKSPACE</span>
      <span class="div">|</span>
      <span class="item">TEAM</span>
      <span class="div">|</span>
      <span class="item">API</span>
    </div>
  </nav>

  <main class="wrap">
    <div class="kicker">SETTINGS</div>
    <h1>Workspace &amp; Billing</h1>
    <p class="sub">Manage your workspace profile and subscription plan.</p>

    <section class="section">
      <h2>Account settings</h2>
      <div class="grid2">
        <label>Display name
          <input type="text" name="display_name" value="Ada">
        </label>
        <label>Workspace URL
          <input type="text" name="workspace_url" value="acme.studio/team">
        </label>
      </div>
      <div class="actions">
        <button class="btn save" data-testid="save">Save changes</button>
        <button class="btn" data-testid="cancel">Cancel</button>
        <div class="saved-banner" id="saved-banner"><span class="ok">✓</span><span>Saved — Display name updated to <b id="saved-name"></b>.</span></div>
      </div>
    </section>

    <section class="section">
      <h2>Subscription plan</h2>
      <div class="plans">
        <div class="plan starter" data-testid="plan-starter">
          <h3>Starter</h3>
          <div class="price">$0 <span>/ month</span></div>
          <ul>
            <li>Up to 3 projects</li>
            <li>Community support</li>
          </ul>
        </div>
        <div class="plan pro" data-testid="plan-pro">
          <span class="badge">Most popular</span>
          <h3>Pro</h3>
          <div class="price">$29 <span>/ month</span></div>
          <ul>
            <li>Unlimited projects &amp; team seats</li>
            <li>Priority support &amp; audit logs</li>
          </ul>
        </div>
      </div>
    </section>
  </main>

  <script>
    const saveBtn = document.querySelector('[data-testid="save"]');
    const nameInput = document.querySelector('input[name="display_name"]');
    const banner = document.getElementById('saved-banner');
    const savedName = document.getElementById('saved-name');
    saveBtn.addEventListener('click', () => {
      savedName.textContent = nameInput.value || 'Ada';
      banner.classList.add('show');
    });
    window.__demo = {
      caption(step, txt) {
        const c = document.getElementById('__demo-cap');
        if (!txt) { c.classList.remove('show'); return; }
        c.querySelector('.step').textContent = step;
        c.querySelector('.txt').textContent = txt;
        c.classList.add('show');
      },
      cursor(x, y, show = true) {
        const el = document.getElementById('__demo-cur');
        el.style.opacity = show ? '1' : '0';
        el.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
      },
      pulse(x, y) {
        const r = document.getElementById('__demo-ring');
        r.style.left = Math.round(x) + 'px';
        r.style.top = Math.round(y) + 'px';
        r.classList.remove('pop');
        void r.offsetWidth;
        r.classList.add('pop');
      },
      applyFix1() {
        document.querySelector('[data-testid="save"]').classList.add('fixed');
      },
      applyFix2() {
        document.querySelector('[data-testid="plan-pro"]').classList.add('featured');
      },
    };
  </script>
</body>
</html>`;

// Title & Outro cards modeled directly on myke.blog/lib/social.js (warm paper #faf9f6,
// 16px #0000ff left bar, PP Supply Sans headings, #d8d6d0 hairline — NO photo).
const TITLE_CARD_HTML = (fontsCss) => `<!doctype html>
<html><head><meta charset="utf-8"><style>
  ${fontsCss}
  * { box-sizing: border-box; }
  body {
    margin: 0; width: 1280px; height: 720px; overflow: hidden;
    position: relative;
    background: #faf9f6;
    color: #151515;
    font-family: 'Inter', ui-sans-serif, system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .rail { position: absolute; left: 0; top: 0; bottom: 0; width: 16px; background: #0000ff; }
  .inner {
    position: absolute; inset: 0;
    padding: 78px 92px 62px 98px;
    display: flex; flex-direction: column;
  }
  .cat {
    font-family: 'PPSupply', sans-serif;
    font-size: 22px; letter-spacing: .08em; text-transform: uppercase;
    color: #0000ff;
  }
  .mid { margin: auto 0; }
  h1 {
    margin: 0;
    font-family: 'PPSupply', sans-serif;
    font-weight: 400; font-size: 96px; line-height: 1.04; letter-spacing: -0.02em;
    color: #151515;
  }
  p {
    margin: 22px 0 0; max-width: 780px;
    font-size: 25px; line-height: 1.45; color: #3a3a3a; font-weight: 400;
  }
  .rule { height: 1px; background: #d8d6d0; margin-bottom: 28px; }
  .foot {
    display: flex; align-items: baseline; justify-content: space-between;
    font-family: 'PPSupply', sans-serif; font-size: 21px;
  }
  .foot .agents { color: #333333; letter-spacing: .01em; }
  .foot .url { color: #0000ff; }
</style></head><body>
  <div class="rail"></div>
  <div class="inner">
    <div class="cat">LIVE DEMO</div>
    <div class="mid">
      <h1>broizer</h1>
      <p>Leave Figma-style comments on your running web app. Your coding agents wake up live, reply in-thread, and drive the browser.</p>
    </div>
    <div class="rule"></div>
    <div class="foot">
      <span class="agents">Claude Code · opencode · Codex · pi · Antigravity</span>
      <span class="url">broizer v0.3</span>
    </div>
  </div>
</body></html>`;

const BENCH_CARD_HTML = (fontsCss) => `<!doctype html>
<html><head><meta charset="utf-8"><style>
  ${fontsCss}
  * { box-sizing: border-box; }
  body {
    margin: 0; width: 1280px; height: 720px; overflow: hidden;
    position: relative;
    background: #faf9f6;
    color: #151515;
    font-family: 'Inter', ui-sans-serif, system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .rail { position: absolute; left: 0; top: 0; bottom: 0; width: 16px; background: #0000ff; }
  .inner {
    position: absolute; inset: 0;
    padding: 58px 92px 54px 98px;
    display: flex; flex-direction: column;
  }
  .cat {
    font-family: 'PPSupply', sans-serif;
    font-size: 20px; letter-spacing: .08em; text-transform: uppercase;
    color: #0000ff;
  }
  h1 {
    margin: 14px 0 6px;
    font-family: 'PPSupply', sans-serif;
    font-weight: 400; font-size: 54px; line-height: 1.08; letter-spacing: -0.02em;
    color: #151515;
  }
  .sub {
    margin: 0 0 30px; font-size: 19px; line-height: 1.4; color: #4a4a4a; max-width: 920px;
  }
  .grid {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: 36px;
    margin: auto 0;
    padding: 26px 0;
    border-top: 1px solid #d8d6d0;
    border-bottom: 1px solid #d8d6d0;
  }
  .metric-k {
    font-family: 'PPSupply', sans-serif;
    font-size: 15px; letter-spacing: .06em; text-transform: uppercase;
    color: #0000ff; margin-bottom: 4px;
  }
  .metric-big {
    font-family: 'PPSupply', sans-serif;
    font-size: 36px; line-height: 1.1; color: #151515; margin-bottom: 18px;
  }
  .metric-big span { font-family: 'Inter', sans-serif; font-size: 16px; color: #666666; font-weight: 400; }
  .row { margin-bottom: 12px; }
  .row:last-child { margin-bottom: 0; }
  .row-h {
    display: flex; justify-content: space-between; align-items: baseline;
    font-size: 14px; margin-bottom: 5px;
  }
  .row.ours .name { font-family: 'PPSupply', sans-serif; color: #151515; font-size: 15px; }
  .row.ours .val { font-family: 'FiraCode', monospace; color: #0000ff; font-weight: 600; font-size: 15px; }
  .row.other .name { color: #666666; }
  .row.other .val { font-family: 'FiraCode', monospace; color: #666666; font-size: 13.5px; }
  .track { height: 10px; background: #eae8e1; border-radius: 2px; overflow: hidden; }
  .bar { height: 100%; border-radius: 2px; }
  .row.ours .bar { background: #0000ff; }
  .row.other .bar { background: #bdbab0; }
  .foot {
    margin-top: 24px;
    display: flex; align-items: baseline; justify-content: space-between;
    font-family: 'PPSupply', sans-serif; font-size: 19px;
  }
  .foot .meta { color: #555555; }
  .foot .url { color: #0000ff; }
</style></head><body>
  <div class="rail"></div>
  <div class="inner">
    <div class="cat">EFFICIENCY · 8 REAL BROWSER TASKS</div>
    <h1>Half the calls. A third of the tokens.</h1>
    <p class="sub">One unified browser tool returns the settled diff after every action, targets elements by text or label, and budgets huge pages — skipping extra snapshot round trips.</p>
    <div class="grid">
      <div class="col">
        <div class="metric-k">Tool calls</div>
        <div class="metric-big">24 <span>vs 47</span></div>
        <div class="row ours">
          <div class="row-h"><span class="name">broizer</span><span class="val">24</span></div>
          <div class="track"><div class="bar" style="width: 51%"></div></div>
        </div>
        <div class="row other">
          <div class="row-h"><span class="name">Chrome DevTools MCP</span><span class="val">44</span></div>
          <div class="track"><div class="bar" style="width: 94%"></div></div>
        </div>
        <div class="row other">
          <div class="row-h"><span class="name">Playwright MCP</span><span class="val">47</span></div>
          <div class="track"><div class="bar" style="width: 100%"></div></div>
        </div>
      </div>
      <div class="col">
        <div class="metric-k">Response tokens</div>
        <div class="metric-big">7.6k <span>vs 26.7k</span></div>
        <div class="row ours">
          <div class="row-h"><span class="name">broizer</span><span class="val">~7.6k</span></div>
          <div class="track"><div class="bar" style="width: 28%"></div></div>
        </div>
        <div class="row other">
          <div class="row-h"><span class="name">Chrome DevTools MCP</span><span class="val">~17.8k</span></div>
          <div class="track"><div class="bar" style="width: 67%"></div></div>
        </div>
        <div class="row other">
          <div class="row-h"><span class="name">Playwright MCP</span><span class="val">~26.7k</span></div>
          <div class="track"><div class="bar" style="width: 100%"></div></div>
        </div>
      </div>
      <div class="col">
        <div class="metric-k">Tool schema</div>
        <div class="metric-big">10k <span>vs 30k chars</span></div>
        <div class="row ours">
          <div class="row-h"><span class="name">broizer</span><span class="val">10k</span></div>
          <div class="track"><div class="bar" style="width: 34%"></div></div>
        </div>
        <div class="row other">
          <div class="row-h"><span class="name">Playwright MCP</span><span class="val">21k</span></div>
          <div class="track"><div class="bar" style="width: 71%"></div></div>
        </div>
        <div class="row other">
          <div class="row-h"><span class="name">Chrome DevTools MCP</span><span class="val">30k</span></div>
          <div class="track"><div class="bar" style="width: 100%"></div></div>
        </div>
      </div>
    </div>
    <div class="foot">
      <span class="meta">24/24 tasks passed · medians of 3 runs · bench/run.mjs</span>
      <span class="url">docs/benchmarks.md</span>
    </div>
  </div>
</body></html>`;

const OUTRO_CARD_HTML = (fontsCss) => `<!doctype html>
<html><head><meta charset="utf-8"><style>
  ${fontsCss}
  * { box-sizing: border-box; }
  body {
    margin: 0; width: 1280px; height: 720px; overflow: hidden;
    position: relative;
    background: #faf9f6;
    color: #151515;
    font-family: 'Inter', ui-sans-serif, system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .rail { position: absolute; left: 0; top: 0; bottom: 0; width: 16px; background: #0000ff; }
  .inner {
    position: absolute; inset: 0;
    padding: 78px 92px 62px 98px;
    display: flex; flex-direction: column;
  }
  .cat {
    font-family: 'PPSupply', sans-serif;
    font-size: 22px; letter-spacing: .08em; text-transform: uppercase;
    color: #0000ff;
  }
  .mid { margin: auto 0; }
  h1 {
    margin: 0;
    font-family: 'PPSupply', sans-serif;
    font-weight: 400; font-size: 62px; line-height: 1.12; letter-spacing: -0.015em;
    color: #151515;
  }
  .cmd {
    display: inline-block; margin-top: 30px;
    padding: 18px 26px; border-radius: 4px;
    background: #efeee9; border: 1px solid #d8d6d0;
    font: 500 22px/1.55 'FiraCode', ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #151515;
  }
  .cmd .p { color: #0000ff; user-select: none; }
  .rule { height: 1px; background: #d8d6d0; margin-bottom: 28px; }
  .foot {
    display: flex; align-items: baseline; justify-content: space-between;
    font-family: 'PPSupply', sans-serif; font-size: 21px;
  }
  .foot .agents { color: #333333; }
  .foot .url { color: #0000ff; }
</style></head><body>
  <div class="rail"></div>
  <div class="inner">
    <div class="cat">GET STARTED</div>
    <div class="mid">
      <h1>Start collaborating with<br>your coding agents.</h1>
      <div class="cmd"><span class="p">$ </span>brew install licht1stein/tap/broizer<br><span class="p">$ </span>broizer setup &amp;&amp; broizer extension</div>
    </div>
    <div class="rule"></div>
    <div class="foot">
      <span class="agents">Claude Code · opencode · Codex · pi · Antigravity</span>
      <span class="url">github.com/licht1stein/broizer</span>
    </div>
  </div>
</body></html>`;

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'broizer-video-'));
  const framesDir = path.join(work, 'frames');
  fs.mkdirSync(framesDir, { recursive: true });
  const projDir = path.join(work, 'acme-studio');
  fs.mkdirSync(path.join(projDir, '.git'), { recursive: true });
  const daemonHome = path.join(work, 'home');
  const fontsCss = fontFaceCss();

  let d, appServer, browser, client;
  try {
    const apiKey = resolveElevenLabsKey();
    const audioDir = AUDIO_CACHE ? path.resolve(AUDIO_CACHE) : path.join(work, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });

    const VO_SCRIPT = {
      intro: "Meet Broizer. Leave Figma-style comments right on your running web app... and watch your coding agents come alive.",
      comment: "Press C, click anything that feels off, and drop as many notes as you want. One click on Send pushes them all together — zero copy-pasting, zero polling.",
      coworker: "Your agent wakes up immediately — spotlighting the exact element it's working on, typing back live like a real co-worker, and fixing the clipped Save button right before your eyes.",
      thread: "Need to clarify something? Just reply right inside the thread. Your answer wakes the agent instantly — and the new Pro card highlight drops straight in.",
      drive: "Ready to hand over the wheel? Flip on Let agents drive, and watch it type and click your live tab at a smooth, natural rhythm.",
      clean_short: "When you're done, clear completed comments in one click — or let Broizer tidy them up automatically.",
      bench: "And driving the browser through Broizer is way more efficient — half the tool calls, a third of the tokens, and a third of the schema overhead compared to Playwright or Chrome DevTools MCP.",
      outro: "Claude Code, OpenCode, Codex, Pi, and Antigravity — all working right beside you. Install it in seconds with Homebrew.",
    };
    const vo = {};
    let musicFile = null;
    if (apiKey) {
      console.error('Generating ElevenLabs voiceover (Charlotte) + studio background music...');
      musicFile = path.join(audioDir, 'music_85s.mp3');
      const musicPromise = fs.existsSync(musicFile)
        ? Promise.resolve()
        : elevenMusic(
            apiKey,
            'Sleek late-night chill electronic lounge instrumental, warm deep synth bass, soft Rhodes chords, subtle crisp groove, minimal atmospheric modern tech product showcase, no vocals',
            85000,
            musicFile
          );
      for (const [k, txt] of Object.entries(VO_SCRIPT)) {
        const f = path.join(audioDir, `vo_${k}.mp3`);
        if (!fs.existsSync(f)) await elevenTts(apiKey, txt, f);
        vo[k] = { file: f, dur: mediaDuration(f) };
      }
      await musicPromise;
      for (const [k, v] of Object.entries(vo)) console.error(`  VO ${k}: ${v.dur.toFixed(2)}s`);
      console.error(`  Music: ${mediaDuration(musicFile).toFixed(2)}s`);
    }

    // 1. Start isolated demo app server + broizer daemon.
    let daemonBase = '';
    appServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(DEMO_HTML(daemonBase, fontsCss));
    });
    await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
    const appPort = appServer.address().port;
    const appOrigin = `http://localhost:${appPort}`;
    fs.writeFileSync(path.join(projDir, '.broizer.json'), JSON.stringify({ name: 'acme', origins: [appOrigin] }));

    d = await startDaemon({
      home: daemonHome,
      port: 0,
      socket: path.join(daemonHome, 'agent.sock'),
      secret: 'demo-secret-123456',
      log: () => {},
      cwdForPort: () => null,
      retentionDays: 0,
      wakeClient: () => Promise.resolve({ ok: false, why: 'demo' }),
    });
    daemonBase = d.base;

    // 2. Connect a real MCP agent (`opencode@acme`).
    client = new Client({ name: 'opencode', version: '2.4.5' });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [CLI, 'mcp', '--agent', 'opencode@acme'],
      cwd: projDir,
      env: { ...process.env, BROIZER_HOME: daemonHome, BROIZER_PORT: String(d.port), BROIZER_SOCKET: d.socket, BROIZER_NO_CLIENT_WAKE: '1' },
      stderr: 'ignore',
    }));
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      const text = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      if (r.isError) throw new Error(`${name}: ${text}`);
      try { return JSON.parse(text); } catch { return text; }
    };

    // 3. Launch Chromium at exact 1080p (1280x720 @ 1.5x).
    const executablePath = await browserPath();
    browser = await chromium.launch({
      executablePath: executablePath || undefined,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1.5'],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });

    // Render crisp myke.blog-styled title, benchmark, & outro cards first.
    const cardPage = await context.newPage();
    await cardPage.setContent(TITLE_CARD_HTML(fontsCss), { waitUntil: 'networkidle' });
    await cardPage.evaluate(() => document.fonts.ready);
    const titlePng = path.join(work, 'title.png');
    await cardPage.screenshot({ path: titlePng });
    await cardPage.setContent(BENCH_CARD_HTML(fontsCss), { waitUntil: 'networkidle' });
    await cardPage.evaluate(() => document.fonts.ready);
    const benchPng = path.join(work, 'bench.png');
    await cardPage.screenshot({ path: benchPng });
    await cardPage.setContent(OUTRO_CARD_HTML(fontsCss), { waitUntil: 'networkidle' });
    await cardPage.evaluate(() => document.fonts.ready);
    const outroPng = path.join(work, 'outro.png');
    await cardPage.screenshot({ path: outroPng });
    await cardPage.close();

    // 4. Open demo app page and verify broizer overlay + agent presence.
    const page = await context.newPage();
    await page.goto(appOrigin, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => Boolean(window.__broizer && window.__broizer.ui));
    await page.evaluate(() => {
      if (window.__broizer.ui.isCollapsed()) window.__broizer.ui.collapse(false);
    });
    await sleep(600);

    // Human cursor helpers.
    let curX = 640, curY = 360;
    const setCap = (step, txt) => page.evaluate(([s, t]) => window.__demo.caption(s, t), [step, txt]);
    const moveTo = async (tx, ty, ms = 420) => {
      const steps = Math.max(8, Math.round(ms / 18));
      const sx = curX, sy = curY;
      for (let i = 1; i <= steps; i++) {
        const u = i / steps;
        const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
        const x = sx + (tx - sx) * e;
        const y = sy + (ty - sy) * e;
        await page.mouse.move(x, y);
        await page.evaluate(([px, py]) => window.__demo.cursor(px, py, true), [x, y]);
        await sleep(ms / steps);
      }
      curX = tx; curY = ty;
    };
    const clickAt = async (tx, ty, ms = 420) => {
      await moveTo(tx, ty, ms);
      await page.evaluate(([x, y]) => window.__demo.pulse(x, y), [tx, ty]);
      await page.mouse.click(tx, ty);
      await sleep(120);
    };
    const humanType = async (text) => {
      for (const ch of text) {
        await page.keyboard.type(ch);
        const base = ch === ' ' ? 45 : /[.,—!?]/.test(ch) ? 75 : 34;
        await sleep(base + Math.random() * 26);
      }
    };
    const domCenter = async (sel) => page.evaluate((s) => {
      const r = document.querySelector(s).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, sel);
    const uiCenter = async (name) => page.evaluate((n) => {
      const r = window.__broizer.ui.rect(n);
      return r ? { x: r.cx, y: r.cy } : null;
    }, name);

    // Start CDP screencast (lossless 1080p PNG frames with exact timestamps).
    const cdp = await context.newCDPSession(page);
    const frames = [];
    let pendingWrites = [];
    let recording = true;
    cdp.on('Page.screencastFrame', (ev) => {
      if (!recording) {
        cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
        return;
      }
      const idx = frames.length;
      const file = path.join(framesDir, `f_${String(idx).padStart(5, '0')}.png`);
      const ts = ev.metadata?.timestamp || (Date.now() / 1000);
      frames.push({ file, ts });
      pendingWrites.push(fs.promises.writeFile(file, Buffer.from(ev.data, 'base64')));
      cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'png', maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
    await page.evaluate(() => window.__demo.cursor(640, 360, true));
    await sleep(350);

    const t0 = () => (frames[0]?.ts || Date.now() / 1000);
    const nowSec = () => (frames.length ? frames[frames.length - 1].ts - t0() : 0);
    const cues = {};
    const markScene = (key) => { cues[key] = nowSec(); };
    const padScene = async (key, extra = 0.45) => {
      if (!vo[key]) return;
      const need = (cues[key] + vo[key].dur + extra) - nowSec();
      if (need > 0.05) {
        await sleep(Math.round(need * 1000));
        await page.evaluate(([x, y]) => window.__demo.cursor(x, y, true), [curX + 0.2, curY]);
        await sleep(40);
      }
    };

    // =========================================================================
    // SCENE 1: Drop 2 Figma-style comments and send them together
    // =========================================================================
    markScene('comment');
    await setCap('01 · COMMENT', 'Press C, click elements like Figma, and send comments together');
    await sleep(550);

    const commentBtn = await uiCenter('comment');
    await clickAt(commentBtn.x, commentBtn.y, 480);
    await sleep(250);

    const savePos = await domCenter('[data-testid="save"]');
    await clickAt(savePos.x, savePos.y, 520);
    await sleep(250);
    await humanType("Save button text is cut off — widen it to fit 'Save changes'");
    await sleep(350);
    await page.keyboard.press('Enter');
    await sleep(450);

    const proCardPos = await page.evaluate(() => {
      const r = document.querySelector('[data-testid="plan-pro"]').getBoundingClientRect();
      return { x: r.left + r.width * 0.55, y: r.top + 22 };
    });
    await clickAt(proCardPos.x, proCardPos.y, 520);
    await sleep(250);
    await humanType("Highlight the Pro card and add a 'Most popular' badge");
    await sleep(350);
    await page.keyboard.press('Enter');
    await sleep(450);

    const sendBtn = await uiCenter('send');
    await clickAt(sendBtn.x, sendBtn.y, 500);
    await sleep(500);
    await moveTo(86, 420, 360);
    await padScene('comment', 0.35);

    // =========================================================================
    // SCENE 2: Agent wakes instantly, spotlights element, replies live & fixes
    // =========================================================================
    markScene('coworker');
    await setCap('02 · LIVE CO-WORKER', 'Agent wakes instantly, spotlights the element, and types replies live');
    await sleep(400);

    const pendingText = await call('list_pending', { status: 'pending' });
    const pinIds = [...String(pendingText).matchAll(/#\d+\s+(p_[a-z0-9]+)/g)].map((m) => m[1]);
    const [pin1, pin2] = pinIds;

    await call('claim', { id: pin1 });
    await sleep(1300);

    await call('reply', { id: pin1, message: 'Widening the Save button and matching padding with Cancel.' });
    await sleep(2600);

    await page.evaluate(() => window.__demo.applyFix1());
    await sleep(900);

    await call('resolve', { id: pin1, note: 'Widened Save button to fit full label.' });
    await sleep(1400);
    await padScene('coworker', 0.4);

    // =========================================================================
    // SCENE 3: Live back-and-forth thread on the Pro plan card
    // =========================================================================
    markScene('thread');
    await setCap('03 · LIVE THREAD', 'Discuss changes right in the page — replies wake the agent immediately');
    await call('claim', { id: pin2 });
    await sleep(1200);

    await call('reply', { id: pin2, message: 'Should the Pro highlight use electric blue to match Save?' });
    await sleep(2400);

    const replyPos = await uiCenter('reply');
    await clickAt(replyPos.x, replyPos.y, 450);
    await sleep(200);
    await humanType('Yes! Electric blue + test saving the Display name form.');
    await sleep(300);
    await page.keyboard.press('Enter');
    await sleep(700);
    await moveTo(86, 420, 350);

    await page.evaluate(() => window.__demo.applyFix2());
    await sleep(900);
    await call('resolve', { id: pin2, note: 'Added electric blue Pro highlight and Most popular badge.' });
    await sleep(1300);
    await padScene('thread', 0.35);

    await page.keyboard.press('Escape');
    await sleep(300);
    await page.evaluate(() => { if (window.__broizer.ui.isCollapsed()) window.__broizer.ui.collapse(false); });
    await sleep(200);

    // =========================================================================
    // SCENE 4: Agent drives the human's real tab with human-speed typing
    // =========================================================================
    markScene('drive');
    await setCap('04 · LIVE TAB CONTROL', 'Toggle "Let agents drive" — watch the agent type & click your tab');
    const driveBtn = await uiCenter('drive');
    await clickAt(driveBtn.x, driveBtn.y, 500);
    await moveTo(86, 420, 350);

    let liveTab = null;
    for (let i = 0; i < 15 && !liveTab; i++) {
      await sleep(150);
      const tabsRes = await call('tabs');
      liveTab = (tabsRes.tabs || []).find((t) => t.control);
      if (!liveTab && i === 4) await page.evaluate(() => window.__broizer.ui.control(true));
    }
    if (!liveTab) throw new Error('expected drivable live tab');

    await call('browser', { tab: liveTab.id, action: 'fill', label: 'Display name', text: 'Ada Lovelace' });
    await sleep(650);

    await call('browser', { tab: liveTab.id, action: 'click', text: 'Save changes' });
    await sleep(1500);

    await page.evaluate(() => { if (window.__broizer.ui.isCollapsed()) window.__broizer.ui.collapse(false); });
    await sleep(150);
    const stopBtn = await uiCenter('drive');
    await clickAt(stopBtn.x, stopBtn.y, 420);
    await sleep(400);
    await padScene('drive', 0.35);

    // =========================================================================
    // SCENE 5: Clean up completed comments from the panel
    // =========================================================================
    markScene('clean_short');
    await setCap('05 · CLEAN UP', 'Clear completed comments in one click (or auto-clean after 14d)');
    await page.evaluate(() => { if (window.__broizer.ui.isCollapsed()) window.__broizer.ui.collapse(false); });
    await sleep(150);
    const listBtn = await uiCenter('list');
    await clickAt(listBtn.x, listBtn.y, 450);
    await sleep(600);

    const resTab = await uiCenter('resolved');
    await clickAt(resTab.x, resTab.y, 380);
    await sleep(1100);

    const clearBtn = await uiCenter('clear');
    await clickAt(clearBtn.x, clearBtn.y, 440);
    await sleep(1600);
    await padScene('clean_short', 0.45);

    const endTs = Date.now() / 1000;
    recording = false;
    await cdp.send('Page.stopScreencast');
    await Promise.all(pendingWrites);
    console.error(`Captured ${frames.length} lossless 1080p frames`);

    const concatPath = path.join(work, 'frames.txt');
    const concatLines = [];
    for (let i = 0; i < frames.length; i++) {
      const dur = i + 1 < frames.length
        ? Math.max(0.016, Math.min(2.5, frames[i + 1].ts - frames[i].ts))
        : Math.max(0.5, Math.min(2.0, endTs - frames[i].ts));
      concatLines.push(`file '${frames[i].file}'`);
      concatLines.push(`duration ${dur.toFixed(4)}`);
    }
    concatLines.push(`file '${frames[frames.length - 1].file}'`);
    fs.writeFileSync(concatPath, concatLines.join('\n') + '\n');

    const mainMp4 = path.join(work, 'main.mp4');
    execFileSync('ffmpeg', [
      '-y', '-f', 'concat', '-safe', '0', '-i', concatPath,
      '-vf', 'scale=1920:1080:flags=lanczos,fps=30,format=yuv420p',
      '-c:v', 'libx264', '-crf', '18', '-preset', 'medium',
      mainMp4,
    ], { stdio: 'inherit' });

    const mainDur = mediaDuration(mainMp4);

    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    const fade = 0.45;
    const introDur = vo.intro ? Math.max(3.0, Number((vo.intro.dur + 0.7).toFixed(2))) : 2.4;
    const benchDur = vo.bench ? Math.max(5.5, Number((vo.bench.dur + 1.0).toFixed(2))) : 5.0;
    const outroDur = vo.outro ? Math.max(3.8, Number((vo.outro.dur + 1.1).toFixed(2))) : 3.2;
    const mainStartInFinal = introDur - fade;
    const benchStartInFinal = introDur + mainDur - 2 * fade;
    const outroStartInFinal = benchStartInFinal + benchDur - fade;
    const totalDur = outroStartInFinal + outroDur;

    const ffArgs = [
      '-y',
      '-loop', '1', '-t', String(introDur), '-framerate', '30', '-i', titlePng,
      '-i', mainMp4,
      '-loop', '1', '-t', String(benchDur), '-framerate', '30', '-i', benchPng,
      '-loop', '1', '-t', String(outroDur), '-framerate', '30', '-i', outroPng,
    ];
    const filters = [
      `[0:v]format=yuv420p,setsar=1,fps=30,settb=1/30[v0]`,
      `[1:v]format=yuv420p,setsar=1,fps=30,settb=1/30[v1]`,
      `[2:v]format=yuv420p,setsar=1,fps=30,settb=1/30[v2]`,
      `[3:v]format=yuv420p,setsar=1,fps=30,settb=1/30[v3]`,
      `[v0][v1]xfade=transition=fade:duration=${fade}:offset=${mainStartInFinal.toFixed(3)}[v01]`,
      `[v01][v2]xfade=transition=fade:duration=${fade}:offset=${benchStartInFinal.toFixed(3)}[v012]`,
      `[v012][v3]xfade=transition=fade:duration=${fade}:offset=${outroStartInFinal.toFixed(3)}[v]`,
    ];

    if (apiKey && musicFile) {
      // Input 4: background music; Inputs 5..12: timed voiceover clips.
      ffArgs.push('-stream_loop', '-1', '-i', musicFile);
      const voOrder = [
        ['intro', 0.35],
        ['comment', mainStartInFinal + (cues.comment || 0) + 0.15],
        ['coworker', mainStartInFinal + (cues.coworker || 0) + 0.1],
        ['thread', mainStartInFinal + (cues.thread || 0) + 0.1],
        ['drive', mainStartInFinal + (cues.drive || 0) + 0.1],
        ['clean_short', mainStartInFinal + (cues.clean_short || 0) + 0.1],
        ['bench', benchStartInFinal + 0.4],
        ['outro', outroStartInFinal + 0.35],
      ].filter(([k]) => vo[k]);

      const voiceLabels = [];
      let prevEnd = 0;
      voOrder.forEach(([k, wantSec], i) => {
        const inputIdx = 5 + i;
        ffArgs.push('-i', vo[k].file);
        const startSec = Math.max(wantSec, prevEnd + 0.25);
        prevEnd = startSec + vo[k].dur;
        const ms = Math.round(startSec * 1000);
        const lbl = `vo${i}`;
        filters.push(`[${inputIdx}:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=1.12,adelay=${ms}|${ms}[${lbl}]`);
        voiceLabels.push(`[${lbl}]`);
      });

      const fadeOutAt = Math.max(0, totalDur - 2.6).toFixed(2);
      filters.push(`${voiceLabels.join('')}amix=inputs=${voiceLabels.length}:duration=longest:normalize=0,asplit=2[vmain][vsc]`);
      filters.push(`[4:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${totalDur.toFixed(2)},asetpts=PTS-STARTPTS,volume=0.26,afade=t=in:st=0:d=1.0,afade=t=out:st=${fadeOutAt}:d=2.6[mus]`);
      filters.push(`[mus][vsc]sidechaincompress=threshold=0.025:ratio=4.5:attack=40:release=450[musduck]`);
      filters.push(`[musduck][vmain]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[a]`);

      ffArgs.push(
        '-filter_complex', filters.join(';'),
        '-map', '[v]', '-map', '[a]',
        '-c:v', 'libx264', '-crf', '18', '-preset', 'slow', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k', '-ar', '44100',
        '-shortest', '-movflags', '+faststart',
        OUT
      );
    } else {
      ffArgs.push(
        '-filter_complex', filters.join(';'),
        '-map', '[v]',
        '-c:v', 'libx264', '-crf', '18', '-preset', 'slow', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        OUT
      );
    }
    execFileSync('ffmpeg', ffArgs, { stdio: 'inherit' });

    const finalDur = mediaDuration(OUT);
    const sizeMB = (fs.statSync(OUT).size / (1024 * 1024)).toFixed(2);
    console.log(`\n✓ Wrote ${OUT} (${finalDur.toFixed(1)}s, ${sizeMB} MB, 1920x1080 @ 30fps${apiKey ? ', stereo AAC + ElevenLabs VO & music' : ''})`);
  } finally {
    await browser?.close().catch(() => {});
    await client?.close().catch(() => {});
    await d?.close().catch(() => {});
    appServer?.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
