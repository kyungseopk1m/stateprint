import type { BrowserContext } from 'playwright';
import type { Reporter } from 'playwright/types/testReporter';
import { stateprint } from 'stateprint';
import {
  capture, checkSave, inspectRecording, inspectForm, inspectBackground, wordpressPostLock, leftover, matchesWritePlan, reviewWrites, replay, WriteConflict,
  type SaveDriver, type SaveReport,
} from 'stateprint/record';
import Summary = require('stateprint/summary');

declare const context: BrowserContext;
declare const recording: Awaited<ReturnType<typeof capture>>['recording'];

const summary: Reporter = new Summary();
const conflict: 409 | 412 = new WriteConflict(412, 'second-save').status;

inspectRecording(context, recording, (request, url) => request.get(url));
inspectForm(context, 'http://localhost', 'form').then(report => {
  const result: 'changed' | 'unchanged' | 'none' = report.hiddenIds;
  const counts: readonly [number, number] = report.counts;
});
replay(context, recording, 'stale:first', undefined, (request, url) => request.get(url));
replay(context, recording, 'serial:first', undefined, () => ({}), undefined, { drupalNodeId: 1 });
leftover(context, recording, undefined, () => ({ name: 'Lee', city: 'York' }));

declare const textPage: import('playwright').Page;
const textProfile = {
  open: () => Promise.resolve(textPage),
  read: async () => ({ name: 'Lee', city: 'London', days: 7 }),
  scenario: 'stale:first' as const,
};
stateprint.concurrentEdit({
  ...textProfile,
  first: { field: 'name', value: 'Sam', input: page => page.getByLabel('Name') },
  second: { field: 'city', value: 'Oslo', input: page => page.getByLabel('City') },
  save: page => page.getByRole('button').click(),
  close: page => page.close(),
});
const textForm = {
  ...textProfile,
  first: { field: 'name' as const, value: 'Sam', input: () => textPage.getByLabel('Name') },
  second: { field: 'city' as const, value: 'Oslo', input: () => textPage.getByLabel('City') },
  save: () => Promise.resolve(),
};
stateprint.concurrentEdit({
  ...textForm,
  // @ts-expect-error Text inputs require a persisted string.
  first: { ...textForm.first, field: 'days', value: '9' },
});
// @ts-expect-error Shared save cannot be mixed with per-field save.
stateprint.concurrentEdit({ ...textForm, first: { ...textForm.first, save() {} } });
// @ts-expect-error A text edit must have a shared save.
stateprint.concurrentEdit({ ...textForm, save: undefined });

const expectedStart: import('stateprint/record').RecordedPair = ['original', 'demonstrated'];
replay(context, recording, 'serial:first', undefined, undefined, expectedStart);
// @ts-expect-error An unknown value cannot be used as a safe starting point.
replay(context, recording, 'serial:first', undefined, undefined, ['changed', 'original']);
// @ts-expect-error Both recorded fields are required.
replay(context, recording, 'serial:first', undefined, undefined, ['original']);

replay(context, recording, 'serial:first', undefined, () => ({}), undefined, {
  beforeSave: (page) => page.keyboard.press('Tab'),
  verifyWrites: (responses, primary) => responses.length === 2 && primary === 1 && responses.every(r => r.ok()),
});

declare const responses: readonly import('playwright').Response[];
const checkedPlan: Promise<boolean> = matchesWritePlan(responses, 0, {
  primary: 0,
  steps: [
    { method: 'POST', status: 200, signature: 'primary', signals: ['ok=true'] },
    { method: 'POST', status: 204, signature: 'companion', signals: [] },
  ],
});
const reviewed = reviewWrites({ id: 'example', primary: 0, steps: [] },
  (writes, primary) => writes[primary]?.ok() === true);
reviewed(responses, 0);

leftover(context, recording, undefined, textProfile.read, {
  backgroundForm: { path: '/locks', fields: { action: 'heartbeat', id: '42', tick: /[0-9]+/ } },
});

replay(context, recording, 'stale:second', undefined, textProfile.read, undefined, {
  isRejected: async response => (await response.json()).code === 'stale_edit',
});

const saveDriver: SaveDriver = {
  edit: async page => page.getByRole('button').click(),
  read: request => request.get('/record'),
  saveCheck: {
    id: 1,
    effects: { details: { title: 'Next' }, move: { parent: 2 } },
    identify: request => request.url().endsWith('/move') ? 'move' : 'details',
  },
};
// @ts-expect-error Effects must use scalar values.
saveDriver.saveCheck.effects = { invalid: { tags: ['tag'] } };
const saveReport: Promise<SaveReport> = checkSave(context, 'http://localhost/', saveDriver);
void saveReport;

inspectBackground(context, 'http://localhost', 12000, { backgroundForm: wordpressPostLock('42') });
// @ts-expect-error The post ID must match a submitted string.
wordpressPostLock(42);
