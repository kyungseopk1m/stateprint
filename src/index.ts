import { verifyRemoval, type RecordId, type RemovalCheck, type RemovalReport } from './removal.js';
import {
  verifyUpdate,
  type FieldValue,
  type UpdateCheck,
  type UpdateInput,
  type UpdateReport,
} from './update.js';

export { StateprintError } from './error.js';
export type { Presence, RecordId, RemovalCheck, RemovalReport } from './removal.js';
export type { UpdateCheck, UpdateReport } from './update.js';

function verify<Id extends RecordId>(check: RemovalCheck<Id>): Promise<RemovalReport<Id>>;
// An open contextual type lets inline read() methods infer their own return shape.
function verify<Row extends object = Record<string, FieldValue>>(
  check: UpdateCheck<Row>,
): Promise<UpdateReport>;
async function verify(check: RemovalCheck<RecordId> | UpdateInput) {
  const { expect } = check;
  if (!expect || typeof expect !== 'object') throw new TypeError('Provide an expectation.');
  const allowed = 'read' in check ? ['saved', 'unchanged'] : ['removed'];
  if (Object.keys(expect).some((key) => !allowed.includes(key))) {
    throw new TypeError(`Expected only these keys in expect: ${allowed.join(', ')}.`);
  }
  if ('read' in check) {
    if ('lookup' in check || 'readAll' in check || !Object.hasOwn(expect, 'saved')) {
      throw new TypeError(
        'For updates, provide read() and expect.saved. For deletions, use lookup(ids) or readAll().',
      );
    }
    return verifyUpdate(check);
  }
  if (!Object.hasOwn(expect, 'removed')) {
    throw new TypeError('Provide expect.removed for a deletion.');
  }
  return verifyRemoval(check);
}

export const stateprint = { verify };
