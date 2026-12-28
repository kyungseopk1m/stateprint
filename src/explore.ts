import { domPlan } from './dom-plan.js';
import { runtimePlan, type Trace } from './runtime.js';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ReadAssertion } from './infer-reader.js';
import type { ReadHelper } from './read-helper.js';
import { generate, syntax, titles, type Hint, type Options } from './generate.js';

type Flags = Options & {
  dom?: boolean;
  runtime?: boolean;
  runtimePair?: string;
  helperFile?: string;
  inferRead?: boolean;
  project?: string;
  config?: string;
  run?: boolean;
  write?: boolean;
  json?: boolean;
};
type Outcome = 'preserved' | 'overwritten' | 'inconclusive';
type Candidate = {
  line: number;
  fields: number[];
  warnings: string[];
  readHint?: ReadHelper;
  readAssertion?: ReadAssertion;
  hint?: Partial<Hint>;
  reason?: string;
};
type Order = { first: number; serial: Outcome; stale: Outcome | 'not-run' };
type Result = { fields: number[]; orders: Order[]; file?: string };

class Interrupted extends Error {}

async function execute(args: string[], result: string) {
  const child = spawn(process.execPath, args, {
    env: { ...process.env, STATEPRINT_RESULT: result },
    stdio: 'ignore',
    // Forward Ctrl+C exactly once to Playwright so its teardown can run.
    detached: process.platform !== 'win32',
  });
  let stopped: string | undefined;
  let terminate: NodeJS.Timeout | undefined;
  let force: NodeJS.Timeout | undefined;
  function stop(reason = 'INTERRUPTED') {
    if (stopped) return;
    stopped = reason;
    child.kill('SIGINT');
    terminate = setTimeout(() => child.kill('SIGTERM'), 10000);
    force = setTimeout(() => child.kill('SIGKILL'), 15000);
  }
  const interrupt = () => stop();
  const timer = setTimeout(() => stop('TIMEOUT'), 180000);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (stopped || code === null || code === 130) throw new Interrupted(stopped ?? 'INTERRUPTED');
    return code === 0;
  } finally {
    clearTimeout(timer);
    clearTimeout(terminate);
    clearTimeout(force);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

function runner(input: string, options: Flags, dir: string) {
  const local = createRequire(resolve(input));
  try {
    local.resolve('stateprint');
    if (options.dom) local.resolve('stateprint/dom');
  } catch {
    throw new Error(
      options.dom
        ? 'Install a build with stateprint/dom in the test project before running.'
        : 'Install a build of stateprint with concurrentEdit in the test project before running.',
    );
  }
  let cli;
  try {
    cli = join(dirname(local.resolve('@playwright/test/package.json')), 'cli.js');
  } catch {
    cli = join(dirname(local.resolve('playwright/package.json')), 'cli.js');
  }
  let index = 0;
  return async (file: string, line?: number, list = false) => {
    const result = join(dir, String(++index));
    const pattern = resolve(file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const args = [
      cli,
      'test',
      pattern + (line ? ':' + line : '$'),
      '--reporter=' + require.resolve('./explore-reporter.js'),
      '--output=' + join(dir, 'output'),
      '--update-snapshots=none',
      '--no-deps',
      '--workers=1',
      '--retries=0',
      '--repeat-each=1',
      '--forbid-only',
      ...(list ? ['--list'] : []),
      ...(options.config ? ['--config=' + options.config] : []),
      ...(options.project ? ['--project=' + options.project] : []),
    ];
    const success = await execute(args, result);
    if (!existsSync(result)) return { reason: 'RUNNER_FAILED' };
    const data = JSON.parse(readFileSync(result, 'utf8'));
    if (data.count === 0) return { reason: 'RUNNER_FAILED' };
    if (data.count !== 1) return { reason: 'SELECT_ONE_TEST_AND_PROJECT' };
    if (success && data.valid && (list || (data.completed === 1 && data.passed)))
      return {
        ok: true,
        dom: data.dom as string,
        trace: data.trace as Trace | undefined,
        observation: data.observation as string,
        outcome: data.outcome as string,
      };
    return { reason: data.passed ? 'RUNNER_FAILED' : (data.reason as string) };
  };
}

export async function explore(input: string, options: Flags) {
  options = { ...options, explore: true };
  let source = readFileSync(input, 'utf8');
  if (options.helperFile) {
    const name = './' + options.helperFile.replace(/\.[jt]s$/, '');
    const path = join(dirname(input), options.helperFile);
    if (existsSync(path.replace(/\.[jt]s$/, path.endsWith('.ts') ? '.js' : '.ts')))
      throw new Error('Ambiguous helper module.');
    options.dependency = { source: readFileSync(path, 'utf8'), specifier: name };
  }
  const entries = titles(source).filter(
    (t) => options.title === undefined || t.title === options.title,
  );
  const sibling = (tag: string) =>
    input.replace(/\.(?:spec|test|e2e)\.[jt]s$/, (suffix) => tag + suffix);
  const output = (i: number, j: number) => sibling('.' + (i + 1) + '-' + (j + 1) + '.stateprint');
  let interrupted = false;
  let baseline = 'not-run';
  let dom: string | undefined;
  let observation = '';
  let trace: Trace | undefined;
  let blocked = '';
  let requested = options.runtimePair;
  let runtimeFields: number[] | undefined;
  if (options.runtime) {
    if (entries.length !== 1) throw new Error('Select one literal test with --title.');
    const line = entries[0]!.line;
    if (options.write) {
      const limit = options.runtimePair ? 2 : 4;
      for (let i = 0; i < limit; i++)
        for (let j = i + 1; j < limit; j++)
          if (existsSync(output(i, j)))
            throw new Error('An output file already exists. Move it before exploring.');
    }
    const tmp = mkdtempSync(join(tmpdir(), 'stateprint-'));
    try {
      const play = runner(input, options, tmp);
      const list = await play(input, line, true);
      if (!list.ok) blocked = list.reason!;
      else {
        baseline = 'inconclusive';
        const run = await play(input, line);
        baseline = run.ok ? 'passed' : 'inconclusive';
        observation = run.observation ?? '';
        trace = run.trace;
        if (run.ok && options.dom) {
          const { ts, file } = syntax(source);
          const link = domPlan(ts, file, line, options.runtimePair);
          dom = 'unsupported';
          if (link) {
            dom = 'inconclusive';
            const spec = sibling('.' + tmp.slice(-6) + '.dom.stateprint');
            writeFileSync(spec, link.observed, { flag: 'wx', mode: 0o600 });
            try {
              const list = await play(spec, line, true);
              const check = list.ok ? await play(spec, line) : list;
              dom = check.ok ? check.dom || 'unverified' : 'inconclusive';
              if (!check.ok || !check.dom)
                blocked = check.reason ?? 'No unique matching save request.';
              else {
                requested = link.trace.fields.join(',');
                // Preserve earlier repeated fills when the original trace can
                // isolate this pair. Otherwise use the checked, reduced form.
                let isolated = false;
                if (
                  trace &&
                  trace.external === link.trace.external &&
                  (trace.external || trace.save === link.trace.save)
                ) {
                  try {
                    runtimePlan(ts, file, line, trace, requested);
                    isolated = true;
                  } catch {
                    // Uploads and chip controls may interrupt a valid pair.
                  }
                }
                if (!isolated) {
                  source = link.reduced;
                  options.runtimeTrimmed = source !== file.text;
                  trace = link.trace;
                }
              }
            } finally {
              rmSync(spec, { force: true });
            }
          } else blocked = 'Select two direct text inputs and a single save.';
        }
        if (!run.ok) blocked = run.reason!;
        else if (blocked) trace = undefined;
        else if (!trace) blocked = 'No single observed save with traceable input lines.';
        else {
          const { ts, file } = syntax(source);
          try {
            const plan = runtimePlan(ts, file, line, trace, requested);
            if (options.editLine && options.editLine !== plan.fields[0])
              throw new Error('Start at the first selected field.');
            runtimeFields = plan.fields;
            if (plan.source !== source) options.runtimeTrimmed = true;
            source = plan.source;
            if (plan.helper) options.save = plan.helper;
            if (plan.editHelper) options.editHelper = plan.editHelper;
          } catch (e) {
            blocked = (e as Error).message;
          }
        }
      }
    } catch (e) {
      if (!(e instanceof Interrupted)) throw e;
      blocked = e.message;
      interrupted = true;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  const candidates: Candidate[] = entries.map(({ line, title, hints, assertion }) => {
    const candidate: Candidate = { line, fields: [], warnings: [] };
    if (blocked) return { ...candidate, reason: blocked };
    try {
      generate(
        source,
        { ...options, title },
        (w) => candidate.warnings.push(w),
        undefined,
        (lines, reader) => {
          candidate.fields = lines;
          if (reader) candidate.readHint = reader;
        },
      );
      if (runtimeFields && candidate.fields.join() !== runtimeFields.join())
        candidate.reason = 'Observed fields do not match the derived inputs.';
      if (candidate.fields.length > 4)
        candidate.reason = 'Limit exploration to four edits per save.';
    } catch (error) {
      candidate.reason = error instanceof Error ? error.message : 'Unsupported test.';
    }
    if (
      !options.runtime &&
      candidate.reason &&
      !options.editHelper &&
      !options.editLine &&
      hints.length === 1
    ) {
      const { editLine, save, reopenHelper } = hints[0]!;
      if (!save || !options.save || save === options.save) {
        // Prefer an existing start-line hint over replaying another helper.
        const choices: Partial<Hint>[] = [save ? { save } : {}];
        if (reopenHelper && !options.reopen && !options.reopenHelper)
          choices.push({ ...choices[0], reopenHelper });
        for (const choice of choices) {
          try {
            generate(source, { ...options, title, editLine, ...choice });
            candidate.hint = { editLine, ...choice };
            if (choice.save || choice.reopenHelper) {
              let first: number | undefined;
              generate(source, { ...options, title, ...choice }, undefined, undefined, (fields) => {
                first = fields[0];
              });
              if (first === editLine) candidate.hint = choice;
            }
          } catch {
            // A shorter command may still need the explicit starting line.
          }
          if (candidate.hint) break;
        }
      }
    }
    if (candidate.reason) delete candidate.readHint;
    else if (options.inferRead && candidate.readHint && !candidate.readHint.id)
      candidate.warnings.push('Verify the suggested helper always selects the same record.');
    if (!options.reader && !candidate.readHint && assertion) candidate.readAssertion = assertion;
    return candidate;
  });
  const editable = candidates.filter((c) => !c.reason);
  if (options.inferRead) {
    if (options.run && editable.length > 1)
      throw new Error('Select one eligible test with --title before running.');
    for (const candidate of editable)
      if (!candidate.readHint)
        candidate.reason = 'No unambiguous read assertion. Supply explicit --read-* options.';
  }
  const eligible = editable.filter((c) => !c.reason);
  const results: Result[] = [];
  const issues: { stage: string; reason: string }[] = [];
  function finish(status: string, code: number) {
    const readSource = options.reader || options.inferRead ? 'helper' : 'editor';
    if (options.json)
      console.log(
        JSON.stringify({
          status,
          trace,
          dom,
          readSource,
          candidates,
          baseline,
          observation,
          results,
          issues,
        }),
      );
    else {
      console.log('Read source: ' + readSource);
      if (dom) console.log('DOM request: ' + dom);
      if (trace) console.log('Observed input lines: ' + trace.fields.join(', '));
      for (const c of candidates)
        console.log(
          'Line ' + c.line + ': ' + (c.reason ?? 'eligible, input lines ' + c.fields.join(', ')),
        );
      for (const { line, hint, readHint, readAssertion } of candidates) {
        if (readAssertion) {
          const { line: readLine, helper, fields } = readAssertion;
          console.log(
            'Line ' +
              line +
              ': inspect possible read at line ' +
              readLine +
              ' (' +
              helper +
              (fields ? ' -> ' + fields.join(', ') : '') +
              '). No runnable mapping.',
          );
        }
        if (readHint) {
          const { helper, args, fields, id } = readHint;
          console.log(
            'Line ' +
              line +
              (options.inferRead ? ': inferred reader: ' : ': review before using --infer-read: ') +
              helper +
              '(' +
              args.join(', ') +
              ') -> ' +
              fields.join(', ') +
              (id ? ' (check ' + id.path + '=' + id.expected + ')' : ''),
          );
        }
        if (hint)
          console.log(
            'Line ' +
              line +
              ': inspect earlier steps before trying' +
              (hint.editLine ? ' --edit-line ' + hint.editLine : '') +
              (hint.reopenHelper ? ' --reopen-helper ' + hint.reopenHelper : '') +
              (hint.save ? ' --save ' + hint.save : ''),
          );
      }
      for (const c of candidates)
        for (const warning of c.warnings) console.log('Line ' + c.line + ': ' + warning);
      for (const issue of issues) console.log(issue.stage + ': ' + issue.reason);
      if (baseline !== 'not-run') console.log('Original: ' + baseline + ' ' + observation);
      for (const pair of results) {
        for (const o of pair.orders)
          console.log(
            'Lines ' +
              pair.fields.join(', ') +
              ', field ' +
              (o.first + 1) +
              ' first: serial ' +
              o.serial +
              ', stale ' +
              o.stale,
          );
        if (pair.file) console.log('Created ' + pair.file);
      }
      console.log(status);
    }
    process.exitCode = code;
  }
  if (interrupted) {
    issues.push({ stage: 'runner', reason: blocked });
    return finish('interrupted', 1);
  }
  if (!eligible.length)
    return finish(options.runtime && baseline !== 'passed' ? 'inconclusive' : 'unsupported', 2);
  if (!options.run) return finish('preview', 0);
  if (eligible.length !== 1)
    throw new Error('Select one eligible test with --title before running.');
  const target = eligible[0]!;
  if (!options.json) for (const warning of target.warnings) console.error(warning);
  const selected = {
    ...options,
    title: entries[candidates.indexOf(target)]!.title,
    ...(options.inferRead ? { reader: target.readHint! } : {}),
  };
  const pairs: [number, number][] = [];
  for (let a = 0; a < target.fields.length; a++)
    for (let b = a + 1; b < target.fields.length; b++) pairs.push([a, b]);
  if (options.write && pairs.some(([a, b]) => existsSync(output(a, b))))
    throw new Error('An output file already exists. Move it before exploring.');
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-'));
  try {
    const play = runner(input, options, dir);
    const selection = await play(input, target.line, true);
    if (!selection.ok) {
      issues.push({ stage: 'list', reason: selection.reason! });
      return finish('inconclusive', 2);
    }
    const spec = sibling('.' + dir.slice(-6) + '.stateprint');
    async function attempt(
      indices: [number, number],
      first: number,
      stale: boolean,
      listOnly = false,
    ) {
      const text = generate(source, selected, undefined, {
        indices,
        cases: [{ first, stale }],
        record: true,
      });
      writeFileSync(spec, text, { flag: 'wx', mode: 0o600 });
      try {
        const listed = await play(spec, undefined, true);
        return !listed.ok || listOnly ? listed : await play(spec);
      } finally {
        rmSync(spec, { force: true });
      }
    }
    const derived = await attempt(pairs[0]!, 0, false, true);
    if (!derived.ok) {
      issues.push({ stage: 'list-derived', reason: derived.reason! });
      return finish('inconclusive', 2);
    }
    if (!options.runtime) {
      baseline = 'inconclusive';
      const original = await play(input, target.line);
      if (!original.ok) {
        issues.push({ stage: 'original', reason: original.reason! });
        return finish('inconclusive', 2);
      }
      baseline = 'passed';
      observation = original.observation!;
    }
    for (const indices of pairs) {
      const [i, j] = indices;
      const pair: Result = { fields: indices.map((n) => target.fields[n]!), orders: [] };
      results.push(pair);
      async function probe(first: number, stale: boolean): Promise<Outcome> {
        const result = await attempt(indices, first, stale);
        const outcome = result.outcome;
        if (!outcome)
          issues.push({
            stage: `lines ${pair.fields.join(', ')} field ${first + 1} first ${stale ? 'stale' : 'serial'}`,
            reason: result.reason ?? 'NO_EVIDENCE',
          });
        return outcome === 'preserved' || outcome === 'overwritten' ? outcome : 'inconclusive';
      }
      for (const first of [0, 1]) {
        const serial = await probe(first, false);
        const stale = serial === 'preserved' ? await probe(first, true) : 'not-run';
        pair.orders.push({ first, serial, stale });
      }
      const lost = pair.orders.filter((o) => o.stale === 'overwritten');
      if (lost.length && options.write) {
        const file = output(i, j);
        const text = generate(source, selected, undefined, {
          indices,
          cases: lost.map((o) => ({ first: o.first, stale: true })),
          record: false,
        });
        writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
        pair.file = file;
      }
    }
    const orders = results.flatMap((r) => r.orders);
    if (orders.some((o) => o.stale === 'overwritten')) return finish('possible-overwrite', 3);
    if (orders.some((o) => o.stale !== 'preserved')) return finish('inconclusive', 2);
    return finish('preserved', 0);
  } catch (error) {
    if (!(error instanceof Interrupted)) throw error;
    issues.push({ stage: 'runner', reason: error.message });
    return finish('interrupted', 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
