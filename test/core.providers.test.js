// Browser provider config: normalisation, the loopback rule, selection (pure).
import test from 'node:test';
import assert from 'node:assert/strict';
import { browserConfig, isLoopbackUrl, attachUrlProblem, selectProvider, PROVIDER_NAMES } from '../src/core/config.js';

test('browserConfig: defaults, string form, known fields, errors, idempotent', () => {
  assert.deepEqual(browserConfig(undefined), { provider: 'local', errors: [] });
  assert.deepEqual(browserConfig('attach'), { provider: 'attach', errors: [] });
  const full = { provider: 'kernel', url: 'http://127.0.0.1:9222', apiKeyEnv: 'MY_KERNEL_KEY', headless: true, timeoutSeconds: 300, junk: 1 };
  assert.deepEqual(browserConfig(full), { provider: 'kernel', url: 'http://127.0.0.1:9222', apiKeyEnv: 'MY_KERNEL_KEY', headless: true, timeoutSeconds: 300, errors: [] });
  const bad = browserConfig({ provider: 'firefox', url: 3, apiKeyEnv: 'AWS_SECRET_ACCESS_KEY', headless: 'yes', timeoutSeconds: 5 });
  assert.equal(bad.provider, 'local');
  assert.equal(bad.errors.length, 5);
  assert.match(bad.errors.join('\n'), /"firefox" is not one of local, attach, kernel/);
  assert.match(bad.errors.join('\n'), /apiKeyEnv must be an environment variable name containing KERNEL/, 'a project file cannot pick another secret');
  for (const x of [full, bad, 'attach', null]) assert.deepEqual(browserConfig(browserConfig(x)), browserConfig(x));
  assert.deepEqual(PROVIDER_NAMES, ['local', 'attach', 'kernel']);
});

test('isLoopbackUrl / attachUrlProblem: only http/ws on loopback', () => {
  for (const u of ['http://127.0.0.1:9222', 'http://localhost:9222/', 'ws://127.0.0.1:9222/devtools/browser/abc', 'http://[::1]:9222', 'ws://localhost:1'])
    assert.equal(isLoopbackUrl(u), true, u);
  for (const u of ['http://10.0.0.5:9222', 'http://0.0.0.0:9222', 'https://127.0.0.1:9222', 'wss://localhost:9222', 'http://localhost.evil.com:9222',
    'http://127.0.0.1@evil.com:9222', 'http://user:pw@127.0.0.1:9222', 'http://127.0.0.1.nip.io', 'file:///tmp', 'not a url', '', null])
    assert.equal(isLoopbackUrl(u), false, String(u));
  assert.match(attachUrlProblem(undefined), /needs a debugging URL/);
  assert.match(attachUrlProblem('http://192.168.1.9:9222'), /refusing to attach[\s\S]*tunnel[\s\S]*ssh -L 9222:127\.0\.0\.1:9222/);
  assert.equal(attachUrlProblem('http://127.0.0.1:9222'), null);
});

test('selectProvider: argument over project, default local, errors up front', () => {
  assert.deepEqual(selectProvider(undefined), { name: 'local', options: {} });
  assert.deepEqual(selectProvider(undefined, 'kernel'), { name: 'kernel', options: {} });
  const attach = { provider: 'attach', url: 'http://127.0.0.1:9222' };
  assert.deepEqual(selectProvider(attach), { name: 'attach', options: { url: 'http://127.0.0.1:9222' } });
  assert.deepEqual(selectProvider(attach, 'local'), { name: 'local', options: { url: 'http://127.0.0.1:9222' } }, 'the argument wins');
  // flat options: a local project can keep an attach url for `provider: "attach"` calls
  assert.equal(selectProvider({ url: 'ws://localhost:9222/devtools/browser/x' }, 'attach').name, 'attach');
  assert.match(selectProvider(undefined, 'attach').error, /needs a debugging URL/);
  assert.match(selectProvider({ provider: 'attach', url: 'http://example.com:9222' }).error, /refusing to attach/);
  assert.match(selectProvider(undefined, 'chrome').error, /unknown browser provider "chrome"/);
  assert.match(selectProvider({ provider: 'attach', timeoutSeconds: 1 }).error, /^\.broizer\.json: browser\.timeoutSeconds/);
  assert.deepEqual(selectProvider(browserConfig(attach)), selectProvider(attach), 'normalised config selects the same');
});
