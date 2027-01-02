import { projectPlaywright } from './record-runner.js';
import { resolve, relative, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { accessSync, constants, existsSync, lstatSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { SaveMismatch, SaveRejected } from './record-mismatch.js';
import { settleDelay } from './record-timing.js';
import { backgroundRule } from './record-background.js';
import { randomUUID } from 'node:crypto';
import { encodeRecording, loadRecording } from './record-file.js';
import { draftWrites, observeWrites, reviewed, reviewId, statusDigest } from './record-draft.js';
import type { VerifyWrites } from './record-batch.js';
import { writeSpec } from './spec-file.js';
import {
  capture,
  inspectBackground,
  inspectForm,
  inspectRecording,
  checkSave,
  leftover,
  replay,
  localUrl,
  RecordingError,
  WriteConflict,
  type RecordedPair,
} from './record.js';
import { ConcurrentEditError, type EditCase } from './concurrent.js';

function regression(
  recording: Awaited<ReturnType<typeof capture>>['recording'],
  lost: EditCase[],
  driverPath: string,
  hasOpen: boolean,
  blockWorkers: boolean,
  runner: string,
) {
  const hooks = [recording.batch && 'verifyWrites', recording.beforeSave && 'beforeSave',
    recording.drupalNodeId && 'drupalNodeId', recording.background && 'backgroundForm']
    .filter(Boolean).join(', ');
  const helpers = [hasOpen && 'open', recording.requiresReader && 'read', hooks]
    .filter(Boolean).join(', ');
  const driver = JSON.stringify(driverPath);
  const esm = driverPath.endsWith('.mjs');
  const imports = helpers && !esm ? `import { ${helpers} } from ${driver};\n` : '';
  const load = helpers && esm ? `  const { ${helpers} } = await import(${driver});\n` : '';
  const guard = hasOpen
    ? "  if (typeof open !== 'function') throw new Error('An open helper is required.');\n"
    : '';
  const args = [hasOpen ? 'open' : 'undefined', recording.requiresReader ? 'read' : 'undefined'];
  if (hooks) args.push('undefined', `{ ${hooks} }`);
  while (args.at(-1) === 'undefined') args.pop();
  const cases = lost.map(
    (scenario) => `test('lost edit ${scenario}', async ({ context }) => {
${load}${guard}  await replay(context, recording, '${scenario}'${args.map((arg) => ', ' + arg).join('')});
});`,
  );
  return `// Review the captured values. Use only on a disposable record with one worker.
import { test } from '${runner}';
import { replay } from 'stateprint/record';
${imports}
const recording: Parameters<typeof replay>[1] = ${JSON.stringify(recording, null, 2)};

${blockWorkers ? "test.use({ serviceWorkers: 'block' });\n" : ''}test.describe.configure({ mode: 'default' });
${cases.join('\n\n')}
`;
}

async function ask(prompt: string, interrupt: AbortController) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await new Promise<string | null>((done) => {
      rl.once('close', () => done(null));
      rl.once('SIGINT', () => interrupt.abort());
      rl.question(prompt, { signal: interrupt.signal }).then(done, () => done(null));
    });
  } finally {
    rl.close();
  }
}

function summary({ recording, target }: Awaited<ReturnType<typeof capture>>) {
  const { fields, button, buttonCss, buttonScope, method } = recording;
  const selector = buttonCss ?? (buttonScope && buttonScope + ' containing both fields');
  const q = JSON.stringify;
  return `
Fields
${fields.map((f) => `  ${f.css}  ${q(f.before)} -> ${q(f.after)}`).join('\n')}
Save
  ${q(button)}${selector ? ` (${selector})` : ''} sends ${method} ${target}${recording.batch ? '\nWrites per save: ' + recording.batch.steps.length : ''}

Stateprint will now save this record up to 12 more times, switching both
fields between these values. It does not restore the original values.
Continue? [y/N] `;
}

