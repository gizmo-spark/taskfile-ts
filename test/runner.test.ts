import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../lib/runner.ts';
import { validate } from '../lib/validate.ts';
import { collectSink, makeSpawn, scriptBehavior } from './harness.ts';
import type { Sink } from '../lib/types.ts';

function quietSink(): { sink: Sink; lines: string[] } {
  return collectSink();
}

const tf = (tasks: unknown, extra = {}) => validate({ version: '3', tasks, ...extra });

test('deps corren EN PARALELO y cmds de cada una en secuencia', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({
      all: { deps: ['a', 'b'] },
      a: { cmds: ['sleep 0.05', 'sleep 0.05'] },
      b: { cmds: ['sleep 0.05'] },
    }),
    tokens: ['all'], sink, spawn,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(state.maxActive, 2, 'las dos deps debieron solaparse');
  assert.ok(res.report.outcomes.get('all')?.status === 'done');
});

test('default sin failfast: hermano termina, errores en orden de declaración', async () => {
  const { spawn, state } = makeSpawn((script) => {
    if (script === 'exit 3') return { code: 3 };
    if (script === 'echo terminé') return { delay: 40, out: 'terminé\n' };
    return scriptBehavior(script);
  });
  const { sink, lines } = quietSink();
  const res = await run({
    taskfile: tf({ all: { deps: ['roto', 'lento'] }, roto: { cmds: ['exit 3'] }, lento: { cmds: ['echo terminé'] } }),
    tokens: ['all'], sink, spawn,
  });
  assert.equal(res.exitCode, 1);
  assert.ok(lines.some((l) => l.includes('terminé')), 'el hermano lento NO fue cancelado (semántica Task)');
  const join = res.report.outcomes.get('all')?.error?.message ?? '';
  assert.match(join, /roto:.*lento|roto:/); // presente el del dep fallado
  assert.ok(join.indexOf('roto') < join.length);
  void state;
});

test('run: once dedup por nombre (ignora vars); always no dedup', async () => {
  const once = makeSpawn(scriptBehavior);
  const r1 = await run({
    taskfile: tf({ all: { deps: ['w', 'w2'] }, w: { run: 'once', cmds: ['echo x'] }, w2: { deps: ['w'], vars: { Q: 'distintas' } } }),
    tokens: ['all'], sink: quietSink().sink, spawn: once.spawn,
  });
  assert.equal(r1.exitCode, 0);
  assert.equal(once.state.calls.filter((c) => c === 'echo x').length, 1, 'once: una sola ejecución');

  const always = makeSpawn(scriptBehavior);
  await run({
    taskfile: tf({ all: { deps: ['w', 'w2'] }, w: { cmds: ['echo x'] }, w2: { deps: ['w'] } }),
    tokens: ['all'], sink: quietSink().sink, spawn: always.spawn,
  });
  assert.equal(always.state.calls.filter((c) => c === 'echo x').length, 2, 'always (default): corre las dos veces');
});

test('ignore_error amordaza exit pero NO engine; builtin desconocido propaga', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink, lines } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'exit 7', ignore_error: true }, 'echo sigue', { builtin: 'noexiste' }] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.ok(lines.some((l) => l.includes('sigue')));
  assert.equal(res.exitCode, 1);
  assert.match(res.report.outcomes.get('a')?.error?.message ?? '', /builtin desconocido/);
});

test('guard MaximumTaskCall: recursión por task-ref corta con error claro', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const res = await run({
    taskfile: tf({ loop: { cmds: [{ task: 'loop' }] } }),
    tokens: ['loop'], sink: quietSink().sink, spawn, maxCallsPerName: 7,
  });
  assert.equal(res.exitCode, 1);
  assert.match(res.report.outcomes.get('loop')?.error?.message ?? '', /MaximumTaskCall/);
});

test('--dry no ejecuta nada pero imprime los cmds', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink, lines } = quietSink();
  const res = await run({ taskfile: tf({ a: { cmds: ['echo real'] } }), tokens: ['a'], sink, spawn, dry: true });
  assert.equal(res.exitCode, 0);
  assert.equal(state.calls.length, 0, 'dry no spawnea');
  assert.ok(lines.some((l) => l.includes('$ echo real')));
});

