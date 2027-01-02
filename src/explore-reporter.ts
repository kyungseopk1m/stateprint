import { writeFileSync } from 'node:fs';
import type {
  FullConfig,
  FullResult,
  Suite,
  TestCase,
  TestResult,
} from 'playwright/types/testReporter';
import Reporter from './reporter.js';

// A teardown failure invalidates an otherwise passing probe.
class ExploreReporter {
  private readonly observer = new Reporter();
  private count = 0;
  private completed = 0;
  private passed = false;
  private observation = '';
  private trace?: import('./runtime.js').Trace;
  private dom = '';
  private outcome = '';
  private error = false;
  private reason = 'RUNNER_FAILED';

  onBegin(config: FullConfig, suite: Suite) {
    this.observer.onBegin(config);
    this.count = suite.allTests().length;
  }

  onError() {
    this.error = true;
  }

  onTestEnd(test: TestCase, result: TestResult) {
    this.completed++;
    this.passed = result.status === 'passed' && test.expectedStatus === 'passed' && !result.retry;
    const observed = this.observer.observe(test, result);
    this.observation = observed.status;
    const [segment] = observed.segments;
    if (
      observed.status === 'save' &&
      observed.segments.length === 1 &&
      segment?.at &&
      observed.test &&
      segment.fields.every(
        (f) => f.at && f.action !== 'select' && f.at.file === observed.test!.file,
      )
    ) {
      this.trace = {
        fields: segment.fields.map((f) => f.at!.line),
        save: segment.at.line,
        external: segment.at.file !== observed.test.file,
      };
    }
    const message = result.error?.message ?? '';
    const oldOptions = 'Expected only these keys: scenario, open, inspect, read, first, second, close, timeoutMs, intervalMs, confirmAfterMs.';
    this.reason =
      message.match(
        /\b(READ_FAILED|READ_ID_MISMATCH|READ_FIELD_MISMATCH|ALREADY_MATCHED|EDITOR_MISMATCH|FIRST_SAVE_MISMATCH|SECOND_SAVE_MISMATCH|UNSTABLE_RESULT|UNCONFIRMED_OVERWRITE)\b/,
      )?.[1] ??
      (/Use --ready/.test(message)
        ? 'NEEDS_READY'
        : message.includes(oldOptions) || /Missing stateprint\.(?:concurrentEdit|storedPairReader)|Cannot find (?:module|package) ['"]stateprint/.test(
              message,
            )
          ? 'MISSING_STATEPRINT'
          : result.status === 'timedOut'
            ? 'TIMEOUT'
            : result.status === 'skipped'
              ? 'SKIPPED'
              : 'TEST_FAILED');
    const links = result.annotations.filter((a) => a.type === 'stateprint-dom');
    if (links.length === 1 && ['PATCH', 'POST', 'PUT'].includes(links[0]?.description ?? ''))
      this.dom = links[0]!.description!;
    const evidence = result.annotations.filter((a) => a.type === 'stateprint');
    if (evidence.length === 1) {
      const value = evidence[0]?.description;
      if (value === 'preserved' || value === 'overwritten') this.outcome = value;
    }
  }

  onEnd(result: FullResult) {
    const path = process.env.STATEPRINT_RESULT;
    if (!path) return;
    writeFileSync(
      path,
      JSON.stringify({
        count: this.count,
        completed: this.completed,
        passed: this.passed,
        valid: !this.error && result.status === 'passed',
        observation: this.observation,
        trace: this.trace,
        dom: this.dom,
        outcome: this.outcome,
        reason: this.reason,
      }),
      { flag: 'wx', mode: 0o600 },
    );
  }
}
export = ExploreReporter;
