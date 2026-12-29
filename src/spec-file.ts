import { writeFileSync } from 'node:fs';

export function specPath(input: string, tag = '') {
  const suffix = input.match(/\.(?:spec|test|e2e)\.[jt]s$/)?.[0];
  if (!suffix || input.endsWith('.stateprint' + suffix))
    throw new Error('Expected a .spec, .test or .e2e file in TypeScript or JavaScript.');
  return input.slice(0, -suffix.length) + tag + '.stateprint' + suffix;
}

export function writeSpec(path: string, source: string) {
  writeFileSync(path, source, { flag: 'wx', mode: 0o600 });
}
