import { writeFileSync } from 'node:fs';
import type { FullResult, Reporter, TestCase, TestResult } from 'playwright/types/testReporter';
import { ConcurrentEditError } from './concurrent.js';
import { WriteConflict } from './record.js';

const statuses = ['passed', 'failed', 'skipped', 'timedOut', 'timedout', 'interrupted'];

function status(value: string) {
  return statuses.includes(value) ? value : 'unknown';
}

function diagnostic(test: TestCase, result: TestResult): [string, string, string?] {
  for (const side of ['first', 'second'] as const) {
    const scenario = `stale:${side}` as const;
    if (test.title !== 'lost edit ' + scenario) continue;
    if (result.status === 'failed') {
      const message = result.error?.message;
      for (const code of [409, 412] as const) {
        for (const phase of ['reset', 'first-save', 'second-save'] as const) {
          if (message === String(new WriteConflict(code, phase)))
            return [scenario, `HTTP ${code} · ${phase}`, 'The server refused a write. Check the stored values before retrying.'];
        }
      }
      const [earlier, later] = side === 'first' ? ['a', 'b'] as const : ['b', 'a'] as const;
      for (const phase of ['persisted', 'confirmation'] as const) {
        if (message === String(new ConcurrentEditError('OVERWRITTEN', scenario, [earlier], phase)))
          return [scenario, 'OVERWRITTEN', 'The stale save reverted the field saved by the first tab.'];
        for (const fields of [[earlier], [later], [earlier, later]]) {
          if (message === String(new ConcurrentEditError('FIRST_SAVE_MISMATCH', scenario, fields, phase)))
            return [scenario, 'First save mismatch', 'The first save did not leave the expected values. Check it before testing the stale tab.'];
          const second = new ConcurrentEditError('SECOND_SAVE_MISMATCH', scenario, fields, phase);
          if (message === String(second))
            return [scenario, 'Second save mismatch', 'The final values differed. Check for a rejected or partial save.'];
        }
      }
    }
    return [scenario, '—'];
  }
  return ['Other test', '—'];
}

class Summary implements Reporter {
  private rows: string[] = [];

  private notes = new Set<string>();

  private hasReplay = false;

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
    const [scenario, message, note] = diagnostic(test, result);
    if (scenario !== 'Other test') this.hasReplay = true;
    if (note) this.notes.add(`<li><strong>${message}</strong> · ${note}</li>`);
    const retry = Number.isSafeInteger(result.retry) ? result.retry : '—';
    this.rows.push(
      `<tr><td>${scenario}</td><td>${retry}</td><td>${status(result.status)}</td><td>${message}</td></tr>`,
    );
  }

  async onEnd(result: FullResult) {
    const notes = Array.from(this.notes).join('\n');
    const html = `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stateprint replay</title>
<style>
body{max-width:46rem;margin:clamp(1rem,6vw,4rem) auto;padding:0 1rem;font:1rem/1.55 system-ui;color:#142748}
h1{font-size:clamp(1.2rem,4vw,1.6rem);line-height:1.3;margin:0;display:flex;align-items:center;gap:.65rem}
h2{font-size:1.05rem;margin-top:2rem}
svg{flex:none}
p{font-size:.925rem;color:#465977}
table{width:100%;text-align:left;border-collapse:collapse;margin-top:1.5rem}
th,td{padding:.65rem .5rem;border-bottom:1px solid #ccd7e5}
th{background:#eaf4ff}
td:last-child{font-weight:600}
ul{list-style:none;padding:0}
li{margin:.7rem 0}
@media(max-width:32rem){body{padding:0 .65rem}th,td{padding:.55rem .25rem;font-size:.8rem}td:last-child{overflow-wrap:anywhere}td:nth-child(2){max-width:4em;overflow-wrap:anywhere}}
</style>
<h1><svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
<rect width="32" height="32" rx="9" fill="#007AFF"/>
<path d="M6 12.5 16 7l10 5.5L16 18Z" fill="white"/>
<path d="m7 18.5 9 5 9-5" fill="none" stroke="#BCEBFF" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/>
</svg>Stateprint replay · ${status(result.status)}</h1>
${this.globalError ? '<p>Playwright reported an error outside a test.</p>' : ''}
${this.rows.length ? `<table>
<thead><tr><th>Case</th><th>Retry</th><th>Result</th><th>Diagnostic</th></tr></thead>
<tbody>${this.rows.join('\n')}</tbody>
</table>
<p>One row per attempt. A dash means no recognized diagnostic.${this.hasReplay
  ? ' In stale:first, the first recorded field was scheduled to save first. In stale:second, the order was reversed.'
  : ''}</p>` : '<p>No test attempts reported.</p>'}
${notes ? `<h2>What to check</h2><ul>${notes}</ul>` : ''}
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
