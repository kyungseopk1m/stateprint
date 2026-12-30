import { createHash } from 'node:crypto';
import type { Page, Request, Response } from 'playwright';
import { withinLimit } from './record-timing.js';

export type WriteBatch = { primary: number; steps: string[] };
export type VerifyWrites = (responses: readonly Response[], primary: number) => boolean | Promise<boolean>;

export function writeFingerprint(request: Request, primary: boolean) {
  const url = new URL(request.url());
  const hash = createHash('sha256').update(JSON.stringify([
    request.method(),
    url.pathname,
    url.search,
    request.resourceType(),
    request.headers()['content-type']?.split(';')[0],
  ]));
  if (!primary) hash.update(request.postDataBuffer() ?? '');
  return hash.digest('hex');
}

export function validBatch({ primary, steps }: WriteBatch) {
  return Array.isArray(steps) && steps.length >= 2 && steps.length <= 4 &&
    Number.isInteger(primary) && primary >= 0 && primary < steps.length &&
    Array.from(steps).every((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
}

async function confirmBatch(
  page: Page,
  requests: Request[],
  batch: WriteBatch,
  check: VerifyWrites,
) {
  if (!validBatch(batch) || requests.length !== batch.steps.length) return false;
  const responses: Response[] = [];
  for (const [index, request] of requests.entries()) {
    if (
      writeFingerprint(request, index === batch.primary) !== batch.steps[index] ||
      request.frame() !== page.mainFrame() ||
      request.redirectedFrom() ||
      !['POST', 'PUT', 'PATCH'].includes(request.method()) ||
      (index !== batch.primary && !['xhr', 'fetch'].includes(request.resourceType()))
    ) return false;
    const response = await request.response();
    if (!response || response.fromServiceWorker()) return false;
    if (index !== batch.primary || !request.isNavigationRequest()) {
      if (!response.ok() || await response.finished()) return false;
    }
    responses.push(response);
  }
  return (await check(responses, batch.primary)) === true;
}

export async function verifyBatch(
  page: Page,
  requests: Request[],
  batch: WriteBatch,
  check: VerifyWrites,
) {
  return withinLimit(confirmBatch(page, requests, batch, check)).catch(() => false);
}
