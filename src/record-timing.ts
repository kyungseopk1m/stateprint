export const writeWindowMs = 350;

export function settleDelay(ms = writeWindowMs) {
  if (!Number.isSafeInteger(ms) || ms < writeWindowMs || ms > 10000)
    throw new RangeError('Use a settle time between 350 and 10000 ms.');
  return ms;
}

export async function withinLimit<T>(operation: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 8000);
    }),
  ]).finally(() => clearTimeout(timer));
}