export async function record(args: string[]) {
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      run: { type: 'boolean' },
      reverse: { type: 'boolean' },
      'inspect-recording': { type: 'string' },
      'inspect-form': { type: 'string' },
      'inspect-background': { type: 'string' },
      'check-save': { type: 'boolean' },
      write: { type: 'string' },
      json: { type: 'boolean' },
      driver: { type: 'string' },
      helpers: { type: 'string' },
      'save-recording': { type: 'string' },
      resume: { type: 'string' },
      'expect-status': { type: 'string' },
      'draft-writes': { type: 'string' },
      'settle-ms': { type: 'string' },
      'storage-state': { type: 'string' },
      'block-service-workers': { type: 'boolean' },
      'ignore-https-errors': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help) {
    console.log(`Usage: stateprint record <loopback-url> --run [options]

Use a disposable record. Edit two fields and save once in Chromium.
After confirmation, Stateprint saves repeatedly to test both edit orders.
Recordings and tests contain the URL and field values. Keep them private.

Replay
  --helpers file.mjs       Use trusted helpers while you edit interactively
  --driver file.mjs        Run a trusted edit headlessly without confirmation
  --reverse                Start with the second field
  --write lost.spec.ts     Write a new test for confirmed overwrites

Check one save without replay
  --driver file.mjs --check-save
                           Check multiple effects with saveCheck and read

Reuse an edit with a read helper
  --save-recording r.json  Save the demonstration and stop before replay
  --resume r.json          Replay a saved edit without demonstrating it again
  --draft-writes plan.mjs  Draft verifyWrites for review and stop after the edit
  --expect-status value    Require a primary JSON status with --draft-writes

Inspect without calling edit (the app or opener can still write)
  --inspect-recording r.json  Compare the editor and storage with a recording
                              Use the original --helpers or --driver with read

Inspect with optional --helpers and no --driver
  --inspect-form css          Compare hidden IDs across two visits
  --inspect-background ms     Observe background requests for 1 to 60000 ms

Browser and output
  --storage-state file     Load saved Playwright sign-in state
  --settle-ms ms           Wait for writes to settle (350 to 10000 ms)
  --block-service-workers  Block service workers in the browser context
  --ignore-https-errors    Allow a local HTTPS certificate error
  --json                   Print a machine-readable report
  -h, --help               Show this help

Example
  stateprint record http://localhost:3000/profile --run --write lost.spec.ts`);
    return;
  }
  if (positionals.length !== 1 || !v.run)
    throw new Error('Use record <loopback-url> --run with disposable data.');
  if (Object.values(v).some((value) => typeof value === 'string' && !value.trim()))
    throw new Error('Options require non-empty values.');
  const duration = v['inspect-background'];
  const form = v['inspect-form'];
  const inspection = v['inspect-recording'];
  const inspect = form || duration || inspection;
  if (inspection && (form || duration || (!v.helpers && !v.driver)))
    throw new Error('Use --inspect-recording with the original helpers and no other inspection.');
  if (v.reverse && (inspect || v['check-save'] || v['draft-writes'] || v['save-recording']))
    throw new Error('Use --reverse only when replaying both save orders.');
  if (inspect && ((duration && form) || (v.driver && !inspection) || v.write || v.resume || v['draft-writes'] ||
      v['save-recording'] || v['expect-status'] || (v['settle-ms'] && !inspection) || v['check-save']))
    throw new Error('Choose one inspection with no edit or recording options.');
  if (duration && (!/^[1-9][0-9]*$/.test(duration) || Number(duration) > 60000))
    throw new Error('Use --inspect-background with 1 to 60000 milliseconds.');
  const check = v['check-save'];
  if (check && (!v.driver || v.write || v.resume || v['draft-writes'] || v['save-recording'] || v['expect-status']))
    throw new Error('Use --check-save with --driver and no recording or output options.');
  if (v.driver && v.helpers) throw new Error('Choose either --helpers or --driver.');
  if (!inspect && !v.driver && !process.stdin.isTTY)
    throw new Error('Use a terminal for interactive recording or provide --driver for automation.');
  const delay = v['settle-ms'] === undefined ? undefined : settleDelay(Number(v['settle-ms']));
  const url = localUrl(positionals[0]!).href;
  if (v.write !== undefined && (!v.write.endsWith('.spec.ts') || existsSync(v.write)))
    throw new Error('Choose a new .spec.ts path.');
  const draft = v['draft-writes'];
  const status = v['expect-status'];
  if (status && (!draft || !/^[a-z][a-z0-9_-]{0,63}$/i.test(status)))
    throw new Error('Use --expect-status with --draft-writes and a short status name.');
  if (draft && v.write) throw new Error('Choose either --draft-writes or --write.');
  if (draft && (!draft.endsWith('.mjs') || lstatSync(draft, { throwIfNoEntry: false })))
    throw new Error('Choose a new .mjs path for --draft-writes.');
  const save = v['save-recording'];
  if ((save && v.write) || (v.resume && (draft || save)))
    throw new Error('Use --save-recording when recording and --write when resuming.');
  if (save && (!save.endsWith('.json') || lstatSync(save, { throwIfNoEntry: false })))
    throw new Error('Choose a new .json path for --save-recording.');
  for (const output of [draft ?? v.write, save]) {
    if (!output) continue;
    const parent = dirname(resolve(output));
    if (!statSync(parent, { throwIfNoEntry: false })?.isDirectory())
      throw new Error('Choose an existing output directory.');
    accessSync(parent, constants.W_OK);
  }
  const { local, runner } = projectPlaywright('record', v.write);
  const { chromium } = local('playwright') as typeof import('playwright');
  const file = v.driver ?? v.helpers;
  const driver = file ? await import(pathToFileURL(resolve(file)).href) : undefined;
  if (check && (!driver?.saveCheck || typeof driver.read !== 'function'))
    throw new Error('Export saveCheck and read for --check-save.');
  if (check && ['beforeSave', 'verifyWrites', 'backgroundForm', 'isRejected', 'drupalNodeId'].some(key => key in driver))
    throw new Error('Use only open, edit, read and saveCheck for --check-save.');
  if (!inspect && !check && driver?.saveCheck) throw new Error('Use --check-save with a saveCheck driver.');
  const input = v.resume ?? inspection;
  const edit = v.driver && !input ? driver.edit : undefined;
  if (v.driver && !input && typeof edit !== 'function') throw new Error('Export edit(page) from the driver.');
  if (driver?.open != null && typeof driver.open !== 'function')
    throw new Error('Export open(page) as a function.');
  if (driver && 'read' in driver && typeof driver.read !== 'function')
    throw new Error('Export read(request, url) as a function.');
  if (driver && 'isRejected' in driver && (typeof driver.isRejected !== 'function' || !driver.read))
    throw new Error('Export isRejected(response) with a read helper.');
  if (driver && 'verifyWrites' in driver && (typeof driver.verifyWrites !== 'function' || !driver.read))
    throw new Error('Export verifyWrites(responses, primary) with a read helper.');
  if (driver && 'beforeSave' in driver && typeof driver.beforeSave !== 'function')
    throw new Error('Export beforeSave(page) as a function.');
  if (v.helpers && !(inspect && driver.backgroundForm) && !driver.open && !driver.read && !driver.beforeSave)
    throw new Error('Export open(page), beforeSave(page) or read(request, url) for --helpers.');
  if (draft && (!driver?.read || driver.verifyWrites))
    throw new Error('Use --draft-writes with a read helper and no existing verifyWrites.');
  if (save && (!driver?.read || driver.verifyWrites))
    throw new Error('Saving a recording requires read and no existing verifyWrites.');
  const blockWorkers = !!v['block-service-workers'];
  const options = { open: !!driver?.open, blockWorkers, ignoreHTTPSErrors: !!v['ignore-https-errors'] };
  const saved = input ? loadRecording(input, url, options, delay) : undefined;
  const rule = backgroundRule(driver?.backgroundForm, new URL(url).origin);
  if (!inspect && rule && !driver?.read) throw new Error('Use a read helper with a background form.');
  if (saved) {
    if (driver?.drupalNodeId !== saved.recording.drupalNodeId)
      throw new Error('Resume with the recorded Drupal node ID.');
    if (rule?.digest !== saved.recording.background)
      throw new Error('Resume with the same background form.');
    if (!driver?.read || (!inspection && !!saved.recording.beforeSave !== !!driver.beforeSave))
      throw new Error('Resume with read and the original save hooks.');
    if (!inspection && (saved.review ? !reviewed(driver.verifyWrites, saved.review) : driver.verifyWrites))
      throw new Error('Use the reviewed verifyWrites from the matching draft for grouped writes only.');
  }
  let review: string | undefined;
  let source: string | undefined;
  let draftFailure: string | undefined;
  const collect: VerifyWrites = async (responses, primary) => {
    const plan = await observeWrites(responses, primary, status && statusDigest(status));
    if (typeof plan === 'string') {
      draftFailure = plan;
      return false;
    }
    const id = save ? randomUUID() : undefined;
    if (id) review = reviewId(plan, id);
    source = draftWrites(plan, id);
    return true;
  };
  let backgroundWrites = 0;
  const hooks = {
    drupalNodeId: driver?.drupalNodeId,
    beforeSave: driver?.beforeSave,
    isRejected: driver?.isRejected,
    verifyWrites: draft ? collect : driver?.verifyWrites,
    backgroundForm: driver?.backgroundForm,
    onBackgroundWrite() { backgroundWrites++; },
  };
  const interrupt = new AbortController();
  const { signal } = interrupt;
  // Closing the context stops further saves. A second Ctrl+C exits at once.
  const stop = () => interrupt.abort();
  process.once('SIGINT', stop);
  const browser = await chromium.launch({ headless: !!v.driver || !!inspect, handleSIGINT: false }).catch((error) => {
    process.off('SIGINT', stop);
    throw error;
  });
  let stage = 'setup';
  const lost: EditCase[] = [];
  const results: { scenario: EditCase; outcome: 'preserved' | 'overwritten'; retriedAfter?: number | undefined }[] = [];
  const slow = '\nA slow save may still finish after this check.';
  const cancelled = new Error('Cancelled.');
  const newContext = () =>
    browser.newContext({
      ...(v['storage-state'] ? { storageState: v['storage-state'] } : {}),
      ...(blockWorkers && { serviceWorkers: 'block' as const }),
      ignoreHTTPSErrors: options.ignoreHTTPSErrors,
    });
  let context: Awaited<ReturnType<typeof newContext>> | undefined;
  let captured: Awaited<ReturnType<typeof capture>> | undefined;
  signal.addEventListener('abort', () => {
    process.off('SIGINT', stop);
    (context ?? browser).close().catch(() => {});
  });
  let left: Awaited<ReturnType<typeof leftover>> | null | undefined;
  let readFailure = 'Could not verify the final state.';
  async function readLeft() {
    if (!captured || !context) return null;
    try {
      return await leftover(
        signal.aborted ? await newContext() : context,
        captured.recording,
        driver?.open,
        driver?.read,
        hooks,
      );
    } catch (error) {
      if (error instanceof RecordingError && (
        error.message === 'Unexpected write from a verification tab.' ||
        error.message === 'The record changed while closing the verification tab.'
      ))
        readFailure = error.message;
      return null;
    }
  }
  async function finish(text: string, report: object) {
    const early = signal.aborted;
    if (left === undefined) left = await readLeft();
    if (signal.aborted && !early) {
      process.exitCode = 130;
      text += '\nInterrupted during the final read.';
      report = { ...report, status: 'interrupted' };
    }
    if (process.exitCode === 2 && lost.length && !('results' in report)) {
      report = { ...report, results };
      text += '\nEarlier overwrite: ' + lost.join(', ') + '. No regression was written.';
    }
    if (saved) {
      report = { ...report, resumed: true };
      if (stage !== 'confirm' && [1, 2, 130].includes(Number(process.exitCode))) {
        const recovery = 'Check all side effects and restore the demonstrated state before resuming.';
        text += '\n' + recovery;
        report = { ...report, recovery };
      }
    }
    if (blockWorkers) report = { ...report, serviceWorkers: 'block' };
    if (captured?.recording.matchedBy === 'response') report = { ...report, matchedBy: 'response' };
    if (captured?.recording.batch)
      report = { ...report, writesPerSave: captured.recording.batch.steps.length };
    if (driver?.read) report = { ...report, readSource: 'helper' };
    if (rule) report = { ...report, backgroundWrites };
    if (v.json) return console.log(JSON.stringify({ ...report, left }));
    if (rule) console.log('Background form posts: ' + backgroundWrites);
    if (blockWorkers) console.log('Service workers blocked');
    if (captured?.recording.matchedBy === 'response')
      console.log('Matched fields in the save response');
    if (driver?.read) console.log(v.helpers ? 'Read source: helper' : 'Read source: driver helper');
    console.log(text);
    console.log(
      left
        ? 'Left in the record, not restored\n' +
            left
              .map((state, i) => {
                const label = 'mismatch' in report ? `Field ${i + 1}  ` : '';
                return `  ${label}${captured!.recording.keys[i]}  ${state}`;
              })
              .join('\n')
        : 'Could not read what is left in the record. Check it before using it again.',
    );
  }
  try {
    signal.throwIfAborted();
    context = await newContext();
    if (inspection && saved) {
      stage = 'inspect-recording';
      const report = await inspectRecording(context, saved.recording, driver.read, driver);
      signal.throwIfAborted();
      const matches = report.stored.every(value => value === 'demonstrated') && report.agree.every(Boolean);
      if (!matches) process.exitCode = 3;
      if (v.json) return console.log(JSON.stringify({ status: 'observed', ...report }));
      for (const [i, state] of report.editor.entries()) {
        const note = report.agree[i] ? '' : ' (different values)';
        console.log('Field ' + (i + 1) + ': editor ' + state + ', storage ' + report.stored[i] + note);
      }
      console.log(matches ? 'Both demonstrated values match. Check other side effects before replay.'
        : 'Check the editor and restore both demonstrated values before replay.');
      return;
    }
    if (form) {
      stage = 'inspect-form';
      const report = await inspectForm(context, url, form, driver);
      signal.throwIfAborted();
      if (report.hiddenIds === 'changed') process.exitCode = 3;
      if (v.json) return console.log(JSON.stringify({ status: 'observed', ...report }));
      console.log('Hidden ID fields: ' + report.hiddenIds + ' (' + report.counts.join(' then ') + ').');
      console.log(report.hiddenIds === 'changed'
        ? 'Form replay may block the next save. Check the record and how the app submits these IDs.'
        : 'This does not check what changes on submission.');
      return;
    }
    if (duration) {
      stage = 'inspect-background';
      const report = await inspectBackground(context, url, Number(duration), driver);
      signal.throwIfAborted();
      if (v.json) return console.log(JSON.stringify({ status: 'observed', ...report }));
      console.log('Write requests observed: ' + report.writes);
      if (report.matched !== undefined) {
        console.log('Matched the supplied background form: ' + report.matched);
        for (const [reason, count] of Object.entries(report.mismatches ?? {}))
          console.log('  Mismatch (' + reason + '): ' + count);
        return;
      }
      console.log(report.candidate
        ? 'Review the WordPress heartbeat payload before using wordpressPostLock from stateprint/record. No requests excluded.'
        : 'No known background form identified.');
      return;
    }
    if (check) {
      stage = 'check-save';
      const result = await checkSave(context, url, driver, delay);
      if (signal.aborted) {
        process.exitCode = 130;
        const editStarted = result.status !== 'inconclusive' || result.editStarted;
        return await finish('check-save interrupted' + (editStarted ? slow : '\nThe edit did not start.'), {
          status: 'interrupted', stage, editStarted,
        });
      }
      process.exitCode = result.status === 'saved' ? 0 : result.status === 'inconclusive' ? 2 : 3;
      if (v.json) return console.log(JSON.stringify(result));
      if (result.status === 'inconclusive') {
        console.log('Inconclusive: ' + result.reason);
        if (result.evidence) {
          console.log('Stored fields after the edit (cause unconfirmed):');
          for (const [i, effect] of result.evidence.entries()) {
            const receipt = effect.request === 'not-observed' ? 'request not observed'
              : effect.httpStatus === null ? 'no response' : 'HTTP ' + effect.httpStatus;
            console.log('  Effect ' + (i + 1) + ' (' + receipt + '): ' + effect.fields.join(', '));
          }
        }
        if (result.reason === 'INVALID_SAVE_CHECK')
          console.log('Provide a record ID, identify and at least two effects with distinct fields.');
        console.log(result.editStarted
          ? 'Changes may have been saved. Check storage before retrying.'
          : 'The edit did not start.');
        return;
      }
      console.log(result.status);
      for (const [i, effect] of result.effects.entries()) {
        const receipt = effect.httpStatus ? 'HTTP ' + effect.httpStatus : 'no response';
        console.log('  Effect ' + (i + 1) + ' (' + receipt + '): ' + effect.fields.join(', '));
      }
      return;
    }
    stage = 'record';
    captured = saved ? {
      recording: saved.recording,
      target: saved.recording.path + (saved.recording.formQuery ? ' (query omitted)' : ''),
    } : await capture(
      context,
      url,
      edit ??
        (async () => {
          const done = await ask(
            'Change two text fields and save once. Press Enter here after the save completes. ',
            interrupt,
          );
          if (done === null) throw cancelled;
        }),
      driver?.open,
      driver?.read,
      hooks,
    );
    const { recording } = captured;
    if (delay !== undefined) recording.settleMs = delay;
    if (draft || save) {
      stage = 'verify';
      left = await readLeft();
      signal.throwIfAborted();
      if (!left) throw new RecordingError(readFailure);
      if ((draft && !source) || !left.every((value) => value === 'demonstrated'))
        throw new RecordingError('Could not confirm the demonstration. No files written.');
      stage = save ? 'recording' : 'draft';
      let written = false;
      try {
        const data = save && encodeRecording({ recording, options, ...(review && { review }) });
        if (draft && source) {
          stage = 'draft';
          writeSpec(draft, source);
          written = true;
        }
        if (save && data) {
          stage = 'recording';
          writeSpec(save, data);
        }
      } catch {
        process.exitCode = 1;
        const reason = 'Could not create the ' + stage + ' after saving.' +
          (written ? ' The draft was created.' : '');
        return await finish(reason, {
          status: 'inconclusive', stage, written, reason, ...(save && { recordingWritten: false }),
        });
      }
      if (save) return await finish(
        'Saved a private recording with field values. ' + (draft ? 'Review the draft. ' : '') +
          'Resume without resetting the record.',
        { status: draft ? 'drafted' : 'recorded', written, recordingWritten: true, reviewRequired: !!draft },
      );
      return await finish(
        'Drafted verifyWrites after one save. No scenarios ran. Review the draft and reset the record.',
        { status: 'drafted', written: true, reviewRequired: true },
      );
    }
    if (!v.driver) {
      stage = 'confirm';
      if (!/^y(es)?$/i.test((await ask(summary(captured), interrupt))?.trim() ?? '')) throw cancelled;
    }
    let expected: RecordedPair = ['demonstrated', 'demonstrated'];
    const sides = v.reverse ? ['second', 'first'] as const : ['first', 'second'] as const;
    for (const side of sides) {
      for (const mode of ['serial', 'stale'] as const) {
        const scenario = `${mode}:${side}` as const;
        stage = scenario;
        try {
          const { retriedAfter } = await replay(
            context,
            recording,
            scenario,
            driver?.open,
            driver?.read,
            expected,
            hooks,
          );
          expected = ['original', 'original'];
          results.push({ scenario, outcome: 'preserved', retriedAfter });
        } catch (e) {
          if (
            !(e instanceof ConcurrentEditError) ||
            e.code !== 'OVERWRITTEN' ||
            e.confirmed !== true ||
            mode !== 'stale'
          )
            throw e;
          expected = side === 'first' ? ['demonstrated', 'original'] : ['original', 'demonstrated'];
          results.push({ scenario, outcome: 'overwritten' });
          lost.push(scenario);
        }
        if (signal.aborted) throw cancelled;
      }
    }
    stage = 'verify';
    left = await readLeft();
    signal.throwIfAborted();
    if (!left || left[0] !== expected[0] || left[1] !== expected[1]) {
      process.exitCode = 2;
      const reason = left ? 'The result changed on the final read.' : readFailure;
      return await finish(stage + ' ' + reason + slow, {
        status: 'inconclusive',
        stage,
        reason,
        results: results.slice(0, -1),
      });
    }
    stage = 'write';
    let writeFailed = false;
    if (v.write && lost.length) {
      const path = file
        ? './' + relative(dirname(resolve(v.write)), resolve(file)).replaceAll('\\', '/')
        : '';
      const spec = regression(recording, lost, path, !!driver?.open, blockWorkers, runner);
      try {
        writeSpec(v.write, spec);
      } catch {
        writeFailed = true;
        console.error('Could not create the regression file.');
      }
    }
    const status = lost.length ? 'possible-overwrite' : 'preserved';
    process.exitCode = writeFailed ? 1 : lost.length ? 3 : 0;
    const lines = [status + ' (' + recording.method + ')'];
    for (const result of results) {
      if (!result.scenario.startsWith('stale:')) continue;
      const first = result.scenario === 'stale:first' ? 0 : 1;
      const earlier = JSON.stringify(recording.keys[first]);
      const later = JSON.stringify(recording.keys[1 - first]);
      const retry = result.retriedAfter
        ? ' after the app retried (HTTP ' + result.retriedAfter + ')'
        : '';
      const outcome = result.outcome === 'overwritten' ? 'reverted ' + earlier : 'kept ' + earlier;
      lines.push('  Saving ' + later + ' from a stale tab ' + outcome + retry + '.');
    }
    await finish(lines.join('\n'), {
      status,
      method: recording.method,
      results,
      written: !!v.write && !!lost.length && !writeFailed,
    });
  } catch (e) {
    process.exitCode = signal.aborted ? 130 : 2;
    if (inspect) {
      const status = signal.aborted ? 'interrupted' : 'inconclusive';
      const reason = e instanceof RecordingError ? e.message : 'Could not observe the editor.';
      if (v.json) return console.log(JSON.stringify({ status, stage, ...(!signal.aborted && { reason }) }));
      return console.log(signal.aborted ? 'Observation interrupted.' : reason);
    }
    if (signal.aborted)
      return await finish(stage + ' interrupted' + slow, { status: 'interrupted', stage });
    if (e === cancelled) return await finish('cancelled', { status: 'cancelled', stage });
    if (e instanceof WriteConflict)
      return await finish(stage + ' ' + e.message + slow, {
        status: 'conflict',
        stage,
        phase: e.phase,
        httpStatus: e.status,
        reason: e.message,
      });
    if (e instanceof SaveMismatch) {
      const { save, httpStatus, expected, observed } = e.mismatch;
      if (e instanceof SaveRejected) {
        left = await readLeft();
        if (signal.aborted) {
          process.exitCode = 130;
          return await finish(stage + ' interrupted' + slow, { status: 'interrupted', stage });
        }
        if (left && left[0] === observed[0] && left[1] === observed[1])
          return await finish(stage + ' ' + e.message + slow, {
            status: 'rejected',
            stage,
            reason: e.code,
            mismatch: e.mismatch,
          });
      }
      const lines = [
        stage + ' ' + e.code,
        `Save ${save} returned HTTP ${httpStatus}.`,
        'At the failed check, in demonstration order',
        ...observed.map((value, i) => {
          const comparison = value === expected[i] ? 'as expected' : 'expected ' + expected[i];
          return `  Field ${i + 1}  ${value} (${comparison})`;
        }),
        e.code === 'OVERWRITTEN'
          ? `Field ${e.scenario === 'serial:first' ? 1 : 2} reverted even though the second tab opened after the first save.`
          : 'Check the save response and the stored record before running again.',
      ];
      return await finish(lines.join('\n') + slow, {
        status: 'inconclusive',
        stage,
        reason: e.code,
        mismatch: e.mismatch,
      });
    }
    const reason =
      e instanceof ConcurrentEditError
        ? e.code
        : e instanceof RecordingError
          ? draftFailure ?? e.message
          : 'Could not verify this step.';
    await finish(stage + ' ' + reason + slow, { status: 'inconclusive', stage, reason });
  } finally {
    process.off('SIGINT', stop);
    await browser.close();
  }
}
