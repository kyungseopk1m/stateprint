import type { CreationReport } from './creation.js';
import type { MembershipReport } from './membership.js';
import type { RecordId } from './presence.js';
import type { RemovalReport } from './removal.js';
import type { UpdateReport } from './update.js';

export class StateprintError extends Error {
  readonly code:
    | 'COLLECTION_CHANGED'
    | 'ALREADY_PRESENT'
    | 'NOT_CREATED'
    | 'PARTIAL_CREATION'
    | 'UNEXPECTED_REMOVAL'
    | 'MISSING_BEFORE'
    | 'NOT_REMOVED'
    | 'PARTIAL_REMOVAL'
    | 'ALREADY_MATCHED'
    | 'NOT_SAVED'
    | 'PARTIAL_SAVE'
    | 'UNEXPECTED_CHANGE';

  constructor(
    readonly report: CreationReport | MembershipReport | RemovalReport | UpdateReport,
    readonly missingBefore: readonly RecordId[] = [],
  ) {
    // A large successful batch can bury the one failed ID in a test runner.
    // Limit the text only. Keep each identifier whole and the report intact.
    const abbreviated = new Set<string>();
    function list(values: readonly RecordId[], source = 'error.report') {
      const items: string[] = [];
      let remaining = 200 - 2; // Reserve the brackets.
      for (const value of values) {
        if (items.length === 5) break;
        if (typeof value === 'string' && value.length > remaining) continue;
        const item = JSON.stringify(value);
        const size = item.length + (items.length ? 1 : 0);
        if (size > remaining) continue;
        items.push(item);
        remaining -= size;
      }
      const omitted = values.length - items.length;
      const shown = `[${items.join(',')}]`;
      if (!omitted) return shown;
      abbreviated.add(source);
      return items.length ? `${shown} (+${omitted} more)` : `(${omitted} omitted)`;
    }

    const lines = [report.name];
    if (report.firstMatchAttempt !== undefined) {
      lines.push(`Matched on read ${report.firstMatchAttempt}, then changed before confirmation.`);
    }
    let code: StateprintError['code'];
    if ('unexpectedlyAdded' in report) {
      code = 'COLLECTION_CHANGED';
      const { unexpectedlyAdded, unexpectedlyRemoved } = report;
      if (unexpectedlyAdded.length) lines.push(`Added: ${list(unexpectedlyAdded)}`);
      if (unexpectedlyRemoved.length) lines.push(`Removed: ${list(unexpectedlyRemoved)}`);
    } else if (missingBefore.length && ('created' in report || 'removed' in report)) {
      code = 'MISSING_BEFORE';
      lines.push(`Action skipped. Already absent: ${list(missingBefore, 'error.missingBefore')}`);
      if ('created' in report && report.alreadyPresent.length) {
        lines.push(`Already present: ${list(report.alreadyPresent)}`);
      }
    } else if ('created' in report && report.alreadyPresent.length) {
      code = 'ALREADY_PRESENT';
      lines.push(`Action skipped. Already present: ${list(report.alreadyPresent)}`);
    } else if ('created' in report) {
      const { created, missing, unexpectedlyRemoved } = report;
      if (unexpectedlyRemoved?.length) {
        code = 'UNEXPECTED_REMOVAL';
        lines.push(`Expected to stay present: ${list(unexpectedlyRemoved)}`);
      } else {
        code = created.length ? 'PARTIAL_CREATION' : 'NOT_CREATED';
        const total = created.length + missing.length;
        const noun = total === 1 ? 'creation' : 'creations';
        lines.push(`Expected ${total} ${noun}, observed ${created.length}.`);
      }
      if (missing.length) lines.push(`Still missing: ${list(missing)}`);
      lines.push(`Created: ${list(created)}`);
    } else if ('removed' in report) {
      const { removed, remaining, unexpectedlyRemoved } = report;
      if (unexpectedlyRemoved?.length) {
        code = 'UNEXPECTED_REMOVAL';
        lines.push(`Expected to stay present: ${list(unexpectedlyRemoved)}`);
      } else {
        code = removed.length === 0 ? 'NOT_REMOVED' : 'PARTIAL_REMOVAL';
        const total = removed.length + remaining.length;
        const noun = total === 1 ? 'deletion' : 'deletions';
        lines.push(`Expected ${total} ${noun}, observed ${removed.length}.`);
      }
      if (remaining.length) lines.push(`Still present: ${list(remaining)}`);
      lines.push(`Removed: ${list(removed)}`);
    } else {
      const { attempts, matched, mismatched, changed, alreadyMatched } = report;
      if (attempts === 0) {
        code = 'ALREADY_MATCHED';
        lines.push(`Action skipped. Already matched: ${list(alreadyMatched)}`);
      } else {
        const saved = matched.some((key) => !alreadyMatched.includes(key));
        code = changed.length ? 'UNEXPECTED_CHANGE' : saved ? 'PARTIAL_SAVE' : 'NOT_SAVED';
        const missed = mismatched.filter((key) => !alreadyMatched.includes(key));
        if (missed.length) lines.push(`Did not match: ${list(missed)}`);
        if (changed.length) lines.push(`Expected to stay unchanged: ${list(changed)}`);
        if (matched.length) lines.push(`Matched: ${list(matched)}`);
      }
    }
    if (abbreviated.size) {
      lines.push(`Full lists in ${[...abbreviated].join(' and ')}.`);
    }
    super(lines.join('\n'));
    this.name = 'StateprintError';
    this.code = code;
  }
}
