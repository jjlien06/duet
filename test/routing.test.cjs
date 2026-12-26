const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DEFAULTS, Store, chooseProvider, classifyError } = require('../src/core.cjs');
const { Conductor } = require('../src/engine.cjs');

const ready = { codex: { ready: true }, claude: { ready: true } };

test('local limits, filenames, and counters cannot trigger provider failover', () => {
  for (const message of [
    'Exceeded the context window limit',
    'File upload exceeded the size limit',
    'Queued 4290 tokens',
    'Failed to parse line 429',
    'File 4012 was not found',
    'quota.json not found',
  ]) assert.equal(classifyError(message), 'provider', message);
});

test('provider quota errors support HTTP status and CLI wording', () => {
  for (const message of [
    'HTTP 429', '429 Too Many Requests', 'HTTP/2 429', 'status code: 429', 'API Error: 429',
    '429', '429 rate limit', 'rate_limit_error', 'You’ve hit your limit', 'insufficient_quota',
    '{"type":"rate_limit_error"}', 'Rate limit reached for the selected model',
    'You exceeded your current quota', 'Usage limit reached',
  ]) assert.equal(classifyError(message), 'rate_limit', message);
  assert.equal(classifyError('HTTP 401'), 'auth');
});

test('bare counts and filenames mentioning rate limits are ordinary failures', () => {
  for (const message of [
    '429 files failed',
    '429.js failed to parse',
    'Cannot open rate-limit.json',
    'Build failed\n429 bytes required',
    'Missing src/rate_limit_error.js',
    'Could not load insufficient_quota.conf',
  ]) assert.equal(classifyError(message), 'provider', message);
});

for (const [codexWeight, primary, other] of [[100, 'codex', 'claude'], [0, 'claude', 'codex']]) {
  test(`automatic routing never dispatches to zero-weight ${other}`, () => {
    const options = { ready, settings: { ...DEFAULTS, codexWeight }, usage: {} };
    assert.equal(chooseProvider(options), primary);
    assert.throws(() => chooseProvider({ ...options, ready: { [other]: ready[other] } }), /unavailable/);
    assert.throws(() => chooseProvider({ ...options, limits: { [primary]: { until: Infinity } } }), /unavailable/);
    assert.equal(chooseProvider({ ...options, requested: other }), other);
  });

  test(`a rate limit on ${primary} stops the run when ${other} has zero weight`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-routing-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = new Store(path.join(root, 'data'));
    store.saveSettings({ codexWeight });
    const calls = [];
    const conductor = new Conductor(store, () => {}, {
      connections: async () => ready,
      invoke: async provider => {
        calls.push(provider);
        return { text: '', error: 'Rate limit reached', errorType: 'rate_limit' };
      },
    });
    const run = await conductor.run({ root, mode: 'solo', provider: 'auto', task: 'Read the docs' });
    assert.equal(run.status, 'failed');
    assert.deepEqual(calls, [primary]);
    assert.ok(store.limits()[primary].until > Date.now());
  });
}
