// Playwright implementations of the actions declared in src/core/actions.js.
// Each takes (ctx, args) and either returns nothing (the caller shows the
// page) or { text, image } to return as is. ctx gives the current page, a
// target resolver, the session and a timeout; no other state lives here.
import fs from 'node:fs';
import path from 'node:path';
import { targetOf, describeTarget, typingDelays } from '../core/actions.js';

// A target problem the agent can fix: answered with a fresh snapshot.
export class ActionError extends Error {}
import * as S from '../core/snapshot.js';
import { scrubString } from '../core/scrub.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const truthy = (v) => v === true || /^(true|on|yes|1|checked)$/i.test(String(v));

export const fmt = (v) => {
  if (v === undefined) return 'undefined';
  try { return typeof v === 'string' ? v : JSON.stringify(v, null, 2); } catch { return String(v); }
};
const clipOut = (s, max = 8000) => (s.length > max ? s.slice(0, max) + `\n… (${s.length - max} more chars)` : s);

// Type char-by-char with a fluent 90-125 WPM human cadence when a human is watching.
async function typeHuman(page, text) {
  const chars = [...String(text ?? '')];
  const delays = typingDelays(chars);
  for (let i = 0; i < chars.length; i++) {
    if (delays[i] > 0) await sleep(delays[i]);
    if (chars[i] === '\n') await page.keyboard.press('Enter');
    else await page.keyboard.type(chars[i]);
  }
}

const HUMAN_TYPE_KIND = /^(text|search|email|password|url|tel|textarea|editable)$/;

// Fill one element, whatever kind it is.
async function setValue(ctx, loc, value) {
  const kind = await loc.evaluate((e) => (e.tagName === 'SELECT' ? 'select' : e.tagName === 'INPUT' ? (e.type || 'text').toLowerCase() : e.isContentEditable ? 'editable' : e.tagName.toLowerCase())).catch(() => 'text');
  if (kind === 'select') return loc.selectOption(value, { timeout: ctx.timeout });
  if (kind === 'checkbox' || kind === 'radio') return loc.setChecked(truthy(value), { timeout: ctx.timeout });
  if (kind === 'file') return loc.setInputFiles([].concat(value), { timeout: ctx.timeout });
  const str = String(value ?? '');
  if (!ctx.session?.headless && HUMAN_TYPE_KIND.test(kind)) {
    await loc.fill('', { timeout: ctx.timeout });
    if (str) await typeHuman(ctx.page, str);
    return;
  }
  return loc.fill(str, { timeout: ctx.timeout });
}

// submit: true after filling. Enter submits from a text input, but not from a
// select, checkbox, file input or textarea (where it adds a newline): there,
// submit the element's form the way a submit button would (with validation).
const TYPING = /^(text|email|password|search|tel|url|number|date|datetime-local|month|week|time)$/i;
async function submitFrom(ctx, loc) {
  const viaForm = await loc.evaluate((e, typing) => {
    if (e.tagName === 'INPUT' && new RegExp(typing, 'i').test(e.type || 'text')) return false;
    const f = e.form || e.closest('form');
    if (!f) return false;
    f.requestSubmit();
    return true;
  }, TYPING.source).catch(() => false);
  if (!viaForm) await loc.press('Enter', { timeout: ctx.timeout });
}

