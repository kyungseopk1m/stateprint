import type { Locator, Page, Request } from 'playwright';

const sensitive =
  /password|secret|token|passcode|credential|api[ _-]?key|authorization|cookie|\b(pin|pwd|otp)\b/i;

// Inspect only explicitly selected controls and requests initiated during
// the existing submit action. Nothing from the payload goes into the report.
export function observeForm(page: Page) {
  const fields: { locator: Locator; before: string; value: string }[] = [];
  let blocked = false;
  async function fill(
    locator: Locator,
    value: string,
    apply: (input: Locator, text: string) => Promise<unknown> = (input, text) => input.fill(text),
  ) {
    const allowed =
      locator.page() === page &&
      !sensitive.test(locator.toString()) &&
      (await locator.evaluate((el) => {
        if (
          !(
            el instanceof HTMLTextAreaElement ||
            (el instanceof HTMLInputElement &&
              ['text', 'number', 'email', 'url', 'tel'].includes(el.type))
          )
        )
          return false;
        return !/password|secret|token|passcode|credential|api[ _-]?key|authorization|cookie|\b(pin|pwd|otp)\b|one-time-code|cc-number|cc-csc/i.test(
          [
            el.id,
            el.name,
            el.autocomplete,
            el.getAttribute('aria-label'),
            el.placeholder,
            ...Array.from(el.labels ?? [], (l) => l.textContent),
          ].join(' '),
        );
      }));
    if (!allowed) {
      blocked = true;
      await apply(locator, value);
      return;
    }
    const before = await locator.inputValue();
    await apply(locator, value);
    fields.push({ locator, before, value: await locator.inputValue() });
  }
  async function save(submit: () => Promise<unknown>) {
    const [a, b] = fields;
    if (
      blocked ||
      fields.length !== 2 ||
      !a ||
      !b ||
      a.value === b.value ||
      fields.some((f) => !f.value || f.before === f.value) ||
      !(
        await Promise.all(fields.map(async (f) => (await f.locator.inputValue()) === f.value))
      ).every(Boolean)
    ) {
      await submit();
      return 'unverified';
    }
    const origin = new URL(page.url()).origin;
    const matches: Request[] = [];
    function observe(r: Request) {
      try {
        if (
          !['POST', 'PATCH', 'PUT'].includes(r.method()) ||
          new URL(r.url()).origin !== origin ||
          r.frame() !== page.mainFrame() ||
          r.redirectedFrom()
        )
          return;
        const mime = r.headers()['content-type']?.split(';')[0]?.trim();
        if (mime !== 'application/json' && mime !== 'application/x-www-form-urlencoded') return;
        const data = r.postData();
        if (!data || data.length > 262144) return;
        const values: string[] = [];
        if (mime === 'application/json') {
          const obj: unknown = JSON.parse(data);
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
          for (const [key, value] of Object.entries(obj))
            if (!sensitive.test(key) && typeof value === 'string') values.push(value);
        } else {
          const keys = new Set<string>();
          for (const [key, value] of new URLSearchParams(data)) {
            if (keys.has(key)) return;
            keys.add(key);
            if (!sensitive.test(key)) values.push(value);
          }
        }
        if (fields.every((f) => values.filter((v) => v === f.value).length === 1)) matches.push(r);
      } catch {
        /* A detached frame or malformed payload cannot be evidence. */
      }
    }
    page.on('request', observe);
    try {
      await submit();
      // Let deferred form validation start its request. Keep the window
      // bounded and count duplicates even when the first request was immediate.
      await new Promise((resolve) => setTimeout(resolve, 250));
    } finally {
      page.off('request', observe);
    }
    if (matches.length !== 1) return 'unverified';
    const response = await matches[0]!.response();
    return response?.ok() && !response.fromServiceWorker() ? matches[0]!.method() : 'unverified';
  }
  return { fill, save };
}
