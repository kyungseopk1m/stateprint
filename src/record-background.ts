import { createHash } from 'node:crypto';
import type { Page, Request } from 'playwright';

export type BackgroundForm = {
  path: string;
  fields: Record<string, string | RegExp> & { action: string };
};

type Mismatch = 'method' | 'destination' | 'source' | 'body' | 'fields' | 'value' | 'unavailable';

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
  function mismatch(request: Request, page: Page): Mismatch | undefined {
    if (request.method() !== 'POST') return 'method';
    if (request.url() !== origin + path) return 'destination';
    if (request.redirectedFrom() || !['xhr', 'fetch'].includes(request.resourceType()) ||
        request.frame() !== page.mainFrame()) return 'source';
    if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers()['content-type'] ?? ''))
      return 'body';
    const data = request.postData();
    if (!data || data.length > 16384) return 'body';
    const params = new URLSearchParams(data);
    if (params.size !== fields.length) return 'fields';
    for (const [key, expected] of fields) {
      const values = params.getAll(key);
      const value = values[0];
      if (values.length !== 1 || value === undefined) return 'fields';
      if (typeof expected === 'string' ? value !== expected : expected.exec(value)?.[0] !== value)
        return 'value';
    }
  }
  return { digest, path, mismatch, matches: (request: Request, page: Page) => !mismatch(request, page) };
}

const postIdPattern = /^[1-9][0-9]{0,19}$/;

export function wordpressPostLock(postId: string): BackgroundForm {
  if (typeof postId !== 'string' || !postIdPattern.test(postId))
    throw new Error('Provide the WordPress post ID as a positive decimal string.');
  return {
    path: '/wp-admin/admin-ajax.php',
    fields: {
      action: 'heartbeat',
      screen_id: 'post',
      has_focus: /true|false/,
      interval: '10',
      'data[wp-refresh-post-lock][post_id]': postId,
      'data[wp-refresh-post-lock][lock]': /[0-9]{10}:[0-9]+/,
      _nonce: /[A-Za-z0-9]{10}/,
    },
  };
}

export async function observeBackground(page: Page, duration: number, supplied: ReturnType<typeof backgroundRule>) {
  const editor = new URL(page.url());
  const ids = editor.searchParams.getAll('post');
  const actions = editor.searchParams.getAll('action');
  const id = ids[0];
  const post = editor.pathname === '/wp-admin/post.php' && actions.length === 1 &&
    actions[0] === 'edit' && ids.length === 1 && id && postIdPattern.test(id);
  const rule = supplied ?? (post ? backgroundRule(wordpressPostLock(id), editor.origin) : undefined);
  let writes = 0;
  let matches = 0;
  const mismatches: Partial<Record<Mismatch, number>> = {};
  let navigated = false;
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame() && frame.url() !== editor.href) navigated = true;
  });
  const observe = (request: Request) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())) return;
    writes++;
    if (!rule) return;
    let reason: Mismatch | undefined;
    try {
      reason = rule.mismatch(request, page);
    } catch {
      reason = 'unavailable';
    }
    if (reason) mismatches[reason] = (mismatches[reason] ?? 0) + 1;
    else matches++;
  };
  const context = page.context();
  context.on('request', observe);
  try {
    const documentHandle = await page.evaluateHandle(() => document);
    await page.waitForTimeout(duration);
    if (navigated || page.url() !== editor.href ||
        !await page.evaluate(previous => previous === document, documentHandle).catch(() => false))
      return;
    return {
      writes,
      ...(supplied && { matched: matches, mismatches }),
      candidate: !supplied && writes > 0 && matches === writes ? 'wordpressPostLock' as const : null,
    };
  } finally {
    context.off('request', observe);
  }
}
