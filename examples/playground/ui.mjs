import { rename } from './profile.mjs';

const byId = (id) => document.getElementById(id);
const form = document.querySelector('form');
const input = byId('name');
const modes = document.querySelectorAll('[data-mode]');
const output = byId('output');
let last;
let panel = 'source';

const headings = {
  UNEXPECTED_CHANGE: [
    'City overwritten',
    'The name is right, but the stale city replaced a newer edit.',
  ],
  NOT_SAVED: ['Name not saved', 'The form reported success. The stored name is still Lee.'],
  ALREADY_MATCHED: ['Already matched', 'Lee is the current name. Stateprint skipped the save.'],
  PASS: ['Only the name changed', 'The new name is on file and the city is still Paris.'],
};

function label(text, good) {
  const span = document.createElement('span');
  span.className = good ? 'row good' : 'row';
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('width', '16');
  icon.setAttribute('height', '16');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML =
    '<circle cx="8" cy="8" r="7.5" fill="currentColor"/>' +
    '<path stroke="white" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round" d="' +
    (good ? 'M4.5 8l2.4 2.4 4.6-4.8' : 'M5.5 5.5l5 5m0-5-5 5') +
    '"/>';
  span.append(icon, text);
  return span;
}

function display(result) {
  const { before, after, code, report, message } = result;
  const skipped = code === 'ALREADY_MATCHED';
  const [title, description] =
    code === 'PASS' && !result.guard
      ? [
          'Name matched',
          after.city === before.city
            ? 'The test did not check the city.'
            : 'The test passed even though the city reverted to London.',
        ]
      : headings[code];
  byId('message').textContent = message || 'Skipped';
  byId('message').dataset.idle = String(skipped);
  byId('code').textContent = code;
  byId('verdict').replaceChildren(label(title, code === 'PASS'));
  byId('explain').textContent = description;
  const body = document.querySelector('tbody');
  body.replaceChildren();
  for (const field of ['name', 'city']) {
    const row = body.insertRow();
    const changed = report.changed.includes(field);
    const failed = report.mismatched.includes(field);
    const text = changed
      ? 'Overwritten'
      : failed
        ? 'Not saved'
        : field === 'city'
          ? 'Preserved'
          : 'Matched';
    if (changed || failed) row.className = 'bad';
    for (const value of [field, before[field], after[field]]) row.insertCell().textContent = value;
    const status = row.insertCell();
    if (field === 'city' && (!result.guard || skipped)) status.textContent = 'Not checked';
    else status.append(label(text, !changed && !failed));
  }
}

function inspect(next) {
  panel = next;
  for (const id of ['source', 'report']) byId(id).setAttribute('aria-pressed', id === next);
  byId('copy').textContent = 'Copy';
  if (panel === 'report') {
    output.textContent = JSON.stringify({ code: last.code, report: last.report }, null, 2);
    return;
  }
  output.replaceChildren();
  function token(className, value) {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = value;
    output.append(span);
  }
  token('fn', 'await ');
  output.append('stateprint.verify({\n  name: ');
  token('lit', "'Rename profile'");
  output.append(',\n  read: ');
  token('key', 'readProfile');
  output.append(',\n  action: ');
  token('key', 'saveProfile');
  output.append(',\n  expect: { saved: { name: ');
  token('lit', JSON.stringify(last.expected));
  output.append(' }');
  if (last.guard) {
    output.append(', unchanged: ');
    token('lit', "'*'");
  }
  output.append(' },\n});');
}

async function run(mode, replay = true) {
  if (!form.reportValidity()) {
    byId('guard').checked = last.guard;
    return;
  }
  const name = input.value.trim();
  const guard = byId('guard').checked;
  const result = await rename(mode, name, guard);
  last = { ...result, mode, guard, expected: name };
  for (const btn of modes) btn.setAttribute('aria-pressed', btn.dataset.mode === mode);
  display(last);
  inspect(panel);
  if (replay) byId('details').classList.add('replay');
}

byId('details').onanimationend = () => byId('details').classList.remove('replay');
for (const btn of modes) btn.onclick = () => run(btn.dataset.mode);
input.oninput = () => {
  input.setCustomValidity(input.value.trim() ? '' : 'Enter a name.');
  byId('message').textContent = 'Unsaved';
  byId('message').dataset.idle = 'true';
};
byId('guard').onchange = () => run(last.mode);
form.onsubmit = (event) => {
  event.preventDefault();
  run(last.mode);
};
byId('reset').onclick = () => {
  form.reset();
  byId('guard').checked = true;
  input.setCustomValidity('');
  panel = 'source';
  run('full');
};
for (const id of ['source', 'report']) byId(id).onclick = () => inspect(id);
byId('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(output.textContent);
    byId('copy').textContent = 'Copied';
  } catch {
    window.getSelection().selectAllChildren(output);
    byId('copy').textContent = 'Select & copy';
  }
};
run('full', false);
