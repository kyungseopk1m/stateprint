import {
  stateprint,
  type CreationCheck,
  type CreationReport,
  type RecordId,
  type IdSnapshot,
  type MembershipCheck,
  type MembershipReport,
  type Presence,
  type RemovalCheck,
  type RemovalReport,
} from 'stateprint';

declare const ids: readonly string[];
declare const load: () => Promise<number[]>;

const check: Promise<RemovalReport<string>> = stateprint.verify({
  readAll: () => ids,
  action: async () => {},
  expect: { removed: ['alpha'] },
});

// @ts-expect-error The read callback determines the ID type.
stateprint.verify({ readAll: load, action() {}, expect: { removed: ['1'] } });

const records = () => [{ id: 'alpha' }];
// @ts-expect-error Project records to IDs before comparing them.
stateprint.verify({ readAll: records, action() {}, expect: { removed: ['alpha'] } });

const explicit: Promise<RemovalReport<number>> = stateprint.verify({
  lookup: async (ids) => ids.map((id) => ({ id, present: id > 0 })),
  action: async () => {},
  expect: { removed: [1, 2] },
});

const missingFlag = async () => [{ id: 'abc' }];
// @ts-expect-error An ID on its own does not establish presence.
stateprint.verify({ lookup: missingFlag, action() {}, expect: { removed: ['abc'] } });

declare function fetchPresence(ids: readonly string[]): Promise<{ id: string; present: boolean }[]>;
stateprint.verify({
  lookup: (ids) => fetchPresence(ids),
  action: async () => {},
  expect: { removed: ['alpha', 'beta'] },
});

const creation: CreationCheck<number> = {
  readAll: load,
  action() {},
  expect: { created: [1, 2] },
};
const created: Promise<CreationReport<number>> = stateprint.verify(creation);
created.then((report) => {
  const ids: readonly number[] = [...report.created, ...report.missing, ...report.alreadyPresent];
  const first: number | undefined = report.firstMatchAttempt;
});

const batch: CreationCheck<string> = {
  readAll: async () => ({ ids: [], total: 0 }),
  action() {},
  expect: { created: ['alpha'], retained: '*' },
};
const imported: Promise<CreationReport<string>> = stateprint.verify(batch);

const deletion: RemovalCheck<number> = {
  readAll: load,
  action() {},
  // @ts-expect-error A named check points to the bad ID before verify is called.
  expect: { removed: ['42'] },
};
const deleted: Promise<RemovalReport<number>> = stateprint.verify(deletion);

const stringCreation: Promise<CreationReport<string>> = stateprint.verify({
  lookup: (ids) => fetchPresence(ids),
  action() {},
  expect: { created: ['alpha', 'beta'] },
});

const guardedImport: Promise<CreationReport<string>> = stateprint.verify({
  lookup: (ids) => fetchPresence(ids),
  action() {},
  expect: { created: ['alpha'], retained: ['gamma'] },
});
guardedImport.then((report) => {
  const lost: readonly string[] | undefined = report.unexpectedlyRemoved;
});
stateprint.verify({ readAll: load, action() {}, expect: { created: [1], retained: '*' } });
// @ts-expect-error A lookup cannot protect records outside its selection.
stateprint.verify({ lookup: fetchPresence, action() {}, expect: { created: ['a'], retained: '*' } });
// @ts-expect-error Protected records must come from the same collection.
stateprint.verify({ readAll: load, action() {}, expect: { created: [1], retained: ['2'] } });

const guarded = stateprint.verify({
  lookup(ids) {
    // The batch contains both deletion targets and explicitly protected records.
    ids.includes('gamma');
    return fetchPresence(ids);
  },
  action() {},
  expect: { removed: ['alpha', 'beta'], retained: ['gamma'] },
});
guarded.then((report) => {
  const lost: readonly string[] | undefined = report.unexpectedlyRemoved;
});
stateprint.verify({ readAll: load, action() {}, expect: { removed: [1], retained: '*' } });

