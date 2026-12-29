import type { BrowserContext } from 'playwright';
import type { Reporter } from 'playwright/types/testReporter';
import { capture, leftover, replay, WriteConflict } from 'stateprint/record';
import Summary = require('stateprint/summary');

declare const context: BrowserContext;
declare const recording: Awaited<ReturnType<typeof capture>>['recording'];

const summary: Reporter = new Summary();
const conflict: 409 | 412 = new WriteConflict(412, 'second-save').status;

replay(context, recording, 'stale:first', undefined, (request, url) => request.get(url));
leftover(context, recording, undefined, () => ({ name: 'Lee', city: 'York' }));
