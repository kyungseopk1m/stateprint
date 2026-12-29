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