// @ts-expect-error A numeric collection cannot verify string IDs.
stateprint.verify({ readAll: load, action() {}, expect: { created: ['1'] } });
// @ts-expect-error Protected IDs must use the same type as the collection.
stateprint.verify({ readAll: load, action() {}, expect: { removed: [1], retained: ['2'] } });
const protectAll = { removed: ['alpha'], retained: '*' } as const;
// @ts-expect-error A lookup cannot protect records outside its selection.
stateprint.verify({ lookup: fetchPresence, action() {}, expect: protectAll });

const bothReaders = { lookup: fetchPresence, readAll: () => ids };
// @ts-expect-error Only one reader can supply the baseline.
stateprint.verify({ ...bothReaders, action() {}, expect: { created: ['a'] } });

const mixed = { created: [1], removed: [2] };
// @ts-expect-error One check cannot expect both a creation and a deletion.
stateprint.verify({ readAll: load, action() {}, expect: mixed });

declare const colors: () => readonly ('red' | 'blue')[];
// @ts-expect-error The list cannot contain green.
stateprint.verify({ readAll: colors, action() {}, expect: { created: ['green'] } });
// @ts-expect-error A protection key cannot widen the list's ID type.
stateprint.verify({ readAll: colors, action() {}, expect: { removed: ['red'], retained: ['green'] } });
// @ts-expect-error A protected ID cannot widen the list during creation either.
stateprint.verify({ readAll: colors, action() {}, expect: { created: ['red'], retained: ['green'] } });
// @ts-expect-error An impossible ID cannot be deleted.
stateprint.verify({ readAll: colors, action() {}, expect: { removed: ['green'] } });

declare const removalInput: RemovalCheck<string>;
declare const creationInput: CreationCheck<number>;
const removalResult: Promise<RemovalReport<string>> = stateprint.verify(removalInput);
const creationResult: Promise<CreationReport<number>> = stateprint.verify(creationInput);

function remove<Id extends RecordId>(input: RemovalCheck<Id>): Promise<RemovalReport<Id>> {
  return stateprint.verify(input);
}
function create<Id extends RecordId>(input: CreationCheck<Id>): Promise<CreationReport<Id>> {
  return stateprint.verify(input);
}
function protect<Id extends RecordId>(input: MembershipCheck<Id>): Promise<MembershipReport<Id>> {
  return stateprint.verify(input);
}

function checkBatch<Id extends RecordId>(
  lookup: (ids: readonly Id[]) => Promise<Presence<Id>[]>,
  targets: readonly Id[],
  retained: readonly Id[],
) {
  const created: Promise<CreationReport<Id>> = stateprint.verify({
    lookup, action() {}, expect: { created: targets, retained },
  });
  const removed: Promise<RemovalReport<Id>> = stateprint.verify({
    lookup, action() {}, expect: { removed: targets, retained },
  });
}

const wrongId = (ids: readonly number[]) => ids.map(id => ({ id: String(id), present: true }));
// @ts-expect-error A numeric lookup must return numeric IDs.
stateprint.verify({ lookup: wrongId, action() {}, expect: { created: [1] } });
// @ts-expect-error A numeric lookup must return numeric IDs.
stateprint.verify({ lookup: wrongId, action() {}, expect: { removed: [1] } });

