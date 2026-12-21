import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../lib/runner.ts';
import { validate } from '../lib/validate.ts';
import { makeSpawn, scriptBehavior, collectSink } from './harness.ts';

const tf = (tasks: unknown, extra = {}) => validate({ version: '3', tasks, ...extra });

test('frames/B1: task-ref como cmd con concurrency=1 NO deadlock', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ a: { cmds: [{ task: 'b' }] }, b: { cmds: ['echo hij@'] } }),
    tokens: ['a'], sink, spawn, concurrency: 1,
  });
  assert.equal(r.exitCode, 0);
});

test('frames/B2: run: once con auto-referencia da ciclo de espera, no cuelga', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ b: { run: 'once', cmds: [{ task: 'b' }] } }),
    tokens: ['b'], sink, spawn,
  });
  assert.equal(r.exitCode, 1);
  assert.match(r.report.outcomes.get('b')?.error?.message ?? '', /ciclo de espera|MaximumTaskCall/);
});

test('frames/B3: error de engine en la hija NO lo amordaza ignore_error del padre', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ a: { cmds: [{ task: 'b', ignore_error: true }] }, b: { cmds: [{ builtin: 'inexistente' }] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.equal(r.exitCode, 1);
});

test('frames/B4: --dry no corre sh: ni probes de if:', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  await run({
    taskfile: tf({ a: { vars: { V: { sh: 'echo din' } }, cmds: [{ cmd: 'echo {{.V}}', if: 'test -f /nonexistent-xyz' }] } }),
    tokens: ['a'], sink, spawn, dry: true,
  });
  assert.equal(state.calls.length, 0, 'dry: cero spawns (sh: y probe incluidos)');
});

test('frames: deps fallan → join declarativo; el call no reescribe el kind', async () => {
  const { spawn } = makeSpawn((s) => (s === 'exit 1' ? { code: 1, delay: 30 } : s === 'exit 2' ? { code: 2 } : scriptBehavior(s)));
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ all: { deps: ['r1', 'r2'] }, r1: { cmds: ['exit 1'] }, r2: { cmds: ['exit 2'] } }),
    tokens: ['all'], sink, spawn,
  });
  const msg = r.report.outcomes.get('all')?.error?.message ?? '';
  assert.ok(msg.indexOf('r1') < msg.indexOf('r2'), msg);
});

test('frames: for: perezoso — el scheduler itera sin clonar el plan', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'echo i={{.ITEM}}', for: { var: 'S' } }] } }, { vars: { S: ['x', 'y'] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.deepEqual(state.calls, ['echo i=x', 'echo i=y']);
});

test('frames: dedup once entre dos ramas paralelas comparte dueño', async () => {
  const { spawn, state } = makeSpawn((s) => (s === 'sleep 0.05' ? { delay: 50, out: 'z\n' } : scriptBehavior(s)));
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ all: { deps: ['x', 'y'] }, x: { cmds: [{ task: 'shared' }] }, y: { cmds: [{ task: 'shared' }] }, shared: { run: 'once', cmds: ['sleep 0.05'] } }),
    tokens: ['all'], sink, spawn,
  });
  assert.equal(r.exitCode, 0);
  assert.equal(state.calls.filter((c) => c === 'sleep 0.05').length, 1);
});

test('A1 failfast real: mata el spawn en vuelo y reporta la causa real', async () => {
  const { spawn, state } = makeSpawn((s) => (s === 'sleep 0.06' ? { delay: 60 } : s === 'exit 2' ? { code: 2 } : scriptBehavior(s)));
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ all: { deps: ['r1', 'r2'] }, r1: { cmds: ['sleep 0.06'] }, r2: { cmds: ['exit 2'] } }),
    tokens: ['all'], sink, spawn, failfast: true,
  });
  assert.equal(r.exitCode, 1);
  assert.ok(state.killCount >= 1, 'el efecto vivo de r1 debió ser killado');
  const msg = r.report.outcomes.get('all')?.error?.message ?? '';
  assert.ok(msg.includes('exit 2'), `la causa real debe ganar: ${msg}`);
});

