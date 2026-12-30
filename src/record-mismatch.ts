import { ConcurrentEditError } from './concurrent.js';
import type { RecordedPair } from './record.js';

type Observed = RecordedPair[number] | 'changed';
export type ObservedPair = readonly [Observed, Observed];

export class SaveMismatch extends ConcurrentEditError {
  readonly mismatch;

  constructor(error: ConcurrentEditError, httpStatus: number, observed: ObservedPair) {
    super(error.code, error.scenario, error.fields, error.phase, error.confirmed);
    const save = error.code === 'FIRST_SAVE_MISMATCH' ? 1 : 2;
    const expected: RecordedPair =
      save === 2
        ? ['original', 'original']
        : error.scenario.endsWith(':first')
          ? ['original', 'demonstrated']
          : ['demonstrated', 'original'];
    this.mismatch = { save, httpStatus, expected, observed };
  }
}

export class SaveRejected extends SaveMismatch {
  constructor(error: ConcurrentEditError, observed: ObservedPair) {
    super(error, 200, observed);
    this.name = 'SaveRejected';
    this.message = 'The application rejected the second save (HTTP 200).';
  }
}
