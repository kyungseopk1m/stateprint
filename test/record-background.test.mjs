import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectBackground, inspectForm, inspectRecording } from '../dist/record.js';
import { backgroundRule, wordpressPostLock } from '../dist/record-background.js';

const origin = 'http://localhost';
const form = { path: '/lock', fields: { action: 'heartbeat', id: '42', tick: /[0-9]+/ } };

test('binds a background rule to the complete form, origin and main frame', () => {
  const rule = backgroundRule(form, origin);
  const page = { mainFrame: () => frame };
  const frame = {};
  const request = {
    method: () => 'POST',
    url: () => origin + form.path,
    redirectedFrom: () => null,
    resourceType: () => 'xhr',
    frame: () => frame,
    headers: () => ({ 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' }),
    postData: () => 'action=heartbeat&id=42&tick=10',
  };
  assert.ok(rule.matches(request, page));
  for (const [reason, change] of [
    ['method', { method: () => 'PUT' }],
    ['destination', { url: () => origin + '/lock?save' }],
    ['destination', { url: () => origin + ':3000/lock' }],
    ['source', { redirectedFrom: () => request }],
    ['source', { resourceType: () => 'document' }],
    ['source', { frame: () => ({}) }],
    ['body', { headers: () => ({ 'content-type': 'text/plain' }) }],
    ['fields', { postData: () => request.postData() + '&id=42' }],
    ['value', { postData: () => request.postData() + 'x' }],
    ['fields', { postData: () => 'action=heartbeat&id=42&id=42' }],
  ]) {
    const changed = { ...request, ...change };
    assert.equal(rule.matches(changed, page), false);
    assert.equal(rule.mismatch(changed, page), reason);
  }
  assert.equal(rule.digest, backgroundRule({ ...form, fields: { tick: /[0-9]+/, id: '42', action: 'heartbeat' } }, origin).digest);
  assert.throws(() => backgroundRule({ ...form, fields: { ...form.fields, tick: /./g } }, origin));
});

test('requires an explicit decimal post ID for a reviewed lock', () => {
  for (const id of [0, 42, '0', '042', '', '1.0', ' 42', /42/, '42\n', '1'.repeat(21)])
    assert.throws(() => wordpressPostLock(id), /post ID/);
  assert.equal(wordpressPostLock('42').fields['data[wp-refresh-post-lock][post_id]'], '42');
});

test('inspections explain the minimum Playwright version before navigating', async () => {
  const context = {
    newPage: async () => ({ setDefaultTimeout() {}, locator: () => ({}), async close() {} }),
  };
  const original = { url: origin, fields: ['a', 'b'].map(css => ({ css, before: 'a', after: 'b' })), keys: ['a', 'b'] };
  await assert.rejects(inspectRecording(context, original, () => ({})), /Playwright 1.34/);
  await assert.rejects(inspectForm(context, origin, 'form'), /Playwright 1.34/);
  await assert.rejects(inspectBackground(context, origin, 100), /Playwright 1.34/);
});
