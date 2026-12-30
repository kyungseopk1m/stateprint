import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { hasRunner } from './record-cli.js';
import type { JSONReport } from 'playwright/types/testReporter';

const driver = `export async function edit(page) {
  await page.getByLabel('Name').fill('Ada');
  await page.getByLabel('City').fill('York');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByText('Saved').waitFor();
}

export function read(request, url) {
  return request.get(url + '/profile');
}
`;

function profile() {
  const path = '/' + randomUUID();
  const data = { name: 'Lee', city: 'Oslo' };
  let fixed = false;
  const saves: { name: string; city: string }[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === path && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<label>Name <input name="name" value="${data.name}"></label>
<label>City <input name="city" value="${data.city}"></label>
<button>Save</button><p></p>
<script>
  document.querySelector('button').onclick = async () => {
    const fields = {};
    for (const input of document.querySelectorAll('input')) {
      if (!${fixed} || input.value !== input.defaultValue) fields[input.name] = input.value;
    }
    const response = await fetch(location.pathname + '/profile', {
      method: 'PATCH', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(fields)
    });
    if (response.ok) document.querySelector('p').textContent = 'Saved';
  };
</script>`);
    }
    if (req.url !== path + '/profile') return res.writeHead(404).end();
    if (req.method === 'PATCH' && req.headers['content-type'] === 'application/json') {
      try {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 128) throw new Error();
        }
        const fields = JSON.parse(body);
        if ('name' in fields && !['Lee', 'Ada'].includes(fields.name)) throw new Error();
        if ('city' in fields && !['Oslo', 'York'].includes(fields.city)) throw new Error();
        if ('name' in fields) data.name = fields.name;
        if ('city' in fields) data.city = fields.city;
        saves.push({ ...data });
      } catch {
        return res.writeHead(400).end();
      }
    } else if (req.method !== 'GET') return res.writeHead(405).end();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  return {
    server,
    path,
    saves,
    fix: () => {
      fixed = true;
    },
  };
}

function runner() {
  const local = createRequire(resolve('package.json'));
  try {
    return dirname(local.resolve('playwright/package.json'));
  } catch {
    try {
      return dirname(
        createRequire(local.resolve('@playwright/test')).resolve('playwright/package.json'),
      );
    } catch {
      throw new Error(
        'Install playwright in this project and run npx playwright install chromium.',
      );
    }
  }
}

function checkTests(report: JSONReport, fixed: boolean) {
  const specs = report.suites.flatMap((suite) => suite.specs);
  if (report.errors.length || specs.length !== 2) throw new Error('Expected two regression tests.');
  for (const side of ['first', 'second']) {
    const spec = specs.find((s) => s.title === 'lost edit stale:' + side);
    const results = spec?.tests.flatMap((test) => test.results);
    const result = results?.[0];
    if (
      results?.length !== 1 ||
      !result ||
      (fixed
        ? result.status !== 'passed'
        : result.status !== 'failed' || !result.error?.message?.includes('OVERWRITTEN'))
    )
      throw new Error(
        fixed ? 'The fix did not preserve both edits.' : 'Could not reproduce both overwrites.',
      );
  }
}

export async function demo(args: string[]) {
  const usage = 'stateprint demo\nRun a disposable profile editor and its regression in Chromium.';
  if (args.length === 1 && ['-h', '--help'].includes(args[0]!)) return console.log(usage);
  if (args.length) throw new Error(usage);

  const playwright = runner();
  if (!hasRunner(createRequire(join(playwright, 'package.json'))))
    throw new Error('The demo requires Playwright 1.38 or later.');
  const controller = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    if (controller.signal.aborted) return;
    process.exitCode = signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143;
    controller.abort();
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, stop);
  try {
    const cwd = mkdtempSync(resolve(tmpdir(), 'stateprint-demo-'));
    try {
      await runDemo(cwd, playwright, controller.signal);
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}

async function runDemo(cwd: string, playwright: string, signal: AbortSignal) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(PLAYWRIGHT_|PW_|PWDEBUG|NODE_OPTIONS|NODE_PATH)/i.test(key) &&
      key !== 'PLAYWRIGHT_BROWSERS_PATH'
    )
      delete env[key];
  }
  env.TMPDIR = env.TEMP = env.TMP = cwd;
  env.PLAYWRIGHT_TRANSFORM_CACHE_DIR = join(cwd, 'cache');
  const browsers = env.PLAYWRIGHT_BROWSERS_PATH;
  if (browsers && browsers !== '0')
    env.PLAYWRIGHT_BROWSERS_PATH = resolve(process.env.INIT_CWD || process.cwd(), browsers);

  async function run(label: string, expected: number, ...argv: string[]) {
    signal.throwIfAborted();
    const child = spawn(process.execPath, argv, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    let force: NodeJS.Timeout | undefined;
    function cancel() {
      if (force) return;
      child.kill('SIGINT');
      force = setTimeout(() => child.kill('SIGKILL'), 10000);
    }
    signal.addEventListener('abort', cancel);
    const timer = setTimeout(cancel, 90000);
    try {
      const [code] = await once(child, 'close');
      signal.throwIfAborted();
      if (force) throw new Error(label + ' timed out after 90 seconds.');
      if (code === expected) return stdout;
      if (label === 'Recording' && code === 2) {
        const { stage, reason } = JSON.parse(stdout);
        if (stage && reason) throw new Error(`Recording stopped during ${stage}. ${reason}`);
      }
      if (stderr.includes("Executable doesn't exist"))
        throw new Error('Run npx playwright install chromium before the demo.');
      if (
        stderr.includes('missing dependencies') ||
        stderr.includes('error while loading shared libraries')
      )
        throw new Error(
          'Chromium needs system libraries. Check npx playwright install-deps chromium.',
        );
      throw new Error(label + ' stopped unexpectedly (exit ' + (code ?? child.signalCode) + ').');
    } finally {
      signal.removeEventListener('abort', cancel);
      clearTimeout(timer);
      clearTimeout(force);
    }
  }

  const { server, path, saves, fix } = profile();
  try {
    mkdirSync(join(cwd, 'node_modules'));
    symlinkSync(playwright, join(cwd, 'node_modules/playwright'), 'junction');
    symlinkSync(resolve(__dirname, '..'), join(cwd, 'node_modules/stateprint'), 'junction');
    writeFileSync(join(cwd, 'package.json'), '{"private":true}');
    writeFileSync(join(cwd, 'tsconfig.json'), '{}');
    writeFileSync(join(cwd, 'edit.mjs'), driver);
    writeFileSync(join(cwd, 'playwright.config.cjs'), 'module.exports = {};');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not open the demo editor.');
    const url = 'http://127.0.0.1:' + address.port + path;
    console.log('Recording one profile edit in a disposable local app...');
    const recorded = JSON.parse(
      await run(
        'Recording',
        3,
        require.resolve('./cli.js'),
        'record',
        url,
        '--driver',
        'edit.mjs',
        '--run',
        '--write',
        'lost.spec.ts',
        '--json',
      ),
    );
    if (
      !recorded.written ||
      recorded.readSource !== 'helper' ||
      recorded.results.map((r: { outcome: string }) => r.outcome).join(',') !==
        'preserved,overwritten,preserved,overwritten'
    )
      throw new Error(
        'Expected both serial controls to pass and both stale saves to revert a field.',
      );
    console.log(
      'Both edits survived in sequence. Trying the generated tests with two tabs open...',
    );
    saves.length = 0;
    const tests = [
      join(playwright, 'cli.js'),
      'test',
      'lost.spec.ts',
      '--output=' + join(cwd, 'results'),
      '--workers=1',
      '--reporter=json',
    ];
    checkTests(JSON.parse(await run('Regression', 1, ...tests)), false);
    const [, firstName, lostName, , firstCity, lostCity] = saves;
    if (
      saves.length !== 6 ||
      firstName?.name !== 'Lee' ||
      lostName?.name !== 'Ada' ||
      lostName.city !== 'Oslo' ||
      firstCity?.city !== 'Oslo' ||
      lostCity?.name !== 'Lee' ||
      lostCity.city !== 'York'
    )
      throw new Error('Stored values did not match the reported losses.');
    console.log('2 failures in lost.spec.ts. Each tab sent the whole profile.');
    console.log(`  Saving the city reverted the name from ${firstName.name} to ${lostName.name}.`);
    console.log(`  Saving the name reverted the city from ${firstCity.city} to ${lostCity.city}.`);
    saves.length = 0;
    fix();
    console.log('Now each tab sends only the fields it changed. Running the same tests...');
    checkTests(JSON.parse(await run('Fixed editor', 0, ...tests)), true);
    if (
      saves.length !== 6 ||
      ![saves[2], saves[5]].every((row) => row?.name === 'Lee' && row.city === 'Oslo')
    )
      throw new Error('The saved profile did not retain both changes.');
    console.log('2 passed. The API kept both edits in both orders.');
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
