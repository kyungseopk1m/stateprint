import { writeFileSync } from 'node:fs';
import type { FullResult, Reporter, TestCase, TestResult } from 'playwright/types/testReporter';
import { ConcurrentEditError } from './concurrent.js';
import { WriteConflict } from './record.js';

const statuses = ['passed', 'failed', 'skipped', 'timedOut', 'timedout', 'interrupted'];

function status(value: string) {
  return statuses.includes(value) ? value : 'unknown';
}

function diagnostic(test: TestCase, result: TestResult) {
  for (const side of ['first', 'second'] as const) {
    const scenario = `stale:${side}` as const;
    if (test.title !== 'lost edit ' + scenario) continue;
    if (result.status === 'failed') {
      const message = result.error?.message;
      for (const code of [409, 412] as const) {
        for (const phase of ['reset', 'first-save', 'second-save'] as const) {
          if (message === String(new WriteConflict(code, phase)))
            return [scenario, `HTTP ${code} · ${phase}`];
        }
      }
      const fields = [side === 'first' ? 'a' : 'b'];
      for (const phase of ['persisted', 'confirmation'] as const) {
        const error = new ConcurrentEditError('OVERWRITTEN', scenario, fields, phase);
        if (message === String(error)) return [scenario, 'OVERWRITTEN'];
      }
    }
    return [scenario, '—'];
  }
  return ['Other test', '—'];
}

class Summary implements Reporter {
  private rows: string[] = [];

  private globalError = false;

  onError() {
    this.globalError = true;
    console.error(
      'Playwright reported an error outside a test. Check the test selection and setup.',
    );
  }

  printsToStdio() {
    return true;
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const [scenario, message] = diagnostic(test, result);
    const retry = Number.isSafeInteger(result.retry) ? result.retry : '—';
    this.rows.push(
      `<tr><td>${scenario}</td><td>${retry}</td><td>${status(result.status)}</td><td>${message}</td></tr>`,
    );
  }

  async onEnd(result: FullResult) {
    const html = `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stateprint replay</title>
<style>
body{max-width:42em;margin:4em auto;padding:0 1em;font:1em/1.5 system-ui;color:#142748}
h1{font-size:1.5em}table{width:100%;text-align:left;border-collapse:collapse}
th,td{padding:.5em;border-bottom:1px solid #ccd7e5}th{background:#eaf4ff}
</style>
<h1>Stateprint replay · ${status(result.status)}</h1>
${this.globalError ? '<p>Playwright reported an error outside a test.</p>' : ''}
<table>
<thead><tr><th>Case</th><th>Retry</th><th>Result</th><th>Diagnostic</th></tr></thead>
<tbody>${this.rows.join('\n')}</tbody>
</table>
<p>One row per attempt. A dash means no recognized diagnostic.</p>
</html>\n`;
    try {
      writeFileSync('stateprint-report.html', html, { flag: 'wx', mode: 0o600 });
      console.error(`Stateprint replay ${status(result.status)} · stateprint-report.html`);
    } catch {
      console.error(
        'Could not create stateprint-report.html. Choose a writable directory with no existing report.',
      );
      if (result.status === 'passed') return { status: 'failed' as const };
    }
  }
}

export = Summary;
