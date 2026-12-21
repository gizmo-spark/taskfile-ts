import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, takeWarnings } from '../lib/validate.ts';
import { run } from '../lib/runner.ts';
import { makeSpawn, scriptBehavior, collectSink } from './harness.ts';

test('schema: claves raíz del JSON-schema oficial (output/method/interval → warn, no error)', () => {
  const tf = validate({ version: '3', output: 'interleaved', interval: '5s', tasks: {} });
  assert.ok(tf);
  const w = takeWarnings().join(' ');
  assert.match(w, /output/);
  assert.match(w, /interval/);
});

test('schema: clave realmente desconocida sigue siendo error duro', () => {
  assert.throws(() => validate({ version: '3', taaks: {}, tasks: {} }), /clave desconocida "taaks"/);
});

test('schema: ignore_error a nivel TASK amordaza sus cmds (pero no engine)', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink, lines } = collectSink();
  const res = await run({
    taskfile: validate({ version: '3', tasks: {
      a: { ignore_error: true, cmds: ['exit 7', 'echo sigue'] },
      b: { ignore_error: true, cmds: [{ builtin: 'nope' }, 'echo no-llega'] },
    } }),
    tokens: ['a', 'b'], sink, spawn,
  });
  assert.ok(lines.some((l) => l.includes('sigue')), 'cmd fallido ignorado a nivel task');
  assert.equal(res.exitCode, 1, 'builtin desconocido (error de motor) NO se amordaza');
});

test('schema: task-level watch/failfast/label conocidas → warn; run: sigue validado', () => {
  const tf = validate({ version: '3', tasks: { a: { watch: 'x', failfast: true, label: 'l', cmds: ['echo ok'] } } });
  const w = takeWarnings().join(' ');
  assert.match(w, /watch/); assert.match(w, /failfast/); assert.match(w, /label/);
  assert.ok(tf.tasks.a!.cmds);
});
