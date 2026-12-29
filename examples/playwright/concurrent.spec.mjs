import { expect, test } from 'playwright/test';
import { stateprint } from 'stateprint';
import { startProfile } from './profile.mjs';

const save = async (page) => {
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status')).toHaveText('Profile saved');
};

for (const mode of ['PATCH', 'PUT', 'two PATCH requests']) {
  const split = mode === 'two PATCH requests';
  const path = split ? '/?split' : mode === 'PUT' ? '/?full' : '/';
  for (const scenario of stateprint.editCases) {
    test(`${mode} ${scenario}`, async ({ context, request }) => {
      const app = await startProfile();
      try {
        const result = stateprint.concurrentEdit({
          scenario,
          open: async () => {
            const page = await context.newPage();
            await page.goto(app.baseURL + path);
            return page;
          },
          read: async () => {
            const response = await request.get(app.baseURL + '/profile');
            expect(response.ok()).toBeTruthy();
            return response.json();
          },
          first: { field: 'name', value: 'Sam', input: (page) => page.getByLabel('Name') },
          second: { field: 'city', value: 'Paris', input: (page) => page.getByLabel('City') },
          save,
          confirmAfterMs: 150,
          close: (page) => page.close(),
        });

        // This fixture deliberately overwrites a field when a stale form sends both.
        if (mode !== 'PATCH' && scenario.startsWith('stale')) {
          await expect(result).rejects.toMatchObject({
            code: 'OVERWRITTEN',
            confirmed: true,
            fields: [scenario === 'stale:first' ? 'name' : 'city'],
          });
        } else {
          await result;
        }
        if (split) {
          expect(app.writes.map(Object.keys)).toEqual([['city'], ['name'], ['city'], ['name']]);
        } else expect(app.writes).toHaveLength(2);
        expect(context.pages()).toHaveLength(0);
      } finally {
        app.close();
      }
    });
  }
}
