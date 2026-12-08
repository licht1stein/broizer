import test from 'node:test';
import assert from 'node:assert/strict';
import { scrubString, scrubValue, REDACTED } from '../src/core/scrub.js';
import { loadClientHelpers } from './helpers.js';

const client = loadClientHelpers();

const cases = [
  ['https://api.example.com/v1/items?access_token=abc123&page=2', 'https://api.example.com/v1/items?access_token=[REDACTED]&page=2'],
  ['/callback?code=xyz&state=s1#id_token=eyJhbGciOi', '/callback?code=[REDACTED]&state=[REDACTED]#id_token=[REDACTED]'],
  ['Authorization: Bearer abc.def.ghi-123456', 'Authorization: [REDACTED]'],
  ['sent header authorization="Basic dXNlcjpwYXNz"', 'sent header authorization: [REDACTED]'],
  ['token is Bearer 0123456789abcdef', 'token is Bearer [REDACTED]'],
  ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlMTIz here', 'jwt [REDACTED] here'],
  ['key sk-proj-abcdefghijklmnopqrstuvwx', 'key [REDACTED]'],
  ['gh token ghp_abcdefghijklmnopqrstuvwxyz0123', 'gh token [REDACTED]'],
  ['slack xoxb-1234567890-abcdefghij', 'slack [REDACTED]'],
  ['aws AKIAABCDEFGHIJKLMNOP', 'aws [REDACTED]'],
  ['{"password":"hunter2","user":"bob"}', '{"password":"[REDACTED]","user":"bob"}'],
  ['login password=hunter2&next=/home', 'login password=[REDACTED]&next=/home'],
  ['postgres://admin:s3cret@db.local:5432/app', 'postgres://[REDACTED]@db.local:5432/app'],
  ['Cookie: session=abc; theme=dark', 'Cookie: [REDACTED]'],
  ['plain message with /path/to/file.js:12', 'plain message with /path/to/file.js:12'],
];

for (const [input, expected] of cases) {
  test(`scrub: ${input.slice(0, 48)}`, () => {
    assert.equal(scrubString(input), expected, 'collector');
    assert.equal(client.scrubString(input), expected, 'client');
  });
}

test('scrubValue redacts secret keys, truncates and caps collections', () => {
  const v = scrubValue({ headers: { Authorization: 'Bearer x', 'content-type': 'json' }, msg: 'x'.repeat(50), list: Array.from({ length: 10 }, (_, i) => i) }, { maxString: 10, maxItems: 5 });
  assert.equal(v.headers.Authorization, REDACTED);
  assert.equal(v.headers['content-type'], 'json');
  assert.match(v.msg, /^x{10}…\[\+40 chars\]$/);
  assert.equal(v.list.length, 6);
});

test('client formatArg handles cycles, errors and primitives', () => {
  const a = { n: 1 };
  a.self = a;
  assert.equal(client.formatArg(a), '{"n":1,"self":"[Circular]"}');
  assert.match(client.formatArg(new Error('boom')), /^Error: boom/);
  assert.equal(client.formatArg(undefined), 'undefined');
  assert.equal(client.formatArg(10n), '10');
});

test('client elementLabel: what a human calls the element, not its selector', () => {
  assert.equal(client.elementLabel({ tag: 'button', text: 'Upgrade to Pro', selector: 'button[data-testid="upgrade"]' }), 'button \u201cUpgrade to Pro\u201d');
  assert.equal(client.elementLabel({ tag: 'input', attrs: { placeholder: 'you@company.com' } }), 'field \u201cyou@company.com\u201d');
  assert.equal(client.elementLabel({ tag: 'div', attrs: { role: 'tab' }, text: '' , selector: '#x' }), 'tab');
  assert.equal(client.elementLabel({ tag: 'section', text: 'A very long paragraph of marketing copy that goes on' }), 'section \u201cA very long paragraph of market\u2026\u201d');
  assert.equal(client.elementLabel({ tag: 'div', text: 'Cards', region: { w: 10, h: 10 } }), 'area in div \u201cCards\u201d');
  assert.equal(client.elementLabel({}), '');
});