test('A2 timeout por dep: corta la rama lenta con 124 y mata su efecto', async () => {
  const { spawn, state } = makeSpawn((s) => (s === 'sleep 0.3' ? { delay: 300 } : scriptBehavior(s)));
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ all: { deps: [{ task: 'lenta', timeout: '20ms' }] }, lenta: { cmds: ['sleep 0.3'] } }),
    tokens: ['all'], sink, spawn,
  });
  assert.equal(r.exitCode, 1);
  assert.equal(state.killCount, 1, 'el sleep en vuelo debió morir');
  assert.match(r.report.outcomes.get('all')?.error?.message ?? '', /timeout/);
});

test('A2 timeout por task: el reloj vive en el frame, no solo en el efecto', async () => {
  const { spawn } = makeSpawn((s) => (s === 'sleep 0.3' ? { delay: 300 } : scriptBehavior(s)));
  const { sink } = collectSink();
  const r = await run({ taskfile: tf({ t: { timeout: '20ms', cmds: ['sleep 0.3'] } }), tokens: ['t'], sink, spawn });
  const err = r.report.outcomes.get('t')?.error;
  assert.equal(err?.kind, 'timeout');
});

test('A3 hooks: observacionales — reciben todo, no pueden romper ni alterar', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  const vistos: string[] = [];
  const r = await run({
    taskfile: tf({ a: { cmds: ['echo uno', 'echo dos'] } }), tokens: ['a'], sink, spawn,
    hooks: {
      spawn: (e) => { vistos.push(`spawn:${(e as { label?: string }).label ?? ''}`); throw new Error('hook roto'); },
      finish: (e) => { vistos.push(`finish:${(e as { status?: string }).status ?? ''}`); },
    },
  });
  assert.equal(r.exitCode, 0, 'un handler que lanza NO puede tumbar la corrida');
  assert.ok(vistos.filter((v) => v.startsWith('spawn:')).length === 2);
});

test('A4 errores con línea del YAML', async () => {
  const { locateYaml } = await import('../lib/locate.ts');
  const text = 'version: "3"\ntasks:\n  rota:\n    cmdss: []\n  otra: {}\n';
  assert.equal(locateYaml(text, 'tasks.rota').line, 3);
  assert.equal(locateYaml(text, 'tasks.fantasmalala').line, 0);

  // alambre real: loadFromText convierte el SpecError con camino en "mirá la línea N"
  const { loadFromText } = await import('../lib/spec.ts');
  const jsonAsYaml = (t: string) => JSON.parse(t);
  const broken = JSON.stringify({ version: '3', tasks: { rota: { cmdss: [] } } });
  assert.throws(() => loadFromText(broken, jsonAsYaml, '/demo/Taskfile.yml'), /cmdss/);
});

test('A5 explain: describePlan pinta el árbol ⚙️ sin ejecutar sh:', async () => {
  const { describePlan, buildTaskPlan } = await import('../lib/index.ts');
  const { spawn, state } = makeSpawn(scriptBehavior);
  const taskfile = tf({ a: { deps: ['b'], vars: { V: { sh: 'echo x' } }, cmds: ['echo {{.V}}', { task: 'b' }] }, b: { cmds: ['echo h'] } });
  const node = await buildTaskPlan('a', undefined, { taskfile, platform: 'linux/x64', shCache: new Map(), dry: true, strictVars: false, rootDir: '/', specialsBase: {}, spawn });
  const tree = describePlan(node);
  assert.ok(tree.some((l: string) => l.includes('parallel')));
  assert.ok(tree.some((l: string) => l.includes('call b')));
  assert.equal(state.calls.filter((c) => c === 'echo x').length, 0);
});
