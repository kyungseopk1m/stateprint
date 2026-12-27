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
    const lines = [report.name];
    if (report.firstMatchAttempt !== undefined) {
      lines.push(`Matched on read ${report.firstMatchAttempt}, then changed before confirmation.`);
    }
    let code: StateprintError['code'];
    if ('unexpectedlyAdded' in report) {
      code = 'COLLECTION_CHANGED';
      const { unexpectedlyAdded, unexpectedlyRemoved } = report;
      if (unexpectedlyAdded.length) lines.push(`Added: ${JSON.stringify(unexpectedlyAdded)}`);
      if (unexpectedlyRemoved.length) lines.push(`Removed: ${JSON.stringify(unexpectedlyRemoved)}`);
    } else if (missingBefore.length && ('created' in report || 'removed' in report)) {
      code = 'MISSING_BEFORE';
      lines.push(`Action skipped. Already absent: ${JSON.stringify(missingBefore)}`);
      if ('created' in report && report.alreadyPresent.length) {
        lines.push(`Already present: ${JSON.stringify(report.alreadyPresent)}`);
      }
    } else if ('created' in report && report.alreadyPresent.length) {
      code = 'ALREADY_PRESENT';
      lines.push(`Action skipped. Already present: ${JSON.stringify(report.alreadyPresent)}`);
    } else if ('created' in report) {
      const { created, missing, unexpectedlyRemoved } = report;
      if (unexpectedlyRemoved?.length) {
        code = 'UNEXPECTED_REMOVAL';
        lines.push(`Expected to stay present: ${JSON.stringify(unexpectedlyRemoved)}`);
      } else {
        code = created.length ? 'PARTIAL_CREATION' : 'NOT_CREATED';
        lines.push(`Expected ${created.length + missing.length} creations, observed ${created.length}.`);
      }
      if (missing.length) lines.push(`Still missing: ${JSON.stringify(missing)}`);
      lines.push(`Created: ${JSON.stringify(created)}`);
    } else if ('removed' in report) {
      const { removed, remaining, unexpectedlyRemoved } = report;
      if (unexpectedlyRemoved?.length) {
        code = 'UNEXPECTED_REMOVAL';
        lines.push(`Expected to stay present: ${JSON.stringify(unexpectedlyRemoved)}`);
      } else {
        code = removed.length === 0 ? 'NOT_REMOVED' : 'PARTIAL_REMOVAL';
        lines.push(`Expected ${removed.length + remaining.length} deletions, observed ${removed.length}.`);
      }
      if (remaining.length) lines.push(`Still present: ${JSON.stringify(remaining)}`);
      lines.push(`Removed: ${JSON.stringify(removed)}`);
    } else {
      const { attempts, matched, mismatched, changed, alreadyMatched } = report;
      if (attempts === 0) {
        code = 'ALREADY_MATCHED';
        lines.push(`Action skipped. Already matched: ${JSON.stringify(alreadyMatched)}`);
      } else {
        const saved = matched.some((key) => !alreadyMatched.includes(key));
        code = changed.length ? 'UNEXPECTED_CHANGE' : saved ? 'PARTIAL_SAVE' : 'NOT_SAVED';
        const missed = mismatched.filter((key) => !alreadyMatched.includes(key));
        if (missed.length) lines.push(`Did not match: ${JSON.stringify(missed)}`);
        if (changed.length) lines.push(`Expected to stay unchanged: ${JSON.stringify(changed)}`);
        if (matched.length) lines.push(`Matched: ${JSON.stringify(matched)}`);
      }
    }
    super(lines.join('\n'));
    this.name = 'StateprintError';
    this.code = code;
  }
}
