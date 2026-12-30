import { lstatSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { capture } from './record.js';
import { settleDelay } from './record-timing.js';

type Snapshot = {
  recording: Awaited<ReturnType<typeof capture>>['recording'];
  options: { open: boolean; blockWorkers: boolean; ignoreHTTPSErrors: boolean };
  review?: string;
};

const limit = 1024 * 1024;

function checksum(snapshot: Snapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

export function encodeRecording(snapshot: Snapshot) {
  const data = JSON.stringify({ version: 1, snapshot, checksum: checksum(snapshot) }) + '\n';
  if (Buffer.byteLength(data) > limit) throw new Error('Recording exceeds the size limit.');
  return data;
}

export function loadRecording(file: string, url: string, options: Snapshot['options'], delay?: number) {
  let saved: Snapshot;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > limit) throw new Error();
    const data = JSON.parse(readFileSync(file, 'utf8'));
    saved = data.snapshot;
    if (data.version !== 1 || data.checksum !== checksum(saved) ||
        saved.recording.requiresReader !== true || !saved.options ||
        !!saved.recording.batch !== !!saved.review)
      throw new Error();
  } catch {
    throw new Error('Cannot read this recording. Use an unmodified local recording.');
  }
  const { recording, options: original } = saved;
  if (recording.url !== url || original.open !== options.open ||
      original.blockWorkers !== options.blockWorkers ||
      original.ignoreHTTPSErrors !== options.ignoreHTTPSErrors ||
      (delay !== undefined && delay !== settleDelay(recording.settleMs)))
    throw new Error('Resume with the same editor URL, open helper, settle delay and browser options.');
  return saved;
}
