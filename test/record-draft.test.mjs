import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftWrites, observeWrites } from '../dist/record-draft.js';
import { matchesWritePlan } from 'stateprint/record';

function response(body, {
  data = 'setting=private', url = 'http://localhost/preferences?key=private',
  type = 'application/json', status = 200, method = 'POST',
} = {}) {
  return {
    status: () => status,
    url: () => url,
    headers: () => ({ 'content-type': type }),
    text: async () => JSON.stringify(body),
    request: () => ({
      method: () => method,
      resourceType: () => 'fetch',
      url: () => url,
      headers: () => ({ 'content-type': 'application/x-www-form-urlencoded' }),
      postDataBuffer: () => Buffer.from(data),
    }),
  };
}

const companion = response({ value: true });
const save = response({ result: 'success', message: 'private' }, { data: 'title=private' });

test('pins the observed group while allowing edits in the primary body', async () => {
  const source = draftWrites(await observeWrites([companion, save], 1));
  assert.doesNotMatch(source, /private|localhost|setting|preferences|title/);
  const plan = await observeWrites([companion, save], 1);
  const matches = (responses, primary = 1) => matchesWritePlan(responses, primary, plan);
  assert.equal(await matches([companion, response({ result: 'success' }, { data: 'title=other' })]), true);
  assert.equal(await matches([companion, save], 0), false);
  assert.equal(await matches([save, companion]), false);
  assert.equal(await matches([save]), false);
  assert.equal(await matches([companion, save, save]), false);
  for (const change of [
    { url: 'http://localhost/preferences?key=other' },
    { url: 'http://localhost/other?key=private' },
    { url: 'http://localhost:8080/preferences?key=private' },
    { method: 'PUT' }, { status: 202 }, { data: 'setting=other' }, { type: 'text/plain' },
  ]) assert.equal(await matches([response({ value: true }, change), save]), false);
  for (const body of [{}, { value: false }, { value: true, error: 'failed' }, { ok: true }])
    assert.equal(await matches([response(body), save]), false);
});

test('declines failed or ambiguous JSON without copying details into a draft', async () => {
  for (const body of [
    null, [], { status: 'denied' }, { result: 'error' }, { success: false },
    { ok: false }, { failed: true }, { errors: ['private'] }, { value: 'private' },
  ]) assert.match(await observeWrites([companion, response(body)], 1), /^Write 2:/);
  const status = await observeWrites([response({ status: 'active' }), save], 1);
  assert.match(status, /Write 1: .*"status"/);
  assert.doesNotMatch(status, /active/);
  assert.match(await observeWrites([save], 0), /primary/);
  assert.match(await observeWrites([companion, save], 2), /primary/);
});

test('accepts empty error collections alongside an explicit success', async () => {
  for (const errors of [[], {}])
    assert.match(draftWrites(await observeWrites([response({ success: true, errors }), save], 1)), /success=true/);
});

test('explains unavailable or oversized JSON without printing the response', async () => {
  for (const [text, reason] of [
    [async () => { throw new Error('private'); }, /Could not read/],
    [async () => 'private', /Could not read/],
    [async () => 'private'.repeat(40000), /size limit/],
  ]) {
    const message = await observeWrites([{ ...companion, text }, save], 1);
    assert.match(message, reason);
    assert.doesNotMatch(message, /private/);
  }
});

test('a reviewed plan still requires matching responses and explicit application approval', async () => {
  const responses = [companion, save];
  const plan = { ...await observeWrites(responses, 1), id: 'one' };
  const { reviewWrites } = await import('stateprint/record');
  const { reviewId, reviewed } = await import('../dist/record-draft.js');
  const id = reviewId(plan, plan.id);
  assert.equal(reviewed(reviewWrites(plan, undefined), id), false);
  assert.equal(reviewed(reviewWrites({ ...plan, primary: 0 }, () => true), id), false);
  for (const result of [false, 'true', undefined, true]) {
    const check = reviewWrites(plan, async () => result);
    assert.equal(reviewed(check, id), true);
    assert.equal(await check(responses, 1), result === true);
    assert.equal(await check([response({ error: true }), save], 1), false);
  }
});

test('pins an explicit primary JSON status without accepting other errors or printing its value', async () => {
  const { statusDigest } = await import('../dist/record-draft.js');
  const status = statusDigest('publish');
  const primary = response({ status: 'publish' });
  const plan = await observeWrites([primary, companion], 0, status);
  assert.doesNotMatch(draftWrites(plan), /publish/);
  assert.equal(await matchesWritePlan([primary, companion], 0, plan), true);
  for (const body of [{}, { status: 'ok' }, { status: 'Publish' }, { status: 'publish', errors: ['x'] },
    { status: 'publish', success: false }, { status: true }]) {
    assert.equal(await matchesWritePlan([response(body), companion], 0, plan), false);
  }
  assert.match(await observeWrites([primary, primary], 0, status), /^Write 2:/);
  assert.match(await observeWrites([response({}, { status: 204 }), companion], 0, status), /^Write 1:/);
});
