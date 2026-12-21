import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, takeWarnings } from '../lib/validate.ts';
import { SpecError, CycleError } from '../lib/errors.ts';
import { assertNoStaticCycles, buildGraph } from '../lib/graph.ts';

const base = { version: '3', tasks: {} };

test('validate: string cmd → step shell normalizado', () => {
  const tf = validate({ ...base, tasks: { a: { cmds: ['echo hola'] } } });
  const step = tf.tasks.a!.cmds![0]!;
  assert.equal(step.driver, 'shell');
  assert.deepEqual(step.args, { cmd: 'echo hola' });
});

test('validate: task-ref y builtin como drivers separados', () => {
  const tf = validate({ ...base, tasks: { a: { cmds: [{ task: 'b' }, { builtin: 'write', args: { path: 'x' } }] }, b: {} } });
  assert.equal(tf.tasks.a!.cmds![0]!.driver, 'task-ref');
  assert.equal(tf.tasks.a!.cmds![1]!.driver, 'builtin');
});

test('validate: cmd+task juntos se RECHAZAN (filos de Task)', () => {
  assert.throws(() => validate({ ...base, tasks: { a: { cmds: [{ cmd: 'x', task: 'y' }] } } }), SpecError);
});

test('validate: claves desconocidas se rechazan (taskfile, task, cmd)', () => {
  assert.throws(() => validate({ ...base, target: 1 }), /clave desconocida "target"/);
  assert.throws(() => validate({ ...base, tasks: { a: { cmdss: [] } } }), /clave desconocida "cmdss"/);
  assert.throws(() => validate({ ...base, tasks: { a: { cmds: [{ cmd: 'x', typos: 1 }] } } }), /clave desconocida "typos"/);
});

test('validate: version obligatoria y mayor v3', () => {
  assert.throws(() => validate({ tasks: {} }), /version: obligatoria/);
  assert.throws(() => validate({ ...base, version: '2' }), /formato v3/);
});

test('validate: run inválido reviente; status: solo advierte (no portada, fase 2)', () => {
  assert.throws(() => validate({ ...base, tasks: { a: { run: 'mucho' } } }), /run: inválido/);
  const tf = validate({ ...base, tasks: { a: { status: ['test -f x'], cmds: ['echo vive'] } } });
  assert.ok(tf.tasks.a!.cmds?.length === 1, 'la task sigue siendo usable');
  assert.match(takeWarnings().join(' '), /status/);
});

test('graph: dep inexistente es SpecError; ciclo estático es CycleError con cadena', () => {
  const broken = validate({ ...base, tasks: { a: { deps: ['no-existe'] } } });
  assert.throws(() => buildGraph(broken), /dep inexistente "no-existe"/);
  const cyclic = validate({ ...base, tasks: { a: { deps: ['b'] }, b: { deps: ['a'] } } });
  assert.throws(() => assertNoStaticCycles(cyclic), CycleError);
});

test('template: dot-path, undefined→"" (compat) y strict→error (dialecto)', () => {
  const vars = { A: { B: 'ab' }, L: ['x', 'y'], N: 3 };
  assert.equal(render('{{.A.B}}-{{.N}}-{{.NOHAY}}', vars as never), 'ab-3-');
  assert.throws(() => render('{{.NOHAY}}', vars as never, { strict: true }), /var inexistente/);
});

import { render } from '../lib/template.ts';
