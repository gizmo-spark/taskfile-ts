/**
 * Fingerprinters (ADR-023 manifest spirit): the .task/ checksum engine behind
 * status:/sources:/generates: — the terraformer/idempotence capability.
 *
 * 3.54 oracle probes (2026-12-21): the observable contract is
 *   same-content ⇒ `Task "X" is up to date`, exit 0, no cmds run;
 *   content changed (NOT mtime — proven by touch) ⇒ run + store.
 * go-task's exact hash bytes are internal (unbreakable by probes in reasonable space);
 * we store OUR md5 at the SAME path (.task/checksum/<task>) — the caches are not
 * interchangeable with go-task's, which SUPPORT.md documents.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** the registrable surface (extensions.ts): the task strategy only SEES this API, never fs */
export type FingerprintApi = {
  isStale(spec: ChecksumSpec): boolean;
  pending(spec: ChecksumSpec): string | undefined;
  persist(spec: ChecksumSpec, value: string): void;
};

export type ChecksumSpec = { sources: string[]; baseDir: string; task: string };

const md5 = (buf: Buffer | string): string => createHash('md5').update(buf).digest('hex');

/** content-only hash of the source set: sorted "rel:md5(content)" joined; missing file ⇒ undefined (stale) */
export function contentFingerprint(spec: ChecksumSpec): string | undefined {
  const parts: string[] = [];
  for (const glob of spec.sources) {
    if (hasMagic(glob)) return undefined;          // globs (bmatzku/gobwas syntax) = phase 2: always stale
    const full = path.resolve(spec.baseDir, glob);
    let data: Buffer;
    try { data = fs.readFileSync(full); } catch { return undefined; }
    parts.push(`${glob}:${md5(data)}`);
  }
  if (!parts.length) return undefined;
  return md5(parts.sort().join('\n'));
}

function hasMagic(g: string): boolean { return /[*?[\]]/.test(g); }

const storePath = (spec: ChecksumSpec): string => path.join(spec.baseDir, '.task', 'checksum', spec.task);

/** stored fingerprint of a task, or undefined when it never ran */
export function readStoredChecksum(spec: ChecksumSpec): string | undefined {
  try { return fs.readFileSync(storePath(spec), 'utf8').trim() || undefined; } catch { return undefined; }
}

/** persist fingerprint under .task/checksum/ (go-task path, our algorithm) */
export function writeStoredChecksum(spec: ChecksumSpec, value: string): void {
  const p = storePath(spec);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, value);
}

/** true when the task must RUN (no fingerprint, sources missing, or changed vs stored) */
export function isStale(spec: ChecksumSpec): boolean {
  const current = contentFingerprint(spec);
  if (current === undefined) return true;
  return readStoredChecksum(spec) !== current;
}

/** current fingerprint for storing after a successful run (undefined when unstorable) */
export function pendingChecksum(spec: ChecksumSpec): string | undefined {
  return contentFingerprint(spec);
}

