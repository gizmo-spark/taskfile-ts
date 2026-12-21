/** fingerprint engine (status:/sources:) — pure fs-level unit tests vs the ported contract. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isStale, writeStoredChecksum, contentFingerprint } from '../lib/fingerprint.ts';

function tmpdir(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'tr-fp-')); }

test('fingerprint: stable for same content, changes with content, ignores mtime (3.54 oracle)', () => {
  const d = tmpdir();
  fs.writeFileSync(path.join(d, 'a.txt'), 'uno\n');
  const spec = { sources: ['a.txt'], baseDir: d, task: 'build' };
  const h1 = contentFingerprint(spec);
  const t = new Date(Date.now() - 86_400_000);
  fs.utimesSync(path.join(d, 'a.txt'), t, t);                    // touch: old mtime
  assert.equal(contentFingerprint(spec), h1, 'mtime must NOT change the hash');
  fs.writeFileSync(path.join(d, 'a.txt'), 'dos\n');              // content change
  assert.notEqual(contentFingerprint(spec), h1);
});

test('fingerprint: store roundtrip drives stale→fresh→stale (the up-to-date contract)', () => {
  const d = tmpdir();
  fs.writeFileSync(path.join(d, 'src.txt'), 'v1\n');
  const spec = { sources: ['src.txt'], baseDir: d, task: 'gen' };
  assert.equal(isStale(spec), true, 'no stored checksum ⇒ stale');
  writeStoredChecksum(spec, contentFingerprint(spec)!);
  assert.equal(isStale(spec), false, 'stored match ⇒ fresh');
  fs.appendFileSync(path.join(d, 'src.txt'), 'v2\n');
  assert.equal(isStale(spec), true, 'changed content ⇒ stale again');
  assert.ok(fs.existsSync(path.join(d, '.task', 'checksum', 'gen')), 'same .task/checksum path as go-task');
});

test('fingerprint: missing source or glob ⇒ stale (safe direction: re-run)', () => {
  const d = tmpdir();
  assert.equal(isStale({ sources: ['nope.txt'], baseDir: d, task: 'x' }), true);
  fs.writeFileSync(path.join(d, 'f.txt'), 'x');
  writeStoredChecksum({ sources: ['f.txt'], baseDir: d, task: 'x' }, contentFingerprint({ sources: ['f.txt'], baseDir: d, task: 'x' })!);
  assert.equal(isStale({ sources: ['*.txt'], baseDir: d, task: 'x' }), true, 'globs not ported yet ⇒ always stale');
});
