import { stateprint, type RemovalReport } from 'stateprint';

declare const ids: readonly string[];
declare const load: () => Promise<number[]>;

const check: Promise<RemovalReport<string>> = stateprint.verify({
  readAll: () => ids,
  action: async () => {},
  expect: { removed: ['alpha'] },
});

// @ts-expect-error The read callback determines the ID type.
stateprint.verify({
  readAll: load,
  action: () => {},
  expect: { removed: ['1'] },
});

// @ts-expect-error Project records to IDs before comparing them.
stateprint.verify({
  readAll: () => [{ id: 'alpha' }],
  action: async () => {},
  expect: { removed: ['alpha'] },
});

const explicit: Promise<RemovalReport<number>> = stateprint.verify({
  lookup: async (ids) => ids.map((id) => ({ id, present: id > 0 })),
  action: async () => {},
  expect: { removed: [1, 2] },
});

// @ts-expect-error Missing rows do not imply absence.
stateprint.verify({
  lookup: async () => [{ id: 'abc' }],
  action: async () => {},
  expect: { removed: ['abc'] },
});

declare function fetchPresence(ids: readonly string[]): Promise<{ id: string; present: boolean }[]>;
stateprint.verify({
  lookup: (ids) => fetchPresence(ids),
  action: async () => {},
  expect: { removed: ['alpha', 'beta'] },
});

interface Profile {
  title: string;
  visits: number;
  city: string | null;
  settings: { theme: string };
}
declare const profile: () => Promise<Profile>;
const update: Promise<import('stateprint').UpdateReport> = stateprint.verify({
  read: profile,
  action: () => {},
  expect: { saved: { title: 'Hello', visits: 0, city: null }, unchanged: [] },
});

// @ts-expect-error Compare fields using the type returned by read.
stateprint.verify({ read: profile, action: () => {}, expect: { saved: { visits: '0' } } });
// @ts-expect-error Only known scalar fields can be compared.
stateprint.verify({
  read: profile,
  action: () => {},
  expect: { saved: { settings: { theme: 'dark' } } },
});
// @ts-expect-error The unchanged field must be in the same record.
stateprint.verify({
  read: profile,
  action: () => {},
  expect: { saved: { title: 'X' }, unchanged: ['missing'] },
});

declare const address: () => { address: { city: string } };
// @ts-expect-error No scalar keys are available for comparison.
stateprint.verify({ read: address, action() {}, expect: { saved: { unknown: 1 } } });
// @ts-expect-error At least one expected value is required.
stateprint.verify({ read: profile, action() {}, expect: { saved: {} } });

declare const optional: () => { nickname?: string };
// @ts-expect-error Project an optional value to an explicit scalar or null first.
stateprint.verify({ read: optional, action() {}, expect: { saved: { nickname: 'Sam' } } });
stateprint.verify({
  read: () => ({ nickname: optional().nickname ?? null }),
  action() {},
  expect: { saved: { nickname: 'Sam' } },
});

// The async method must determine the record type, including fields outside unchanged.
stateprint.verify({
  async read() {
    const profile: { name: string; city: string } = { name: 'Lee', city: 'London' };
    return profile;
  },
  async action() {},
  expect: { saved: { name: 'Sam' }, unchanged: ['city'] },
});

// @ts-expect-error Inline methods retain their actual field types.
stateprint.verify({
  async read() {
    return { enabled: false };
  },
  action() {},
  expect: { saved: { enabled: 'false' } },
});
// @ts-expect-error Inline methods cannot invent a field.
stateprint.verify({
  async read() {
    return { name: 'A' };
  },
  action() {},
  expect: { saved: { title: 'B' } },
});

stateprint.verify({
  read() {
    return { name: 'Lee', city: null, active: false };
  },
  action() {},
  expect: { saved: { name: 'Sam' }, unchanged: '*' },
});

declare const projected: () => Promise<{ name: string; city?: string }>;
stateprint.verify({
  read: projected,
  action() {},
  expect: { saved: { name: 'Sam' }, unchanged: '*' },
});

// @ts-expect-error Wildcard checks require a flat record, including fields outside saved.
stateprint.verify({
  read: profile,
  action() {},
  expect: { saved: { title: 'New' }, unchanged: '*' },
});
// @ts-expect-error Inline read methods still control value types in wildcard checks.
stateprint.verify({
  async read() {
    return { name: 'Lee', active: false };
  },
  action() {},
  expect: { saved: { active: 'false' }, unchanged: '*' },
});

// Playwright's APIResponse.json() may return an untyped object.
declare const json: () => Promise<any>;
stateprint.verify({
  read: json,
  action() {},
  expect: { saved: { name: 'Sam' }, unchanged: '*' },
});
