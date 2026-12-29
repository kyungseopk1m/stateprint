export async function loadStoredRecord(load: () => unknown) {
  let row: unknown;
  try {
    row = await load();
    if (row && typeof row === 'object' && 'ok' in row && typeof row.ok === 'function') {
      if (!row.ok() || !('json' in row) || typeof row.json !== 'function') throw new Error();
      row = await row.json();
    }
  } catch {
    // Do not surface the URL, response body or a helper's assertion details.
    throw new Error('READ_FAILED');
  }
  return row;
}

/** Map a JSON result or Playwright APIResponse to one pair of editor values. */
export function storedPairReader(
  load: () => unknown,
  options: {
    fields: readonly [string, string];
    checkboxes: readonly [boolean, boolean];
    id?: { path: string; value: unknown };
  },
) {
  const { fields, checkboxes, id } = options;
  const expected = id?.value;
  if (id && !((typeof expected === 'string' && expected.trim()) || Number.isSafeInteger(expected)))
    throw new Error('READ_ID_MISMATCH');

  return async () => {
    const row = await loadStoredRecord(load);

    function pick(path: string) {
      let current = row;
      for (const key of path.split('.')) {
        if (!current || typeof current !== 'object') throw new Error('READ_FIELD_MISMATCH');
        const entry = Object.getOwnPropertyDescriptor(current, key);
        if (!entry || !('value' in entry)) throw new Error('READ_FIELD_MISMATCH');
        current = entry.value;
      }
      return current;
    }
    if (id && pick(id.path) !== expected) throw new Error('READ_ID_MISMATCH');

    function value(index: 0 | 1) {
      const raw = pick(fields[index]);
      if (checkboxes[index]) {
        if (typeof raw === 'boolean') return raw;
      } else {
        if (typeof raw === 'string') return raw;
        if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
      }
      throw new Error('READ_FIELD_MISMATCH');
    }
    return { field1: value(0), field2: value(1) };
  };
}
