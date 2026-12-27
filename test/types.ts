import { stateprint, type RemovalReport } from 'stateprint';

declare const ids: readonly string[];
declare const load: () => Promise<number[]>;

const check: Promise<RemovalReport<string>> = stateprint.verify({
  read: () => ids,
  action: async () => {},
  expect: { removed: ['alpha'] },
});

stateprint.verify({
  read: load,
  action: () => {},
  // @ts-expect-error The read callback determines the ID type.
  expect: { removed: ['1'] },
});

stateprint.verify({
  // @ts-expect-error Project records to IDs before comparing them.
  read: () => [{ id: 'alpha' }],
  action: async () => {},
  expect: { removed: ['alpha'] },
});
