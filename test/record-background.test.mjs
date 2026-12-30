import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundRule } from '../dist/record-background.js';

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
  for (const change of [
    { method: () => 'PUT' },
    { url: () => origin + '/lock?save' },
    { url: () => origin + ':3000/lock' },
    { redirectedFrom: () => request },
    { resourceType: () => 'document' },
    { frame: () => ({}) },
    { headers: () => ({ 'content-type': 'text/plain' }) },
    { postData: () => request.postData() + '&id=42' },
    { postData: () => request.postData() + 'x' },
    { postData: () => 'action=heartbeat&id=42&id=42' },
  ]) assert.equal(rule.matches({ ...request, ...change }, page), false);
  assert.equal(rule.digest, backgroundRule({ ...form, fields: { tick: /[0-9]+/, id: '42', action: 'heartbeat' } }, origin).digest);
  assert.throws(() => backgroundRule({ ...form, fields: { ...form.fields, tick: /./g } }, origin));
});
