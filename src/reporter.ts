import type { FullConfig, TestCase, TestResult, TestStep } from 'playwright/types/testReporter';
import { basename, isAbsolute, relative } from 'node:path';

// Only public reporter metadata. Never serialize titles, locator strings or values.
type Site = { file: string; line: number };
type Field = { action: 'text' | 'checkbox' | 'select'; at?: Site };
type Segment = { fields: Field[]; boundary: 'save' | 'review'; at?: Site };

const sensitive =
  /password|passcode|secret|credential|token|api[ _-]?key|\b(?:pin|pwd|otp|pass)\b/i;
const unrelated = /search|filter|confirm[ _-]?(?:email|name)|captcha/i;
const creationTitle = /^(?:should )?(?:create|register|sign up|log in)\b/i;
const create = /['"](?:create|register|sign[ _-]?up|new)(?:[ '"_-]|$)/i;
const discard = /['"/]#?(?:cancel|back|delete|log[ _-]?in|sign[ _-]?in)(?:[ '/"_-]|$)/i;
const ambiguous = /['"/](?:close|remove|save|update|apply|submit)\b/i;
const option = /getByRole\(['"](?:option|tab|checkbox|radio|menuitemcheckbox)['"]/i;
const nextStep = /['"](?:continue|next)['"]/i;

// Prefer an ambiguous candidate to calling a tab or an option a save.
function saveButton(locator: string) {
  if (/\b(?:filters?|search)\b/i.test(locator)) return false;
  if (/getByRole\(['"]button['"]/i.test(locator))
    return /name:\s*['"](?:save|update|apply|submit)\b/i.test(locator);
  return (
    /(?:getByTestId|locator)\(['"]#?(?:action[-_])?(?:save|update|apply|submit)(?:[-_]?button)?['"]\)$/i.test(
      locator,
    ) || /button\[type=['"]?submit/i.test(locator)
  );
}

class StateprintReporter {
  private root = '';

  onBegin(config: FullConfig) {
    this.root = config.rootDir;
  }

  printsToStdio() {
    return true;
  }

  private site(location: TestStep['location']): Site | undefined {
    if (!location) return;
    const name = relative(this.root, location.file);
    return {
      file: name.startsWith('..') || isAbsolute(name) ? basename(location.file) : name,
      line: location.line,
    };
  }

  onTestEnd(test: TestCase, result: TestResult) {
    console.log('stateprint ' + JSON.stringify(this.observe(test, result)));
  }

  observe(test: TestCase, result: TestResult) {
    const testSite = this.site(test.location);
    const report = (status: string, segments: Segment[] = []) => ({
      test: testSite,
      retry: result.retry,
      status,
      segments,
    });
    if (result.status !== 'passed' || test.expectedStatus !== 'passed') return report('incomplete');

    const segments: Segment[] = [];
    const fields = new Map<string, Field>();
    let excluded = false;
    let creating = creationTitle.test(test.title.trim());
    let wizard = false;
    let uncertain = false;
    let between = false;
    let missing = false;
    let actions = 0;
    let pages = 0;

    function close(boundary: Segment['boundary'], at?: Site) {
      if (!excluded && !creating && fields.size > 1)
        segments.push({
          boundary: wizard || uncertain ? 'review' : boundary,
          fields: Array.from(fields.values()),
          ...(at && { at }),
        });
      fields.clear();
      uncertain = between = false;
      excluded = false;
    }

    const visit = (step: TestStep, setup = false) => {
      const skipFields = setup || step.category === 'hook' || step.category === 'fixture';
      if (step.category !== 'pw:api' || step.steps.length) {
        for (const child of step.steps) visit(child, skipFields);
        return;
      }
      const title = step.title;
      if (
        /^(?:Navigate|Reload|Go back|Go forward|Create page|Close page|Set content)\b/.test(title)
      ) {
        if (title === 'Create page') pages++;
        close('review');
        wizard = false;
        if (title.startsWith('Navigate')) {
          const url: unknown = step.params?.url;
          creating =
            creationTitle.test(test.title.trim()) ||
            (typeof url === 'string' && /\/(?:new|create|register|signup)(?:[/?#]|$)/i.test(url));
        }
        return;
      }
      if (step.error) return;
      if (skipFields) {
        const locator: unknown = step.params?.locator;
        if (title === 'Click' && typeof locator === 'string' && !option.test(locator)) {
          if (create.test(locator)) creating = true;
          else if (saveButton(locator) || discard.test(locator)) creating = false;
        }
        return;
      }
      if (
        title !== 'Clear' &&
        !/^(?:Fill|Type|Check|Uncheck|Select option|Click|Press)\b/.test(title)
      )
        return;
      if (title.startsWith('Press')) {
        if (step.params?.key === 'Enter') close('review', this.site(step.location));
        return;
      }
      actions++;
      const locator: unknown = step.params?.locator;
      if (typeof locator !== 'string' || !locator) {
        missing = true;
        return;
      }
      const at = this.site(step.location);
      if (title === 'Click') {
        if (option.test(locator)) return;
        if (nextStep.test(locator)) {
          wizard = true;
          close('review', at);
        } else if (create.test(locator) || discard.test(locator)) {
          creating = create.test(locator);
          fields.clear();
          excluded = uncertain = between = false;
        } else if (saveButton(locator)) {
          close('save', at);
          creating = false;
        } else if (fields.size) {
          between = true;
          if (ambiguous.test(locator)) uncertain = true;
        }
        return;
      }

      if (sensitive.test(locator)) {
        excluded = true;
        return;
      }
      if (title === 'Clear') {
        fields.delete(locator);
        return;
      }
      if (
        unrelated.test(locator.replace(/\.filter\(/g, '(')) ||
        (!title.startsWith('Select') && /combobox/i.test(locator))
      )
        return;
      const action = title.startsWith('Select')
        ? 'select'
        : /^(?:Un)?[Cc]heck/.test(title)
          ? 'checkbox'
          : 'text';
      if (between) uncertain = true;
      fields.set(locator, { action, ...(at && { at }) });
    };
    for (const step of result.steps) visit(step);
    if (missing) return report('unsupported');
    close('review');
    if (pages > 1) for (const segment of segments) segment.boundary = 'review';
    return report(
      segments.some((s) => s.boundary === 'save')
        ? 'save'
        : segments.length
          ? 'review'
          : actions
            ? 'none'
            : 'no-actions',
      segments,
    );
  }
}

export = StateprintReporter;
