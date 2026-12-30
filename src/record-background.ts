import { createHash } from 'node:crypto';
import type { Page, Request } from 'playwright';

export type BackgroundForm = {
  path: string;
  fields: Record<string, string | RegExp> & { action: string };
};

export function backgroundRule(form: BackgroundForm | undefined, origin: string) {
  if (form === undefined) return;
  if (!form || typeof form.path !== 'string' || !/^\/(?!\/)[^?#]+$/.test(form.path) ||
      new URL(form.path, origin).href !== origin + form.path ||
      typeof form.fields?.action !== 'string' || !form.fields.action.trim())
    throw new Error('A background form needs an exact local path and action.');
  const entries = Object.entries(form.fields).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (!Object.hasOwn(form.fields, 'action') || entries.length < 2)
    throw new Error('Specify the background action and every form field.');
  const fields = entries.map(([key, value]) => {
    if (typeof value === 'string') return [key, value] as const;
    if (!(value instanceof RegExp) || value.global || value.sticky)
      throw new Error('Use a string or a non-stateful regular expression for each background field.');
    return [key, new RegExp(value.source, value.flags)] as const;
  });
  const path = form.path;
  const digest = createHash('sha256').update(JSON.stringify([path, fields.map(([key, value]) =>
    [key, typeof value === 'string' ? value : [value.source, value.flags]])])).digest('hex');
  function matches(request: Request, page: Page) {
    if (request.method() !== 'POST' || request.url() !== origin + path || request.redirectedFrom() ||
        !['xhr', 'fetch'].includes(request.resourceType()) || request.frame() !== page.mainFrame() ||
        !/^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers()['content-type'] ?? '')) return false;
    const data = request.postData();
    if (!data || data.length > 16384) return false;
    const params = new URLSearchParams(data);
    return params.size === fields.length && fields.every(([key, expected]) => {
      const values = params.getAll(key);
      const value = values[0];
      if (values.length !== 1 || value === undefined) return false;
      if (typeof expected === 'string') return value === expected;
      return expected.exec(value)?.[0] === value;
    });
  }
  return { digest, path, matches };
}
