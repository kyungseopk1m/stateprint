import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { rename } from './profile.mjs';

const template = await readFile(new URL('./index.html', import.meta.url), 'utf8');
const logo = await readFile(new URL('../../docs/logo.svg', import.meta.url), 'utf8');
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('./ui.mjs', import.meta.url))],
  bundle: true,
  write: false,
  platform: 'browser',
  minify: true,
});
const html = template
  .replace('<!-- logo -->', logo.trim())
  .replace('<!-- bundle -->', () => `<script>${outputFiles[0].text}</script>`);
const target = resolve('stateprint-demo.html');
await writeFile(target, html);

console.log('Rename Lee to Sam from a stale tab. The city on file is Paris.\n');
for (const [mode, label, guard] of [
  ['full', 'Full form', false],
  ['full', 'Full form', true],
  ['patch', 'Name only', true],
  ['drop', 'Lost write', true],
]) {
  const { message, after, code } = await rename(mode, 'Sam', guard);
  const scope = guard ? 'All fields' : 'Saved field';
  console.log(
    `${label.padEnd(12)} UI: ${message}   Stored: ${after.name}, ${after.city.padEnd(7)}  Check: ${scope.padEnd(12)}  ${code}`,
  );
}
console.log('\nOpen the interactive demo in your browser\n' + pathToFileURL(target).href);