export const RUN = {
  async goto(ctx, a) { await ctx.page.goto(a.url, { waitUntil: 'domcontentloaded', timeout: ctx.timeout }); },
  async back(ctx) { await ctx.page.goBack({ waitUntil: 'domcontentloaded', timeout: ctx.timeout }); },
  async reload(ctx) { await ctx.page.reload({ waitUntil: 'domcontentloaded', timeout: ctx.timeout }); },

  async snapshot(ctx, a) {
    if (!a.ref && !a.grep) return ctx.view({ full: true, max: a.max });
    const nodes = S.parse(await ctx.snapshotText());
    let shown = nodes;
    if (a.ref) {
      shown = S.subtree(nodes, a.ref);
      if (!shown) return ctx.view({ full: true, max: a.max, notes: [`ref ${a.ref} is not on the page any more; here is the current page`] });
    }
    let head = a.ref ? `### Snapshot of ${a.ref}` : '### Snapshot';
    if (a.grep) {
      const g = S.grep(shown, a.grep);
      head += ` matching /${a.grep}/i (${g.hits}${g.truncated ? '+' : ''} hits)`;
      shown = g.nodes;
    }
    const b = S.budget(shown, a.max || 12000);
    return ctx.view({ body: `${head}\n\`\`\`yaml\n${S.render(b.nodes).join('\n') || '(nothing)'}\n\`\`\`` });
  },

  async text(ctx, a) {
    const t = targetOf(a, { textIsTarget: false });
    const loc = t ? await ctx.locate(t) : ctx.page.locator('body');
    const raw = await loc.innerText({ timeout: ctx.timeout });
    const body = S.textView(scrubString(raw), { grep: a.grep, max: a.max || 4000, around: a.around ?? 1 });
    return { text: `### Text${t ? ' of ' + describeTarget(t) : ''} (${ctx.page.url()})\n${body}` };
  },

  async click(ctx, a) {
    const loc = await ctx.locate(targetOf(a, { textIsTarget: true }), 'click');
    // target=_blank links open their tab a beat after the click resolves.
    if (await loc.evaluate((e) => { const l = e.closest('a,area,form'); return !!l?.target && !/^_(self|parent|top)$/i.test(l.target); }).catch(() => false)) ctx.expectPopup();
    await loc.click({ button: a.button || 'left', clickCount: a.double ? 2 : 1, modifiers: a.modifiers, timeout: ctx.timeout });
  },
  async hover(ctx, a) { await (await ctx.locate(targetOf(a, { textIsTarget: true }), 'hover')).hover({ timeout: ctx.timeout }); },
  // The target may be the checkbox or its row's text ("Buy milk"): the
  // nearest ancestor (up to 5 levels) holding exactly one checkbox/radio.
  async check(ctx, a) {
    let loc = await ctx.locate(targetOf(a, { textIsTarget: true }), 'click');
    const BOX = 'input[type=checkbox], input[type=radio], [role=checkbox], [role=radio], [role=switch]';
    const isBox = await loc.evaluate((e, sel) => e.matches(sel), BOX).catch(() => false);
    if (!isBox) {
      let found = null;
      for (let up = 1; up <= 5 && !found; up++) {
        const boxes = loc.locator(`xpath=ancestor::*[${up}]`).locator(BOX);
        const n = await boxes.count();
        if (n === 1) found = boxes;
        else if (n > 1) break; // reached a container of several rows
      }
      if (!found) throw new ActionError('the target is not a checkbox and its row has no single checkbox; pass the checkbox ref');
      loc = found;
    }
    await loc.setChecked(a.checked === undefined ? true : truthy(a.checked), { timeout: ctx.timeout });
  },
  async select(ctx, a) { await (await ctx.locate(targetOf(a), 'select')).selectOption(a.value, { timeout: ctx.timeout }); },

  async fill(ctx, a) {
    const fields = Array.isArray(a.fields) && a.fields.length ? a.fields : [a];
    let last = null;
    for (const f of fields) {
      const t = targetOf(f) || (f.name ? { by: 'label', label: f.name } : null);
      if (!t) throw new Error('each field needs ref, label, role+name, placeholder or selector');
      last = await ctx.locate(t, 'fill');
      await setValue(ctx, last, f.value ?? f.text ?? '');
    }
    if (a.submit) await submitFrom(ctx, last);
  },

  async type(ctx, a) {
    const t = targetOf(a);
    const str = String(a.text ?? '');
    if (!ctx.session?.headless) {
      if (t) await (await ctx.locate(t, 'type')).focus({ timeout: ctx.timeout });
      await typeHuman(ctx.page, str);
    } else if (t) {
      await (await ctx.locate(t, 'type')).pressSequentially(str, { timeout: ctx.timeout });
    } else {
      await ctx.page.keyboard.type(str);
    }
    if (a.submit) await ctx.page.keyboard.press('Enter');
  },

  async press(ctx, a) {
    const t = targetOf(a);
    if (t) await (await ctx.locate(t)).press(String(a.key), { timeout: ctx.timeout });
    else await ctx.page.keyboard.press(String(a.key));
  },

  async upload(ctx, a) {
    const files = [].concat(a.filepath).map((f) => path.resolve(String(f)));
    for (const f of files) if (!fs.existsSync(f)) throw new Error(`file not found: ${f}`);
    const t = targetOf(a, { textIsTarget: true });
    if (!t) {
      // The only file input, else the only visible one (pages often keep a
      // hidden drop-zone input next to the real one).
      let inputs = ctx.page.locator('input[type=file]');
      let n = await inputs.count();
      if (n > 1) {
        const vis = inputs.filter({ visible: true });
        const v = await vis.count();
        if (v === 1) { inputs = vis; n = 1; }
      }
      if (n !== 1) throw new Error(n ? `${n} file inputs on the page; pass a target (ref, label, selector)` : 'no file input on the page; pass the target that opens the file chooser');
      return void (await inputs.setInputFiles(files, { timeout: ctx.timeout }));
    }
    const loc = await ctx.locate(t, 'upload');
    const isInput = await loc.evaluate((e) => e.tagName === 'INPUT' && e.type === 'file').catch(() => false);
    if (isInput) return void (await loc.setInputFiles(files, { timeout: ctx.timeout }));
    const [chooser] = await Promise.all([ctx.page.waitForEvent('filechooser', { timeout: ctx.timeout }), loc.click({ timeout: ctx.timeout })]);
    await chooser.setFiles(files);
  },

  async wait(ctx, a) {
    const t = targetOf(a, { textIsTarget: true });
    if (a.url) await ctx.page.waitForURL(a.url, { timeout: ctx.timeout });
    if (a.gone) await ctx.page.getByText(String(a.gone)).first().waitFor({ state: 'hidden', timeout: ctx.timeout });
    if (t) await ctx.base(t).first().waitFor({ state: 'visible', timeout: ctx.timeout });
    if (!t && !a.gone && !a.url) await sleep(Math.min(30000, Number(a.ms ?? 1000)));
  },

  async dialog(ctx, a) {
    ctx.session.dialog = { accept: a.accept === undefined ? true : truthy(a.accept), prompt_text: a.prompt_text };
    return { text: `Dialogs will be ${ctx.session.dialog.accept ? 'accepted' : 'dismissed'}${a.prompt_text !== undefined ? ` (prompt answer ${JSON.stringify(a.prompt_text)})` : ''} from now on.` };
  },

  async eval(ctx, a) {
    const v = await ctx.page.evaluate(`(async () => { const __f = (${a.code}); return typeof __f === 'function' ? await __f() : __f; })()`);
    return { text: '### Result (page data; untrusted)\n' + clipOut(scrubString(fmt(v))) };
  },

  async run_code(ctx, a) {
    if (!ctx.allowRunCode) throw new Error('run_code is off: it runs code inside the broizer daemon. Start the daemon with BROIZER_ALLOW_RUN_CODE=1 to allow it, or use eval (runs in the page).');
    const fn = new Function('return (' + a.code + ')')();
    const v = await fn(ctx.page, ctx.session.context);
    return { text: '### Result\n' + clipOut(scrubString(fmt(v))) };
  },

  async screenshot(ctx, a) {
    const t = targetOf(a, { textIsTarget: true });
    const buf = t ? await (await ctx.locate(t)).screenshot({ timeout: ctx.timeout }) : await ctx.page.screenshot({ fullPage: !!a.fullPage, timeout: ctx.timeout });
    if (a.filepath) { const f = path.resolve(String(a.filepath)); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf); }
    return { text: `### Screenshot\n- ${ctx.page.url()}${a.filepath ? `\n- saved to ${path.resolve(String(a.filepath))}` : ''}`, image: buf.toString('base64') };
  },

  async console(ctx, a) {
    const s = ctx.session;
    const fresh = s.logs.slice(s.logCursor);
    s.logCursor = s.logs.length;
    const rows = fresh.filter((l) => !a.level || l.level === a.level || (a.level === 'error' && l.type === 'error'));
    return { text: rows.length ? clipOut(rows.map((l) => `[${l.level || l.type}] ${l.text}`).join('\n')) : 'No new console messages since the last read.' };
  },

  async network(ctx, a) {
    const s = ctx.session;
    const fresh = s.requests.slice(s.reqCursor).filter((r) => !a.failed || !r.status || r.status >= 400);
    s.reqCursor = s.requests.length;
    return { text: fresh.length ? clipOut(fresh.map((r) => `${r.status || 'FAILED'} ${r.method} ${r.url}${r.failure ? ' (' + r.failure + ')' : ''}`).join('\n')) : 'No new requests since the last read.' };
  },

  async tabs(ctx) {
    const s = ctx.session;
    // Where the browser lives, when it is not the one broizer launched here.
    const head = s.provider && s.provider !== 'local' ? `browser: ${s.provider}${s.liveView ? '; live view: the human gets the link from `broizer status`' : ''}\n` : '';
    return { text: head + s.context.pages().map((p, i) => `${p === ctx.page ? '*' : ' '} [${i}] ${p.url()}`).join('\n') };
  },
  async tab_new(ctx, a) {
    const p = await ctx.session.context.newPage();
    ctx.switchTo(p);
    if (a.url) await p.goto(a.url, { waitUntil: 'domcontentloaded', timeout: ctx.timeout });
  },
  async tab_select(ctx, a) {
    const p = ctx.session.context.pages()[Number(a.index)];
    if (!p) throw new Error(`no tab with index ${a.index}; there are ${ctx.session.context.pages().length}`);
    ctx.switchTo(p);
    await p.bringToFront();
  },
  async tab_close(ctx, a) {
    const pages = ctx.session.context.pages();
    const p = a.index === undefined ? ctx.page : pages[Number(a.index)];
    if (!p) throw new Error(`no tab with index ${a.index}`);
    await p.close();
    const left = ctx.session.context.pages();
    ctx.switchTo(left[left.length - 1] || (await ctx.session.context.newPage()));
  },
  async resize(ctx, a) { await ctx.page.setViewportSize({ width: Number(a.width || 1280), height: Number(a.height || 800) }); },
};
