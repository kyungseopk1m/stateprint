import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Summary from 'stateprint/summary';
import { WriteConflict } from 'stateprint/record';

function temp(t) {
  const old = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-summary-'));
  process.chdir(dir);
  t.after(() => {
    process.chdir(old);
    rmSync(dir, { recursive: true, force: true });
  });
}

test('only writes known diagnostics and fixed labels to the summary', async (t) => {
  temp(t);
  const reporter = new Summary();
  const privateText = '<script>private</script>';
  const result = {
    retry: 1,
    status: 'failed',
    error: { message: privateText },
    attachments: [{ name: privateText }],
    stdout: [privateText],
    stderr: [privateText],
    steps: [{ title: privateText }],
  };
  reporter.onError(result.error);
  reporter.onTestEnd({ title: privateText }, result);
  reporter.onTestEnd(
    { title: 'lost edit stale:first' },
    {
      ...result,
      error: { message: 'OVERWRITTEN ' + privateText },
    },
  );
  for (const code of [409, 412]) {
    reporter.onTestEnd(
      { title: 'lost edit stale:second' },
      {
        ...result,
        error: { message: String(new WriteConflict(code, 'reset')) },
      },
    );
  }
  reporter.onTestEnd({ title: privateText }, { status: privateText, retry: privateText });
  await reporter.onEnd({ status: 'failed' });
  const html = readFileSync('stateprint-report.html', 'utf8');
  assert.doesNotMatch(html, /private|<script|OVERWRITTEN/);
  assert.match(html, /error outside a test/);
  assert.match(html, /Other test<\/td><td>1/);
  assert.match(html, /HTTP 409 · reset/);
  assert.match(html, /HTTP 412 · reset/);
});

test('fails the run if the summary would replace another file', async (t) => {
  temp(t);
  writeFileSync('stateprint-report.html', 'previous');
  const reporter = new Summary();
  assert.deepEqual(await reporter.onEnd({ status: 'passed' }), { status: 'failed' });
  assert.equal(await reporter.onEnd({ status: 'interrupted' }), undefined);
  assert.equal(readFileSync('stateprint-report.html', 'utf8'), 'previous');
});

test('explains each exact save mismatch once and keeps failed attempts after a retry', async t => {
  temp(t);
  const reporter = new Summary();
  const first = { title: 'lost edit stale:first' };
  const second = { title: 'lost edit stale:second' };
  const failure = message => ({ retry: 0, status: 'failed', error: { message } });
  const mismatch = 'ConcurrentEditError: stale:first FIRST_SAVE_MISMATCH (persisted) ["a"]';
  reporter.onTestEnd(first, failure(mismatch));
  reporter.onTestEnd(first, failure(mismatch));
  reporter.onTestEnd(first, { retry: 1, status: 'passed' });
  reporter.onTestEnd(second, failure(mismatch));
  reporter.onTestEnd(first, failure('ConcurrentEditError: stale:first SECOND_SAVE_MISMATCH (persisted) ["b"]'));
  reporter.onTestEnd(second, failure('ConcurrentEditError: stale:second SECOND_SAVE_MISMATCH (persisted) ["a"]'));
  reporter.onTestEnd(second, failure('ConcurrentEditError: stale:second SECOND_SAVE_MISMATCH (confirmation) ["b","a"]'));
  reporter.onTestEnd(second, failure('ConcurrentEditError: stale:second SECOND_SAVE_MISMATCH (persisted) ["private"]'));
  reporter.onTestEnd(first, failure(mismatch + ' private'));
  await reporter.onEnd({ status: 'passed' });
  const html = readFileSync('stateprint-report.html', 'utf8');
  assert.match(html, /Stateprint replay · passed/);
  assert.match(html, /<td>1<\/td><td>passed<\/td>/);
  assert.equal(html.match(/<td>First save mismatch/g).length, 2);
  assert.equal(html.match(/<td>Second save mismatch/g).length, 3);
  assert.equal(html.match(/<li>/g).length, 2);
  assert.doesNotMatch(html, /private|ConcurrentEditError|OVERWRITTEN/);
});

test('reports an empty run without implying that an edit passed', async t => {
  temp(t);
  await new Summary().onEnd({ status: 'passed' });
  const html = readFileSync('stateprint-report.html', 'utf8');
  assert.match(html, /No test attempts reported/);
  assert.doesNotMatch(html, /<table>|What to check|stale:first/);
});
