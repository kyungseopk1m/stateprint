import { createRequire } from 'node:module';
import { resolve, relative, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { accessSync, constants, existsSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { capture, replay, localUrl } from './record.js';
import { ConcurrentEditError, type EditCase } from './concurrent.js';

function regression(
  recording: Awaited<ReturnType<typeof capture>>,
  lost: EditCase[],
  helper: string,
) {
  const cases = lost.map(
    (scenario) => `test('lost edit ${scenario}', async ({ context }) => {
  await replay(context, recording, '${scenario}'${helper ? ', open' : ''});
});`,
  );
  return `// Review the captured values. Use only on a disposable record with one worker.
import { test } from 'playwright/test';
import { replay } from 'stateprint/record';
${helper}
const recording = ${JSON.stringify(recording, null, 2)};

test.describe.configure({ mode: 'default' });
${cases.join('\n\n')}
`;
}

export async function record(args: string[]) {
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      run: { type: 'boolean' },
      write: { type: 'string' },
      json: { type: 'boolean' },
      driver: { type: 'string' },
      'storage-state': { type: 'string' },
      'ignore-https-errors': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help) {
    console.log(
      'stateprint record <loopback-url> --run [--driver file.mjs] [--storage-state file] [--write lost.spec.ts] [--json]\nUse disposable records only. Repeated saves change both fields. Generated tests contain the URL and field values.',
    );
    return;
  }
  if (positionals.length !== 1 || !v.run)
    throw new Error('Use record <loopback-url> --run with disposable data.');
  if (Object.values(v).some((value) => typeof value === 'string' && !value.trim()))
    throw new Error('Options require non-empty values.');
  if (!v.driver && !process.stdin.isTTY) throw new Error('Use a terminal or provide --driver.');
  const url = localUrl(positionals[0]!).href;
  if (v.write !== undefined && (!v.write.endsWith('.spec.ts') || existsSync(v.write)))
    throw new Error('Choose a new .spec.ts path.');
  if (v.write) {
    const parent = dirname(resolve(v.write));
    if (!statSync(parent, { throwIfNoEntry: false })?.isDirectory())
      throw new Error('Choose an existing output directory.');
    accessSync(parent, constants.W_OK);
  }
  const local = createRequire(resolve('package.json'));
  const { chromium } = local('playwright') as typeof import('playwright');
  const driver = v.driver ? await import(pathToFileURL(resolve(v.driver)).href) : undefined;
  if (driver && typeof driver.edit !== 'function')
    throw new Error('Export edit(page) from the driver.');
  const browser = await chromium.launch({ headless: !!driver });
  let stage = 'setup';
  try {
    const context = await browser.newContext({
      ...(v['storage-state'] ? { storageState: v['storage-state'] } : {}),
      ignoreHTTPSErrors: !!v['ignore-https-errors'],
    });
    stage = 'record';
    const recording = await capture(
      context,
      url,
      driver?.edit ??
        (async () => {
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          try {
            await rl.question(
              'Change two text fields and save once. Press Enter here after the save completes. ',
            );
          } finally {
            rl.close();
          }
        }),
      driver?.open,
    );
    const lost: EditCase[] = [];
    const results = [];
    for (const side of ['first', 'second'] as const) {
      for (const mode of ['serial', 'stale'] as const) {
        const scenario = `${mode}:${side}` as const;
        stage = scenario;
        try {
          await replay(context, recording, scenario, driver?.open);
          results.push({ scenario, outcome: 'preserved' });
        } catch (e) {
          if (!(e instanceof ConcurrentEditError && e.code === 'OVERWRITTEN' && mode === 'stale'))
            throw e;
          results.push({ scenario, outcome: 'overwritten' });
          lost.push(scenario);
        }
      }
    }
    stage = 'write';
    let writeFailed = false;
    if (v.write && lost.length) {
      const helper = driver?.open
        ? 'import { open } from ' +
          JSON.stringify(
            './' + relative(dirname(resolve(v.write)), resolve(v.driver!)).replaceAll('\\', '/'),
          ) +
          ';\n'
        : '';
      const spec = regression(recording, lost, helper);
      try {
        writeFileSync(v.write, spec, { flag: 'wx', mode: 0o600 });
      } catch {
        writeFailed = true;
        console.error('Could not create the regression file.');
      }
    }
    const status = lost.length ? 'possible-overwrite' : 'preserved';
    console.log(
      v.json
        ? JSON.stringify({
            status,
            method: recording.method,
            results,
            written: !!v.write && !!lost.length && !writeFailed,
          })
        : status + ' (' + recording.method + ')',
    );
    process.exitCode = writeFailed ? 1 : lost.length ? 3 : 0;
  } catch (e) {
    const reason =
      e instanceof ConcurrentEditError
        ? e.code
        : e instanceof Error &&
            /^(Write rejected due to a conflict|Multiple writes observed|Unexpected write before submission|Expected two identifiable|Use two distinct|Recorded changes did not persist|No unique successful)/.test(
              e.message,
            )
          ? e.message
          : 'Could not verify this step.';
    console.log(
      v.json ? JSON.stringify({ status: 'inconclusive', stage, reason }) : stage + ' ' + reason,
    );
    process.exitCode = 2;
  } finally {
    await browser.close();
  }
}
