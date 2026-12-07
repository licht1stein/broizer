import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Router, normalizeOrigin, isLoopbackOrigin } from '../src/routing.js';
import { tmpDir } from './helpers.js';

test('normalizeOrigin folds loopback hosts and default ports', () => {
  assert.equal(normalizeOrigin('http://127.0.0.1:3000/x?y'), 'http://localhost:3000');
  assert.equal(normalizeOrigin('http://[::1]:5173'), 'http://localhost:5173');
  assert.equal(normalizeOrigin('https://Example.com:443/'), 'https://example.com');
  assert.equal(normalizeOrigin('nonsense'), null);
  assert.ok(isLoopbackOrigin('http://localhost:1'));
  assert.ok(!isLoopbackOrigin('https://example.com'));
});

test('route: explicit origins first, then port -> cwd -> deepest project, else inbox', () => {
  const base = tmpDir('tt-route');
  const cwds = { 3000: '/w/shop/web', 4000: '/w/elsewhere', 5000: '/w/shop/packages/admin/src' };
  const r = new Router({ file: path.join(base, 'projects.json'), cwdForPort: (p) => cwds[p] || null });
  r.register({ root: '/w/shop', name: 'shop' });
  r.register({ root: '/w/shop/packages/admin', name: 'admin' });
  r.register({ root: '/w/blog', name: 'blog', origins: ['https://staging.blog.test', 'http://127.0.0.1:4000'] });
  assert.equal(r.route('http://localhost:3000'), '/w/shop');
  assert.equal(r.route('http://localhost:5000'), '/w/shop/packages/admin');
  assert.equal(r.route('http://localhost:4000'), '/w/blog', 'explicit origin beats the port lookup');
  assert.equal(r.route('https://staging.blog.test'), '/w/blog');
  assert.equal(r.route('https://unknown.test'), null);
  assert.equal(r.route('http://localhost:9999'), null);
  const again = new Router({ file: path.join(base, 'projects.json'), cwdForPort: () => null });
  assert.equal(again.route('https://staging.blog.test'), '/w/blog', 'projects persist');
});
