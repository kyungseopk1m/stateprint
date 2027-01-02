import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

function nearestRunner(file: string) {
  let directory = dirname(file);
  while (true) {
    const modules = join(directory, 'node_modules');
    if (existsSync(join(modules, '@playwright/test/package.json'))) return '@playwright/test';
    if (existsSync(join(modules, 'playwright/package.json'))) return 'playwright/test';
    const parent = dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

export function projectPlaywright(mode: 'demo' | 'record', spec?: string) {
  const file = resolve(spec ?? 'package.json');
  const project = createRequire(file);
  const runner = nearestRunner(file);
  if (spec) {
    try {
      project.resolve('stateprint/record');
    } catch {
      throw new Error('Install stateprint in the project containing the generated spec.');
    }
    if (!runner && !process.versions.pnp)
      throw new Error('Install @playwright/test or playwright in the project containing the generated spec.');
  }
  const scoped = runner === '@playwright/test' ||
    (!runner && process.versions.pnp && available(project, '@playwright/test'));
  let local: NodeJS.Require;
  let root: string;
  try {
    const direct = !spec && available(project, 'playwright/package.json');
    local = scoped && !direct ? createRequire(project.resolve('@playwright/test')) : project;
    root = dirname(local.resolve('playwright/package.json'));
  } catch {
    throw new Error('Install @playwright/test 1.38 or later or install playwright, then run npx playwright install chromium.');
  }
  if ((spec || mode === 'demo') && !available(local, 'playwright/test'))
    throw new Error('Install Playwright 1.38 or later in the project that runs the tests.');
  return { root, local, runner: scoped ? '@playwright/test' : 'playwright/test' };
}

function available(local: NodeJS.Require, name: string) {
  try {
    local.resolve(name);
    return true;
  } catch {
    return false;
  }
}
