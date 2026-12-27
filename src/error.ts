import type { RecordId, RemovalReport } from './removal.js';
import type { UpdateReport } from './update.js';

export class StateprintError extends Error {
  readonly code:
    | 'MISSING_BEFORE'
    | 'NOT_REMOVED'
    | 'PARTIAL_REMOVAL'
    | 'ALREADY_MATCHED'
    | 'NOT_SAVED'
    | 'PARTIAL_SAVE'
    | 'UNEXPECTED_CHANGE';

  constructor(
    readonly report: RemovalReport | UpdateReport,
    readonly missingBefore: readonly RecordId[] = [],
  ) {
    const lines = [report.name];
    if (report.firstMatchAttempt !== undefined) {
      lines.push(`Matched on read ${report.firstMatchAttempt}, then changed before confirmation.`);
    }
    let code: StateprintError['code'];
    if ('removed' in report) {
      const { removed, remaining } = report;
      if (missingBefore.length) {
        code = 'MISSING_BEFORE';
        lines.push(`Action skipped. Already absent: ${JSON.stringify(missingBefore)}`);
      } else {
        code = removed.length === 0 ? 'NOT_REMOVED' : 'PARTIAL_REMOVAL';
        lines.push(
          `Expected ${removed.length + remaining.length} deletions, observed ${removed.length}.`,
          `Still present: ${JSON.stringify(remaining)}`,
          `Removed: ${JSON.stringify(removed)}`,
        );
      }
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