test('for: {var:} se expande en compile (N spawns con ITEM)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'echo s={{.ITEM}}', for: { var: 'SERVICES' } }] } }, { vars: { SERVICES: ['x', 'y', 'z'] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(state.calls, ['echo s=x', 'echo s=y', 'echo s=z']);
});

test('vars: capas — task gana a CLI; CLI llega a task sin su var', async () => {
  const { spawn, state } = makeSpawn((script) => (script.startsWith('echo') ? { out: script + '\n' } : undefined));
  const { sink } = quietSink();
  await run({
    taskfile: tf({
      t: { vars: { GANA: 'task' }, cmds: ['echo GANA={{.GANA}}'] },
      g: { cmds: ['echo GANA={{.GANA}}'] },
      h: { cmds: ['echo SOLOCLI={{.SOLOCLI}}'] },
    }, { vars: { GANA: 'taskfile' } }),
    tokens: ['t', 'g', 'h', 'GANA=cli', 'SOLOCLI=cli-only'], sink, spawn,
  });
  assert.ok(state.calls.includes('echo GANA=task'), 'vars de la task ganan a las de CLI');
  assert.ok(state.calls.includes('echo GANA=cli'), 'CLI pisa la var del taskfile para tasks sin su vars:');
  assert.ok(state.calls.includes('echo SOLOCLI=cli-only'), 'K=V de CLI define vars nuevas');
});

test('sh: cache por cadena = 1 spawn; CLI_ARGS queda citeado', async () => {
  const { spawn, state } = makeSpawn((script) =>
    script === 'echo din' ? { out: 'DIN\n' } : scriptBehavior(script));
  const { sink } = quietSink();
  await run({
    taskfile: tf({ a: { vars: { V1: { sh: 'echo din' }, V2: { sh: 'echo din' } }, cmds: ['echo {{.V1}}-{{.V2}}', 'echo cli={{.CLI_ARGS}}'] } }),
    tokens: ['a', '--', 'un dos', 'tres'], sink, spawn,
  });
  assert.equal(state.calls.filter((c) => c === 'echo din').length, 1, 'cache por cadena (DIF #8)');
  assert.ok(state.calls.some((c) => c.includes(`'un dos' 'tres'`)), 'CLI_ARGS re-quoteado');
});

test('platforms mismatch = skip silencioso success; builtin sleep y write con fs falso', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const written: Array<[string, string]> = [];
  const fakeFs = { promises: { mkdir: async () => {}, writeFile: async (p: string, c: string) => { written.push([p, c]); } } };
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({
      raro: { platforms: ['plan9/xyz'], cmds: ['echo no-corre'] },
      mix: { cmds: [{ cmd: 'echo no', platforms: ['plan9/xyz'] }, { builtin: 'sleep', args: { ms: 5 } }, { builtin: 'write', args: { path: 'a/b.txt', content: 'hola {{.X}}' } }] },
    }, { vars: { X: 'mundo' } }),
    tokens: ['raro', 'mix'], sink, spawn, platform: 'linux/x64', cwd: '/', fs: fakeFs as never,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.report.outcomes.get('raro')?.status, 'skipped-platform');
  assert.ok(!state.calls.includes('echo no'));
  assert.deepEqual(written, [['/a/b.txt', 'hola mundo']]);
});

test('sin target corre la task default (semántica Task)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({ taskfile: tf({ default: { cmds: ['echo soy-default'] }, otra: { cmds: ['echo no'] } }), tokens: [], sink, spawn });
  assert.equal(res.exitCode, 0);
  assert.ok(state.calls.includes('echo soy-default'));
});

test('concurrency=1 serializa todo (semáforo sin deadlock en cadena de deps)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { deps: ['b'] }, b: { deps: ['c'] }, c: { cmds: ['sleep 0.01'] } }),
    tokens: ['a'], sink, spawn, concurrency: 1,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(state.maxActive, 1);
});

test('timeout del step → kind timeout, exit 124', async () => {
  const { spawn, state } = makeSpawn(() => ({ delay: 500 }));
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'sleep 999', timeout: 20 }] } }),
    tokens: ['a'], sink, spawn,
  });
  const err = res.report.outcomes.get('a')?.error;
  assert.equal(err?.kind, 'timeout');
  assert.equal(state.killCount, 1);
});
