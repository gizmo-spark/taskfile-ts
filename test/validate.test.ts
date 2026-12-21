import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, takeWarnings } from '../lib/validate.ts';
import { SpecError, CycleError } from '../lib/errors.ts';
import { assertNoStaticCycles, buildGraph } from '../lib/graph.ts';

const base = { version: '3', tasks: {} };

test('validate: string cmd → normalized shell step', () => {
  const tf = validate({ ...base, tasks: { a: { cmds: ['echo hola'] } } });
  const step = tf.tasks.a!.cmds![0]!;
  assert.equal(step.driver, 'shell');
  assert.deepEqual(step.args, { cmd: 'echo hola' });
});

test('validate: task-ref and builtin as separate drivers', () => {
  const tf = validate({ ...base, tasks: { a: { cmds: [{ task: 'b' }, { builtin: 'write', args: { path: 'x' } }] }, b: {} } });
  assert.equal(tf.tasks.a!.cmds![0]!.driver, 'task-ref');
  assert.equal(tf.tasks.a!.cmds![1]!.driver, 'builtin');
});

test('validate: cmd+task together are REJECTED (Task edges)', () => {
  assert.throws(() => validate({ ...base, tasks: { a: { cmds: [{ cmd: 'x', task: 'y' }] } } }), SpecError);
});

test('validate: unknown keys are rejected (taskfile, task, cmd)', () => {
  assert.throws(() => validate({ ...base, target: 1 }), /unknown key "target"/);
  assert.throws(() => validate({ ...base, tasks: { a: { cmdss: [] } } }), /unknown key "cmdss"/);
  assert.throws(() => validate({ ...base, tasks: { a: { cmds: [{ cmd: 'x', typos: 1 }] } } }), /unknown key "typos"/);
});

test('validate: version required and major v3', () => {
  assert.throws(() => validate({ tasks: {} }), /version: required/);
  assert.throws(() => validate({ ...base, version: '2' }), /v3 format/);
});

test('validate: invalid run blows up; status:/sources: are ported keys (no warning, fields kept)', () => {
  assert.throws(() => validate({ ...base, tasks: { a: { run: 'mucho' } } }), /run: invalid/);
  const tf = validate({ ...base, tasks: { a: { status: ['test -f x'], sources: ['in.txt'], generates: ['out.txt'], cmds: ['echo vive'] } } });
  assert.ok(tf.tasks.a!.cmds?.length === 1, 'the task stays usable');
  assert.deepEqual(tf.tasks.a!.status, ['test -f x']);
  assert.deepEqual(tf.tasks.a!.sources, ['in.txt']);
  assert.deepEqual(takeWarnings().filter((w) => /status|sources|generates/.test(w)), []);
});

test('graph: dep not found is SpecError; static cycle is CycleError with chain', () => {
  const broken = validate({ ...base, tasks: { a: { deps: ['no-existe'] } } });
  assert.throws(() => buildGraph(broken), /dep not found "no-existe"/);
  const cyclic = validate({ ...base, tasks: { a: { deps: ['b'] }, b: { deps: ['a'] } } });
  assert.throws(() => assertNoStaticCycles(cyclic), CycleError);
});

test('template: dot-path, undefined→"" (compat) and strict→error (dialect)', () => {
  const vars = { A: { B: 'ab' }, L: ['x', 'y'], N: 3 };
  assert.equal(render('{{.A.B}}-{{.N}}-{{.NOHAY}}', vars as never), 'ab-3-');
  assert.throws(() => render('{{.NOHAY}}', vars as never, { strict: true }), /undefined var/);
});

import { render } from '../lib/template.ts';
