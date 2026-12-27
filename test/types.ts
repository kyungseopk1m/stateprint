import { stateprint, type RemovalReport } from 'stateprint';

declare const ids: readonly string[];
declare const load: () => Promise<number[]>;

const check: Promise<RemovalReport<string>> = stateprint.verify({
  readAll: () => ids,
  action: async () => {},
  expect: { removed: ['alpha'] },
});

stateprint.verify({
  readAll: load,
  action: () => {},
  // @ts-expect-error The read callback determines the ID type.
  expect: { removed: ['1'] },
});

stateprint.verify({
  // @ts-expect-error Project records to IDs before comparing them.
  readAll: () => [{ id: 'alpha' }],
  action: async () => {},
  expect: { removed: ['alpha'] },
});

const explicit: Promise<RemovalReport<number>> = stateprint.verify({
  lookup: async (ids) => ids.map((id) => ({ id, present: id > 0 })),
  action: async () => {},
  expect: { removed: [1, 2] },
});

stateprint.verify({
  // @ts-expect-error Missing rows do not imply absence.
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
