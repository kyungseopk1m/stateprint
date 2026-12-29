import { concurrentEdit, editCases } from './concurrent.js';
import { verifyCreation, type CreationCheck, type CreationReport } from './creation.js';
import {
  verifyMembership,
  type MembershipCheck,
  type MembershipReport,
} from './membership.js';
import { verifyRemoval, type RemovalCheck, type RemovalReport } from './removal.js';
import type { List, Lookup, RecordId } from './presence.js';
import {
  verifyUpdate,
  type FieldValue,
  type JsonUpdateCheck,
  type JsonValue,
  type UpdateCheck,
  type UpdateInput,
  type UpdateReport,
} from './update.js';

export { StateprintError } from './error.js';
export type { IdSnapshot, Presence, RecordId } from './presence.js';
export type { CreationCheck, CreationReport } from './creation.js';
export type { MembershipCheck, MembershipReport } from './membership.js';
export type { RemovalCheck, RemovalReport } from './removal.js';
export type { JsonUpdateCheck, UpdateCheck, UpdateReport } from './update.js';

type CollectionCheck = RemovalCheck<RecordId> | CreationCheck<RecordId> | MembershipCheck<RecordId>;

function isMembership(check: CollectionCheck): check is MembershipCheck<RecordId> {
  return Object.hasOwn(check.expect, 'unchanged');
}

function isCreation(check: CollectionCheck): check is CreationCheck<RecordId> {
  return Object.hasOwn(check.expect, 'created');
}

function checkKeys(input: object, allowed: string[], source: 'expect' | 'the check' = 'expect') {
  for (const key of Object.getOwnPropertyNames(input)) {
    if (allowed.includes(key)) continue;
    if (source === 'the check' && (key === 'unchanged' || key === 'retained')) {
      throw new TypeError(
        'Use expect.unchanged for saves or collection checks and expect.retained for imports or deletions.',
      );
    }
    throw new TypeError(`Expected only these keys in ${source}: ${allowed.join(', ')}.`);
  }
}

// Inline lookups infer IDs from the selection. For a complete list, only the
// reader determines the ID type, so an impossible ID cannot widen that list.
type Reader<Id extends RecordId> = List<Id> | Lookup<Id>;

function verify<Id extends RecordId>(
  check: RemovalCheck<Id> & Lookup<Id>,
): Promise<RemovalReport<Id>>;
function verify<Id extends RecordId>(
  check: RemovalCheck<NoInfer<Id>> & Reader<Id>,
): Promise<RemovalReport<Id>>;
function verify<Id extends RecordId>(
  check: CreationCheck<Id> & Lookup<Id>,
): Promise<CreationReport<Id>>;
function verify<Id extends RecordId>(
  check: CreationCheck<NoInfer<Id>> & Reader<Id>,
): Promise<CreationReport<Id>>;
function verify<Id extends RecordId>(
  check: MembershipCheck<Id>,
): Promise<MembershipReport<Id>>;
// An open contextual type lets inline read() methods infer their own return shape.
function verify<Row extends object = Record<string, JsonValue>>(
  check: JsonUpdateCheck<Row>,
): Promise<UpdateReport>;
function verify<Row extends object = Record<string, FieldValue>>(
  check: UpdateCheck<Row>,
): Promise<UpdateReport>;
async function verify(check: CollectionCheck | UpdateInput) {
  const { expect } = check;
  if (!expect || typeof expect !== 'object') throw new TypeError('Provide an expectation.');
  checkKeys(check, [
    'name', 'read', 'readAll', 'lookup', 'action', 'expect', 'compare',
    'timeoutMs', 'intervalMs', 'confirmAfterMs',
  ], 'the check');
  if (check.compare !== undefined && (check.compare !== 'json' || !('read' in check))) {
    throw new TypeError("Use compare: 'json' with read() for an update.");
  }
  if ('read' in check) {
    checkKeys(expect, ['saved', 'unchanged']);
    if ('lookup' in check || 'readAll' in check || !Object.hasOwn(expect, 'saved')) {
      throw new TypeError('For updates, provide only read() and expect.saved.');
    }
    return verifyUpdate(check);
  }
  if (isMembership(check)) {
    checkKeys(expect, ['unchanged']);
    return verifyMembership(check);
  }
  if (isCreation(check)) {
    checkKeys(expect, ['created', 'retained']);
    return verifyCreation(check);
  }
  checkKeys(expect, ['removed', 'retained']);
  if (!Object.hasOwn(expect, 'removed')) {
    throw new TypeError('Provide expect.created, expect.removed or expect.unchanged for a collection.');
  }
  return verifyRemoval(check);
}

export const stateprint = { verify, concurrentEdit, editCases };

export { ConcurrentEditError } from './concurrent.js';
export type { ConcurrentEditCheck, ConcurrentTextEditCheck, ConcurrentEditReport, EditCase } from './concurrent.js';
export { storedPairReader } from './stored.js';
