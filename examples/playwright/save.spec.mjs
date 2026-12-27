import { expect, test } from 'playwright/test';
import { stateprint, StateprintError } from 'stateprint';
import { startProfile } from './profile.mjs';

const profileTest = test.extend({
  editor: async ({ page, context }, use) => {
    const app = await startProfile();
    try {
      const read = async () => {
        const response = await page.request.get(app.baseURL + '/profile');
        await expect(response).toBeOK();
        return response.json();
      };
      const save = async (tab) => {
        await tab.getByRole('button', { name: 'Save' }).click();
        await expect(tab.getByRole('status')).toHaveText('Profile saved');
      };
      await use(async (path) => {
        const otherTab = await context.newPage();
        await page.goto(app.baseURL + path);
        await otherTab.goto(app.baseURL);
        await otherTab.getByLabel('City').fill('Paris');
        await save(otherTab);
        expect((await read()).city).toBe('Paris');
        await expect(page.getByLabel('City')).toHaveValue('London');
        await page.getByLabel('Name').fill('Sam');
        return { read, action: () => save(page) };
      });
      expect(app.writes).toHaveLength(2);
    } finally {
      app.close();
    }
  },
});

profileTest('the toast and saved name both pass despite the overwrite', async ({ editor }) => {
  const { read, action } = await editor('/?full');
  await action();
  const after = await read();
  expect(after.name).toBe('Sam');
  expect(after.city).toBe('London'); // The stale form reverted Paris.
});

profileTest('a full Playwright comparison also catches the lost edit', async ({ editor }) => {
  const { read, action } = await editor('/?full');
  const before = await read();
  await action();
  const after = await read();
  expect(after).not.toEqual({ ...before, name: 'Sam' });
  expect(after).toEqual({ name: 'Sam', city: 'London' });
});

profileTest('Stateprint names the overwritten field', async ({ editor }) => {
  const { read, action } = await editor('/?full');
  const error = await stateprint.verify({
    read,
    action,
    expect: { saved: { name: 'Sam' }, unchanged: '*' },
  }).catch((cause) => cause);
  expect(error).toBeInstanceOf(StateprintError);
  expect(error).toMatchObject({
    code: 'UNEXPECTED_CHANGE',
    report: { matched: ['name'], changed: ['city'] },
  });
  expect(error.message).toBe(
    'Save changes\nExpected to stay unchanged: ["city"]\nMatched: ["name"]',
  );
  console.log(`Expected failure (${error.code})\n${error}`);
});

profileTest('saving only edited fields preserves the other tab’s change', async ({ editor }) => {
  const { read, action } = await editor('/');
  await stateprint.verify({
    read,
    action,
    expect: { saved: { name: 'Sam' }, unchanged: '*' },
  });
  expect(await read()).toEqual({ name: 'Sam', city: 'Paris' });
});
