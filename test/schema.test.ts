import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, takeWarnings } from '../lib/validate.ts';
import { run } from '../lib/runner.ts';
import { makeSpawn, scriptBehavior, collectSink } from './harness.ts';

test('schema: official JSON-schema root keys (method/interval → warn, not error; output PORTED)', () => {
  const tf = validate({ version: '3', output: 'prefixed', interval: '5s', tasks: {} });
  assert.ok(tf);
  const w = takeWarnings().join(' ');
  assert.doesNotMatch(w, /output/);
  assert.equal(tf.output, 'prefixed', 'output: now reaches the Taskfile (engine writer stage)');
  assert.match(w, /interval/);
});

test('schema: a truly unknown key remains a hard error', () => {
  assert.throws(() => validate({ version: '3', taaks: {}, tasks: {} }), /unknown key "taaks"/);
});

test('schema: TASK-level ignore_error muzzles its cmds (but not engine)', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink, lines } = collectSink();
  const res = await run({
    taskfile: validate({ version: '3', tasks: {
      a: { ignore_error: true, cmds: ['exit 7', 'echo sigue'] },
      b: { ignore_error: true, cmds: [{ builtin: 'nope' }, 'echo no-llega'] },
    } }),
    tokens: ['a', 'b'], sink, spawn,
  });
  assert.ok(lines.some((l) => l.includes('sigue')), 'failed cmd ignored at task level');
  assert.equal(res.exitCode, 1, 'unknown builtin (engine error) is NOT muzzled');
});

test('schema: task-level watch/failfast/label known → warn; run: still validated', () => {
  const tf = validate({ version: '3', tasks: { a: { watch: 'x', failfast: true, label: 'l', cmds: ['echo ok'] } } });
  const w = takeWarnings().join(' ');
  assert.match(w, /watch/); assert.match(w, /label/);
  assert.ok(tf.tasks.a!.cmds);
});
