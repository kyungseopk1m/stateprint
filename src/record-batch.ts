import { createHash } from 'node:crypto';
import type { Page, Request, Response } from 'playwright';
import { withinLimit } from './record-timing.js';

export type WriteBatch = { primary: number; steps: string[]; multipart?: string };
export type VerifyWrites = (responses: readonly Response[], primary: number) => boolean | Promise<boolean>;

export function multipartFields(request: Request) {
  const type = request.headers()['content-type'] ?? '';
  const boundary = /^multipart\/form-data;\s*boundary=([a-z0-9_-]{1,70})$/i.exec(type)?.[1];
  if (!boundary) return;
  const data = request.postDataBuffer();
  if (!data || data.length > 262144) return;
  const parts = data.toString('latin1').split('--' + boundary);
  if (parts.shift() !== '' || !/^--(?:\r\n)?$/.test(parts.pop() ?? '') || !parts.length) return;
  const names = new Set<string>();
  for (const part of parts) {
    const name = /^\r\nContent-Disposition: form-data; name="([a-zA-Z0-9_.[\]-]+)"\r\n\r\n/.exec(part)?.[1];
    if (!name || !part.endsWith('\r\n') || names.has(name)) return;
    names.add(name);
  }
  return parts;
}

export function writeFingerprint(request: Request, primary: boolean) {
  const url = new URL(request.url());
  const hash = createHash('sha256').update(JSON.stringify([
    request.method(),
    url.pathname,
    url.search,
    request.resourceType(),
    request.headers()['content-type']?.split(';')[0],
  ]));
  if (!primary) {
    if (request.headers()['content-type']?.toLowerCase().startsWith('multipart/')) {
      const fields = multipartFields(request);
      if (!fields) return '';
      hash.update(JSON.stringify(fields));
    } else hash.update(request.postDataBuffer() ?? '');
  }
  return hash.digest('hex');
}

export function validBatch({ primary, steps, multipart }: WriteBatch) {
  return (multipart === undefined || (typeof multipart === 'string' && /^[a-f0-9]{64}$/.test(multipart))) &&
    Array.isArray(steps) && steps.length >= 2 && steps.length <= 4 &&
    Number.isInteger(primary) && primary >= 0 && primary < steps.length &&
    Array.from(steps).every((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
}

async function confirmBatch(
  page: Page,
  requests: Request[],
  batch: WriteBatch,
  check: VerifyWrites,
  phase: 'capture' | 'replay',
) {
  if (!validBatch(batch) || requests.length !== batch.steps.length) return false;
  const responses: Response[] = [];
  const receipts: [number, number, string?][] = [];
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
    const multipart = index !== batch.primary && multipartFields(request);
    if (multipart && response.status() === 302) {
      const next = request.redirectedTo();
      if (!next || next.method() !== 'GET' || new URL(next.url()).origin !== new URL(request.url()).origin)
        return false;
      const final = await next.response();
      if (!final || final.status() !== 200 || final.fromServiceWorker() || next.failure() ||
          !/^text\/html(?:;|$)/i.test(final.headers()['content-type'] ?? '')) return false;
      receipts.push([index, 302, next.url()]);
    } else if (index !== batch.primary || !request.isNavigationRequest()) {
      if (multipart) receipts.push([index, response.status()]);
      if (!response.ok() || await response.finished()) return false;
    }
    responses.push(response);
  }
  const multipart = receipts.length
    ? createHash('sha256').update(JSON.stringify(receipts)).digest('hex')
    : undefined;
  if (phase === 'replay' && multipart !== batch.multipart) return false;
  if (await check(responses, batch.primary) !== true) return false;
  return multipart ? { ...batch, multipart } : batch;
}

export async function verifyBatch(
  page: Page,
  requests: Request[],
  batch: WriteBatch,
  check: VerifyWrites,
  phase: 'capture' | 'replay',
) {
  return withinLimit(confirmBatch(page, requests, batch, check, phase)).catch(() => false as const);
}
