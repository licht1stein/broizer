import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { injectHtml, scriptTag } from '../collector/server.js';
import { startCollector } from './helpers.js';

const TAG = '<script src="/__telltale/telltale.js" data-telltale></script>';

test('injectHtml places the tag right after <head>, with fallbacks', () => {
  assert.equal(injectHtml('<!doctype html><html><head><title>x</title></head></html>', TAG), `<!doctype html><html><head>${TAG}<title>x</title></head></html>`);
  assert.equal(injectHtml('<html lang="en"><body>x</body></html>', TAG), `<html lang="en">${TAG}<body>x</body></html>`);
  assert.equal(injectHtml('<!DOCTYPE html><p>x', TAG), `<!DOCTYPE html>${TAG}<p>x`);
  assert.equal(injectHtml('<p>fragment</p>', TAG), `${TAG}<p>fragment</p>`);
  assert.equal(injectHtml('<header>not head</header>', TAG), `${TAG}<header>not head</header>`);
  const once = injectHtml('<head></head>', TAG);
  assert.equal(injectHtml(once, TAG), once, 'idempotent');
});

test('scriptTag escapes attributes and includes the token when set', () => {
  assert.equal(scriptTag({ prefix: '/__telltale', token: 'a"b' }), '<script src="/__telltale/telltale.js" data-telltale data-endpoint="/__telltale" data-token="a&quot;b"></script>');
});

function upstreamApp() {
  const page = '<!doctype html><html><head><title>App</title></head><body><h1>Hello</h1></body></html>';
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', 'content-security-policy': "script-src 'self'", etag: '"abc"' });
      return res.end(zlib.gzipSync(page));
    }
    if (req.url === '/br') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'br' });
      return res.end(zlib.brotliCompressSync(page));
    }
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end('console.log("<head>")');
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/`, 'set-cookie': 'sid=1; Domain=127.0.0.1; Path=/' });
      return res.end();
    }
    if (req.url === '/echo' && req.method === 'POST') {
      let b = '';
      req.on('data', (d) => (b += d));
      return req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ got: b, host: req.headers.host })); });
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><head></head><body>nope</body></html>');
  });
  server.on('upgrade', (req, socket) => {
    server.tunnels = (server.tunnels || new Set()).add(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write('echo:' + d));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

test('proxy mode: injects into HTML (gzip and br), passes everything else through', async (t) => {
  const up = await upstreamApp();
  const upUrl = `http://127.0.0.1:${up.address().port}`;
  const c = await startCollector({ proxy: upUrl, relaxCsp: true });
  t.after(() => Promise.all([c.close(), new Promise((r) => { up.closeAllConnections(); up.close(r); })]));

  const home = await fetch(c.url + '/', { headers: { accept: 'text/html' } });
  const html = await home.text();
  assert.equal(home.status, 200);
  assert.match(html, /<head><script src="\/__telltale\/telltale\.js" data-telltale data-endpoint="\/__telltale"><\/script><title>App<\/title>/);
  assert.equal(home.headers.get('content-security-policy'), null, '--relax-csp');
  assert.equal(home.headers.get('etag'), null);

  assert.match(await (await fetch(c.url + '/br', { headers: { accept: 'text/html' } })).text(), /data-telltale/);
  assert.match(await (await fetch(c.url + '/missing', { headers: { accept: '*/*' } })).text(), /data-telltale/, '404 pages too');

  const js = await (await fetch(c.url + '/app.js')).text();
  assert.equal(js, 'console.log("<head>")', 'non-HTML untouched');

  const echo = await (await fetch(c.url + '/echo', { method: 'POST', body: 'hi' })).json();
  assert.equal(echo.got, 'hi');
  assert.equal(echo.host, `127.0.0.1:${up.address().port}`, 'Host rewritten to upstream');

  const redir = await fetch(c.url + '/redirect', { redirect: 'manual' });
  assert.equal(redir.headers.get('location'), c.url + '/');
  assert.doesNotMatch(redir.headers.get('set-cookie'), /domain/i);

  // telltale's own routes win over the app
  assert.equal((await (await fetch(c.url + '/__telltale/health')).json()).proxy, upUrl);
});

test('proxy mode: WebSocket upgrades pass through (HMR)', async (t) => {
  const up = await upstreamApp();
  const c = await startCollector({ proxy: `http://127.0.0.1:${up.address().port}` });
  t.after(() => Promise.all([c.close(), new Promise((r) => { for (const s of up.tunnels || []) s.destroy(); up.closeAllConnections(); up.close(r); })]));
  const reply = await new Promise((resolve, reject) => {
    const s = net.connect(c.port, '127.0.0.1', () => {
      s.write('GET /hmr HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      if (buf.includes('\r\n\r\n') && !buf.includes('echo:')) s.write('ping');
      if (buf.includes('echo:ping')) { s.destroy(); resolve(buf); }
    });
    s.on('error', reject);
  });
  assert.match(reply, /101 Switching Protocols/);
});

test('proxy mode: upstream down gives a readable 502', async (t) => {
  const c = await startCollector({ proxy: 'http://127.0.0.1:1' });
  t.after(() => c.close());
  const r = await fetch(c.url + '/');
  assert.equal(r.status, 502);
  assert.match(await r.text(), /not answering/);
});
