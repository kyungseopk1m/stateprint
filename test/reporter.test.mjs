import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import Reporter from '../dist/reporter.js';

const location = { file: join(process.cwd(), 'test', 'edit.spec.ts'), line: 8 };
function api(title, locator, line = 10, extra = {}) {
  return {
    category: 'pw:api',
    title,
    params: { locator, value: 'private-value', ...extra },
    location: { ...location, line },
    steps: [],
  };
}
const name = api('Fill "private-value"', '#name');
const city = api('Fill "private-value"', '#city', 11);
const save = api('Click', "getByRole('button', { name: 'Save' })", 12);

function observe(t, steps, status = 'passed', title = 'edit') {
  const reporter = new Reporter();
  reporter.onBegin({ rootDir: process.cwd() });
  const log = t.mock.method(console, 'log', () => {});
  try {
    reporter.onTestEnd({ location, title, expectedStatus: 'passed' }, { status, retry: 1, steps });
    assert.equal(log.mock.calls.length, 1);
    const [line] = log.mock.calls[0].arguments;
    assert.match(line, /^stateprint /);
    assert.ok(!line.includes(process.cwd()));
    assert.doesNotMatch(line, /private-value|#name|#city|example\.org/);
    return JSON.parse(line.slice('stateprint '.length));
  } finally {
    log.mock.restore();
  }
}

test('finds helper actions without exposing locator strings, URLs, values or test titles', (t) => {
  const report = observe(
    t,
    [
      api('Navigate', undefined, 9, { url: 'https://example.org/profile' }),
      { category: 'test.step', steps: [name, name, city] },
      save,
    ],
    'passed',
    'private-value',
  );
  assert.equal(report.status, 'save');
  assert.equal(report.retry, 1);
  assert.deepEqual(
    report.segments[0].fields.map((f) => f.at.line),
    [10, 11],
  );
  assert.equal(report.segments[0].at.line, 12);
  assert.equal(report.test.file, join('test', 'edit.spec.ts'));
});

test('separates navigation, retries, hooks and individual saves', (t) => {
  for (const steps of [
    [name, name, save],
    [name, save, city, save],
    [name, api('Reload'), city, save],
    [name, api('Clear', '#name'), city, save],
    [{ category: 'hook', steps: [name] }, city, save],
    [name, api('Press "Enter"', undefined, 10, { key: 'Enter' }), city, save],
    [name, api('Fill', '#password'), city, save],
    [name, api('Fill', '#search'), save],
    [api('Navigate', undefined, 9, { url: '/posts/create' }), name, city, save],
  ])
    assert.equal(observe(t, steps).status, 'none');
  assert.equal(observe(t, [name, city, save], 'passed', 'should create').status, 'none');
  assert.equal(observe(t, [name, city, save], 'failed').status, 'incomplete');
  assert.equal(observe(t, [name, api('Fill'), save]).status, 'unsupported');
  assert.equal(observe(t, []).status, 'no-actions');
});

test('marks ambiguous boundaries for review and keeps live toggle and select locations', (t) => {
  for (const steps of [
    [name, city],
    [name, city, api('Click', "getByText('Continue')")],
    [name, city, api('Click', "getByRole('option', {name:'Save now'})")],
  ])
    assert.equal(observe(t, steps).status, 'review');
  const report = observe(t, [
    api('Check', '#notify'),
    api('Select option', '#tz'),
    api('Click', "getByText('Email when removed')"),
    save,
  ]);
  assert.equal(report.status, 'save');
  assert.deepEqual(
    report.segments[0].fields.map((f) => f.action),
    ['checkbox', 'select'],
  );
});

test('does not infer saves from tabs, options, label text or cancellation', (t) => {
  for (const locator of [
    "getByLabel('Product updates')",
    "getByRole('tab', { name: 'Saved addresses' })",
    "locator('#last-updated')",
    "getByRole('option', { name: 'Apply' })",
  ]) {
    const click = api('Click', locator, 19);
    assert.equal(observe(t, [name, city, click]).status, 'review');
    assert.equal(observe(t, [name, city, click, save]).segments[0].at.line, 12);
  }
  for (const steps of [
    [name, city, api('Click', "getByText('Cancel')")],
    [api('Click', "getByRole('button', { name: 'New post' })"), name, city, save],
    [
      { category: 'hook', steps: [api('Navigate', undefined, 2, { url: '/posts/new' })] },
      name,
      city,
      save,
    ],
  ])
    assert.equal(observe(t, steps).status, 'none');
  assert.equal(observe(t, [api('Click', "getByText('Close')"), name, city, save]).status, 'save');
});

test('includes trace groups, sequential typing and filtered select locators', (t) => {
  const group = {
    category: 'pw:api',
    title: 'Trace "private-value"',
    steps: [
      api('Type "private-value"', "locator('tr').filter({hasText:'A'}).getByLabel('Name')"),
      api('Select option', "getByRole('combobox', {name:'Timezone'})"),
      save,
    ],
  };
  const result = observe(t, [group]);
  assert.equal(result.status, 'save');
  assert.deepEqual(
    result.segments[0].fields.map((f) => f.action),
    ['text', 'select'],
  );
  assert.equal(observe(t, [api('Create page'), api('Create page'), group]).status, 'review');
  assert.equal(observe(t, [name, api('Clear console messages'), city, save]).status, 'save');
});

test('recovers from optional clicks and setup forms without crossing uncertain saves', (t) => {
  const click = (locator) => api('Click', locator);
  for (const start of [
    [{ ...click("getByText('Accept')"), error: {} }],
    [api('Fill', '#password'), click("locator('#login-button')")],
    [{ category: 'hook', steps: [click("getByText('New post')"), save] }],
  ]) {
    const report = observe(t, [
      ...start,
      name,
      click("getByRole('option', { name: 'New York' })"),
      city,
      click("locator('#action-save')"),
    ]);
    assert.equal(report.status, 'save');
  }
  for (const middle of [
    "getByText('Save')",
    "getByRole('button', { name: /save/i })",
    "getByRole('link', { name: 'Settings' })",
  ])
    assert.equal(observe(t, [name, click(middle), city, save]).status, 'review');
  for (const end of [
    "getByRole('button', { name: 'Apply filters' })",
    "getByText('Close')",
    "getByText('Remove avatar')",
  ])
    assert.equal(observe(t, [name, city, click(end)]).status, 'review');
});