declare const listTags: () => Promise<IdSnapshot<number>>;
const keepTags: MembershipCheck<number> = {
  readAll: listTags,
  action() {},
  expect: { unchanged: '*' },
};
const membership: Promise<MembershipReport<number>> = stateprint.verify(keepTags);
const names: Promise<MembershipReport<string>> = stateprint.verify({
  readAll: () => ids,
  action() {},
  expect: { unchanged: '*' },
});
// @ts-expect-error New IDs cannot be discovered by looking up known IDs.
stateprint.verify({ lookup: () => [], action() {}, expect: { unchanged: '*' } });
// @ts-expect-error Collections can only be protected as a whole.
stateprint.verify({ readAll: listTags, action() {}, expect: { unchanged: ['name'] } });
// @ts-expect-error The collection cannot change and stay unchanged in the same check.
stateprint.verify({ readAll: load, action() {}, expect: { unchanged: '*', created: [1] } });
// @ts-expect-error Report IDs must keep the type from the reader.
const invalidMembership: Promise<MembershipReport<string>> = stateprint.verify(keepTags);
const tagReport: Promise<CreationReport<number>> = stateprint.verify({
  readAll: listTags,
  action() {},
  expect: { created: [10] },
});
stateprint.verify({
  readAll: () => ({ ids: ['red', 'blue'] as const, total: 2 }),
  action() {},
  expect: { removed: ['blue'], retained: '*' },
});
// @ts-expect-error Counted lists must use the ID type returned by the reader.
stateprint.verify({ readAll: listTags, action() {}, expect: { removed: ['10'] } });
// @ts-expect-error A partial snapshot without a total cannot prove absence.
stateprint.verify({ readAll: () => ({ ids: [1] }), action() {}, expect: { created: [2] } });
// @ts-expect-error String counts are ambiguous.
stateprint.verify({ readAll: () => ({ ids: [1], total: '1' }), action() {}, expect: { removed: [1] } });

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
stateprint.verify({
  read: profile,
  action: () => {},
  // @ts-expect-error Only known scalar fields can be compared.
  expect: { saved: { settings: { theme: 'dark' } } },
});
stateprint.verify({
  read: profile,
  action: () => {},
  // @ts-expect-error The unchanged field must be in the same record.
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

stateprint.verify({
  async read() {
    return { enabled: false };
  },
  action() {},
  // @ts-expect-error Inline methods retain their actual field types.
  expect: { saved: { enabled: 'false' } },
});
stateprint.verify({
  async read() {
    return { name: 'A' };
  },
  action() {},
  // @ts-expect-error Inline methods cannot invent a field.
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

stateprint.verify({
  read: profile,
  action() {},
  // @ts-expect-error Wildcard checks require a flat record, including fields outside saved.
  expect: { saved: { title: 'New' }, unchanged: '*' },
});
stateprint.verify({
  async read() {
    return { name: 'Lee', active: false };
  },
  action() {},
  // @ts-expect-error Inline read methods still control value types in wildcard checks.
  expect: { saved: { active: 'false' }, unchanged: '*' },
});

// Playwright's APIResponse.json() may return an untyped object.
declare const json: () => Promise<any>;
stateprint.verify({
  read: json,
  action() {},
  expect: { saved: { name: 'Sam' }, unchanged: '*' },
});

interface Settings {
  enabled: boolean;
  colors: string[];
}
interface Bookmark {
  title: string;
  tags: readonly string[];
  settings: Settings;
}
declare const bookmark: () => Promise<Bookmark>;
const bookmarkCheck: import('stateprint').JsonUpdateCheck<Bookmark> = {
  read: bookmark,
  compare: 'json',
  action() {},
  expect: { saved: { title: 'New' }, unchanged: '*' },
};
const bookmarkResult: Promise<import('stateprint').UpdateReport> = stateprint.verify(bookmarkCheck);
stateprint.verify({
  read: bookmark,
  compare: 'json',
  action() {},
  expect: { saved: { settings: { enabled: true, colors: [] } }, unchanged: ['tags'] },
});
stateprint.verify({
  async read() { return { title: 'Old', tags: ['one'] }; },
  compare: 'json',
  action() {},
  expect: { saved: { tags: ['one', 'two'] }, unchanged: '*' },
});
stateprint.verify({ read: json, compare: 'json', action() {}, expect: { saved: { tags: [] }, unchanged: '*' } });
// @ts-expect-error Arrays require explicit JSON comparison.
stateprint.verify({ read: bookmark, action() {}, expect: { saved: { tags: ['new'] } } });
// @ts-expect-error The array element type comes from the reader.
stateprint.verify({ read: bookmark, compare: 'json', action() {}, expect: { saved: { tags: [1] } } });
// @ts-expect-error Compare the full nested value.
stateprint.verify({ read: bookmark, compare: 'json', action() {}, expect: { saved: { settings: { enabled: true } } } });
// @ts-expect-error A JSON check still requires real keys.
stateprint.verify({ read: bookmark, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: ['city'] } });
// @ts-expect-error JSON comparison only applies to a record.
stateprint.verify({ readAll: listTags, compare: 'json', action() {}, expect: { unchanged: '*' } });
const mixedComparison = { readAll: listTags, compare: 'json', action() {}, expect: { created: [1] } } as const;
// @ts-expect-error Passing through a variable should reject the same incompatible options.
stateprint.verify(mixedComparison);
declare const timestamped: () => { name: string; modified: Date; points: bigint[] };
// @ts-expect-error Dates and bigint arrays aren't JSON fields.
stateprint.verify({ read: timestamped, compare: 'json', action() {}, expect: { saved: { name: 'New' }, unchanged: '*' } });
stateprint.verify({ read: timestamped, compare: 'json', action() {}, expect: { saved: { name: 'New' } } });
// @ts-expect-error An inline async method still determines the element type.
stateprint.verify({ async read() { return { tags: ['one'] }; }, compare: 'json', action() {}, expect: { saved: { tags: [1] } } });
// @ts-expect-error An inline async method must return all named fields.
stateprint.verify({ async read() { return { tags: ['one'] }; }, compare: 'json', action() {}, expect: { saved: { missing: 'a' } } });
stateprint.verify({
  async read() { return await bookmark(); },
  compare: 'json',
  action() {},
  expect: { saved: { title: 'New' }, unchanged: '*' },
});

interface Owner { id: number }
interface Reviewer { id: number; since: Date }
declare const withReviewer: () => { title: string; owner: Owner; reviewer: Reviewer };
// @ts-expect-error A compatible sibling shape cannot hide an unsupported field.
stateprint.verify({ read: withReviewer, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });
declare const people: () => { title: string; person: Owner | Reviewer; team: (Owner | Reviewer)[] };
// @ts-expect-error Every member of a union must be comparable.
stateprint.verify({ read: people, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });
// @ts-expect-error A compatible union member cannot hide a nested Date.
stateprint.verify({ read: people, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: ['person'] } });
// @ts-expect-error An array can also contain a union.
stateprint.verify({ read: people, compare: 'json', action() {}, expect: { saved: { team: [] } } });
interface Folder { title: string; children: Folder[] }
declare const folders: () => { title: string; data: Folder };
stateprint.verify({ read: folders, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });

interface Topic { id: number; owner?: Reviewer }
declare const topic: () => { title: string; data: Topic };
const reviewed = { id: 1, owner: { id: 2, since: new Date() } };
// @ts-expect-error A reviewer also fits Topic but contains a Date.
stateprint.verify({ read: topic, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });
// @ts-expect-error Explicitly selecting the topic must check its owner too.
stateprint.verify({ read: topic, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: ['data'] } });
// @ts-expect-error The same restriction applies to the expected value.
stateprint.verify({ read: topic, compare: 'json', action() {}, expect: { saved: { data: reviewed } } });
stateprint.verify({ read: topic, compare: 'json', action() {}, expect: { saved: { title: 'New' } } });

declare const rawItems: () => { title: string; data: { items: any[]; since: Date } };
// @ts-expect-error An untyped array cannot hide an unsupported sibling.
stateprint.verify({ read: rawItems, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });
declare const rawMeta: () => { title: string; data: { meta: any; since: Date } };
// @ts-expect-error An untyped property cannot hide an unsupported sibling either.
stateprint.verify({ read: rawMeta, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });
declare const apiItems: () => { title: string; data: { items: any[]; since: string } };
stateprint.verify({ read: apiItems, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });

interface Section { name: string; next?: Subsection }
interface Subsection { name: string; next?: Entry }
interface Entry { name: string; next?: Section; edited?: Date }
declare const section: () => { title: string; data: Section };
// @ts-expect-error Mutually assignable shapes can differ further down the chain.
stateprint.verify({ read: section, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });

interface Author { name: string; books: Book[] }
interface Book { title: string; authors: Author[] }
declare const book: () => Book;
stateprint.verify({ read: book, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });

interface Employee { id: number; manager: Manager | null }
interface Manager extends Employee { since: Date }
declare const employee: () => { title: string; person: Employee };
// @ts-expect-error A recursive subtype can introduce a non-JSON field.
stateprint.verify({ read: employee, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });

interface Staff { id: number; manager: Lead | null }
interface Lead extends Staff { since: string }
declare const staff: () => { title: string; person: Staff };
stateprint.verify({ read: staff, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });

interface Step<Data extends object> { data: Data; next?: Step<Data & { prev: Data }> }
declare const steps: () => { title: string; data: Step<{ label: string }> };
stateprint.verify({ read: steps, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });

type NestedDate<N extends number, Path extends unknown[] = []> =
  Path['length'] extends N ? Date : { next: NestedDate<N, [...Path, 0]> };
declare const withinLimit: () => { title: string; data: NestedDate<15> };
declare const beyondLimit: () => { title: string; data: NestedDate<16> };
// @ts-expect-error The final level checked at compile time still contains a Date.
stateprint.verify({ read: withinLimit, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });
stateprint.verify({ read: beyondLimit, compare: 'json', action() {}, expect: { saved: { title: 'New' }, unchanged: '*' } });

for (const scenario of stateprint.editCases) {
  const edit: Promise<import('stateprint').ConcurrentEditReport> = stateprint.concurrentEdit({
    scenario,
    async open() { return { text: '', checked: false }; },
    inspect: editor => ({ name: editor.text, active: editor.checked }),
    async read() { return { name: 'old', active: false, id: 1 }; },
    first: { field: 'name', value: 'new', save: (editor, value) => { editor.text = value.toUpperCase(); } },
    second: { field: 'active', value: true, save: (editor, value) => { editor.checked = value; } },
  });
}

const twoFields = {
  scenario: 'serial:first' as const,
  open: () => ({}),
  inspect: () => ({ a: '', b: 1 }),
  read: () => ({ a: '', b: 1 }),
  second: { field: 'b' as const, value: 2, save() {} },
};
stateprint.concurrentEdit({
  ...twoFields,
  // @ts-expect-error Values have to match the persisted field.
  first: { field: 'a', value: 3, save() {} },
});
stateprint.concurrentEdit({
  ...twoFields,
  // @ts-expect-error The persisted row has no such field.
  first: { field: 'missing', value: 3, save() {} },
});

// The open/read method syntax must infer concrete editor and row types too.
stateprint.concurrentEdit({
  scenario: 'stale:first',
  async open() { return { text: '', checked: false }; },
  async read() { return { name: 'old', active: false }; },
  inspect: editor => ({ name: editor.text, active: editor.checked }),
  first: {
    field: 'name', value: 'Sam',
    fill: (editor, value) => {
      // @ts-expect-error A string is not a boolean.
      editor.checked = value;
      editor.text = value;
    },
    save() {},
  },
  // @ts-expect-error The active field is boolean.
  second: { field: 'active', value: 'wrong', save() {} },
});

declare function textBox(): { inputValue(): string; fill(value: string): void };
stateprint.concurrentEdit({
  scenario: 'serial:first',
  open: () => ({ title: textBox(), notes: textBox(), submit() {} }),
  read: () => ({ title: 'Draft', notes: 'Original' }),
  first: { field: 'title', value: 'Published', input: editor => editor.title },
  second: { field: 'notes', value: 'Updated', input: editor => editor.notes },
  save: editor => editor.submit(),
});
