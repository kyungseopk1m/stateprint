import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { Response } from 'playwright';
import { writeFingerprint, type VerifyWrites } from './record-batch.js';

const flags = ['ok', 'success', 'value', 'result', 'status'] as const;

type Step = { method: string; status: number; signature: string; signals: string[]; statusHash?: string };
type WritePlan = { primary: number; steps: Step[] };

function hasError(value: unknown) {
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

export function statusDigest(status: string) {
  return createHash('sha256').update(status).digest('hex');
}

async function describe(response: Response, primary: boolean, statusHash?: string): Promise<Step | string> {
  const request = response.request();
  const type = response.headers()['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '';
  const identity = [new URL(response.url()).origin, type, writeFingerprint(request, primary)];
  if (!primary && response.status() === 302) {
    const next = request.redirectedTo();
    if (!next) return 'Missing redirect after a companion write.';
    identity.push(next.url());
  }
  const signature = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const signals: string[] = [];
  const json = response.status() !== 204 && (type === 'application/json' || type.endsWith('+json'));
  if (statusHash && !json) return 'Expected a JSON status on the primary response.';
  if (json) {
    const large = 'JSON response exceeds the size limit.';
    if (Number(response.headers()['content-length']) > 262144) return large;
    let body;
    try {
      const text = await response.text();
      if (text.length > 262144) return large;
      body = JSON.parse(text);
    } catch {
      return 'Could not read a JSON response. Check for navigation or invalid JSON.';
    }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return 'Expected a JSON object.';
    if ([body.error, body.errors, body.failed, body.failure].some(hasError))
      return 'Response contains an error indicator.';
    if (statusHash && (typeof body.status !== 'string' || statusDigest(body.status) !== statusHash))
      return 'The primary response did not match the expected status.';
    for (const key of flags) {
      if (key === 'status' && statusHash) continue;
      const value = body[key];
      if (value === undefined) continue;
      if (value === true || value === 'success' || value === 'ok') signals.push(key + '=' + value);
      else return `Unrecognized success indicator in "${key}". Check the application response.`;
    }
  }
  return { method: request.method(), status: response.status(), signature, signals, ...(statusHash && { statusHash }) };
}

export async function observeWrites(responses: readonly Response[], primary: number, statusHash?: string) {
  if (
    responses.length < 2 || responses.length > 4 ||
    !Number.isInteger(primary) || primary < 0 || primary >= responses.length
  ) return 'Expected a primary request in a group of two to four writes.';
  const steps: Step[] = [];
  for (const [i, response] of responses.entries()) {
    const step = await describe(response, i === primary, i === primary ? statusHash : undefined);
    if (typeof step === 'string') return `Write ${i + 1}: ${step}`;
    steps.push(step);
  }
  return { primary, steps };
}

export async function matchesWritePlan(
  responses: readonly Response[],
  primary: number,
  plan: WritePlan,
) {
  if (primary !== plan.primary || responses.length !== plan.steps.length) return false;
  const actual = await observeWrites(responses, primary, plan.steps[primary]?.statusHash);
  return isDeepStrictEqual(actual, plan);
}

const reviewKey = Symbol.for('stateprint.review.v1');

export function reviewId(plan: WritePlan, id: string) {
  return createHash('sha256').update(JSON.stringify([id, plan.primary, plan.steps])).digest('hex');
}

export function reviewWrites(plan: WritePlan & { id: string }, check: VerifyWrites | undefined): VerifyWrites {
  if (typeof check !== 'function') return () => false;
  const verify: VerifyWrites = async (responses, primary) =>
    await matchesWritePlan(responses, primary, { primary: plan.primary, steps: plan.steps }) &&
    await check(responses, primary) === true;
  return Object.defineProperty(verify, reviewKey, { value: reviewId(plan, plan.id) });
}

export function reviewed(verify: VerifyWrites | undefined, id: string) {
  return !!verify && Reflect.get(verify, reviewKey) === id;
}

export function draftWrites(plan: WritePlan, id?: string) {
  const source = `import { ${id ? 'reviewWrites' : 'matchesWritePlan'} } from 'stateprint/record';

const plan = {${id ? '\n  id: ' + JSON.stringify(id) + ',' : ''}
  primary: ${plan.primary},
  steps: [
${plan.steps.map((step) => '    ' + JSON.stringify(step) + ',').join('\n')}
  ],
};

`;
  if (id) return source + `// Replace undefined with a check of the target record and side effects.
export const verifyWrites = reviewWrites(plan, undefined);
`;
  return source + `export async function verifyWrites(responses, primary) {
  if (!(await matchesWritePlan(responses, primary, plan))) return false;
  // Check the target record and side effects before approving the save.
  return false;
}
`;
}
