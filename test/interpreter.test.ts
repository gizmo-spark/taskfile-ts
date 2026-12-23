import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../lib/runner.ts';
import { validate } from '../lib/validate.ts';
import { makeSpawn, scriptBehavior, collectSink } from './harness.ts';

const tf = (tasks: unknown, extra = {}) => validate({ version: '3', tasks, ...extra });

test('frames/B1: task-ref as cmd with concurrency=1 does NOT deadlock', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ a: { cmds: [{ task: 'b' }] }, b: { cmds: ['echo kid@'] } }),
    tokens: ['a'], sink, spawn, concurrency: 1,
  });
  assert.equal(r.exitCode, 0);
});

test('frames/B2: run: once with self-reference gives a wait cycle, does not hang', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ b: { run: 'once', cmds: [{ task: 'b' }] } }),
    tokens: ['b'], sink, spawn,
  });
  assert.equal(r.exitCode, 1);
  assert.match(r.report.outcomes.get('b')?.error?.message ?? '', /wait cycle|MaximumTaskCall/);
});

test("frames/B3: an engine error in the child is NOT muzzled by the parent's ignore_error", async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ a: { cmds: [{ task: 'b', ignore_error: true }] }, b: { cmds: [{ builtin: 'nonexistent' }] } }),
    tokens: ['a'], sink: collectSink().sink, spawn,
  });
  assert.equal(r.exitCode, 1);
});

test('frames/B4: --dry runs no sh: nor if: probes', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  await run({
    taskfile: tf({ a: { vars: { V: { sh: 'echo dyn' } }, cmds: [{ cmd: 'echo {{.V}}', if: 'test -f /nonexistent-xyz' }] } }),
    tokens: ['a'], sink, spawn, dry: true,
  });
  assert.equal(state.calls.length, 0, 'dry: zero spawns (sh: and probe included)');
});

test('frames: deps fail → declarative join; the call does not rewrite the kind', async () => {
  const { spawn } = makeSpawn((s) => (s === 'exit 1' ? { code: 1, delay: 30 } : s === 'exit 2' ? { code: 2 } : scriptBehavior(s)));
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ all: { deps: ['r1', 'r2'] }, r1: { cmds: ['exit 1'] }, r2: { cmds: ['exit 2'] } }),
    tokens: ['all'], sink, spawn,
  });
  const msg = r.report.outcomes.get('all')?.error?.message ?? '';
  assert.ok(msg.indexOf('r1') < msg.indexOf('r2'), msg);
});

test('frames: lazy for: — the scheduler iterates without cloning the plan', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'echo i={{.ITEM}}', for: { var: 'S' } }] } }, { vars: { S: ['x', 'y'] } }),
    tokens: ['a'], sink: collectSink().sink, spawn,
  });
  assert.deepEqual(state.calls, ['echo i=x', 'echo i=y']);
});

test('frames: once dedup between two parallel branches shares the owner', async () => {
  const { spawn, state } = makeSpawn((s) => (s === 'sleep 0.05' ? { delay: 50, out: 'z\n' } : scriptBehavior(s)));
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ all: { deps: ['x', 'y'] }, x: { cmds: [{ task: 'shared' }] }, y: { cmds: [{ task: 'shared' }] }, shared: { run: 'once', cmds: ['sleep 0.05'] } }),
    tokens: ['all'], sink, spawn,
  });
  assert.equal(r.exitCode, 0);
  assert.equal(state.calls.filter((c) => c === 'sleep 0.05').length, 1);
});

test('A1 real failfast: kills the in-flight spawn and reports the real cause', async () => {
  const { spawn, state } = makeSpawn((s) => (s === 'sleep 0.06' ? { delay: 60 } : s === 'exit 2' ? { code: 2 } : scriptBehavior(s)));
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ all: { deps: ['r1', 'r2'] }, r1: { cmds: ['sleep 0.06'] }, r2: { cmds: ['exit 2'] } }),
    tokens: ['all'], sink, spawn, failfast: true,
  });
  assert.equal(r.exitCode, 1);
  assert.ok(state.killCount >= 1, 'the live effect of r1 should have been killed');
  const msg = r.report.outcomes.get('all')?.error?.message ?? '';
  assert.ok(msg.includes('exit 2'), `the real cause must win: ${msg}`);
});

test('A2 timeout per dep: cuts the slow branch with 124 and kills its effect', async () => {
  const { spawn, state } = makeSpawn((s) => (s === 'sleep 0.3' ? { delay: 300 } : scriptBehavior(s)));
  const { sink } = collectSink();
  const r = await run({
    taskfile: tf({ all: { deps: [{ task: 'slow', timeout: '20ms' }] }, slow: { cmds: ['sleep 0.3'] } }),
    tokens: ['all'], sink, spawn,
  });
  assert.equal(r.exitCode, 1);
  assert.equal(state.killCount, 1, 'the in-flight sleep should have died');
  assert.match(r.report.outcomes.get('all')?.error?.message ?? '', /timeout/);
});

test('A2 timeout per task: the clock lives in the frame, not only in the effect', async () => {
  const { spawn } = makeSpawn((s) => (s === 'sleep 0.3' ? { delay: 300 } : scriptBehavior(s)));
  const { sink } = collectSink();
  const r = await run({ taskfile: tf({ t: { timeout: '20ms', cmds: ['sleep 0.3'] } }), tokens: ['t'], sink, spawn });
  const err = r.report.outcomes.get('t')?.error;
  assert.equal(err?.kind, 'timeout');
});

test('A3 hooks: observational — they receive everything, cannot break nor alter', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink } = collectSink();
  const seen: string[] = [];
  const r = await run({
    taskfile: tf({ a: { cmds: ['echo one', 'echo two'] } }), tokens: ['a'], sink: collectSink().sink, spawn,
    hooks: {
      spawn: (e) => { seen.push(`spawn:${(e as { label?: string }).label ?? ''}`); throw new Error('broken hook'); },
      finish: (e) => { seen.push(`finish:${(e as { status?: string }).status ?? ''}`); },
    },
  });
  assert.equal(r.exitCode, 0, 'a throwing handler CANNOT topple the run');
  assert.ok(seen.filter((v) => v.startsWith('spawn:')).length === 2);
});

test('A4 errors with the YAML line', async () => {
  const { locateYaml } = await import('../lib/locate.ts');
  const text = 'version: "3"\ntasks:\n  rota:\n    cmdss: []\n  otra: {}\n';
  assert.equal(locateYaml(text, 'tasks.rota').line, 3);
  assert.equal(locateYaml(text, 'tasks.ghostly').line, 0);

  // real wiring: loadFromText turns the SpecError with a path into "see line N"
  const { loadFromText } = await import('../lib/spec.ts');
  const jsonAsYaml = (t: string) => JSON.parse(t);
  const broken = JSON.stringify({ version: '3', tasks: { rota: { cmdss: [] } } });
  assert.throws(() => loadFromText(broken, jsonAsYaml, '/demo/Taskfile.yml'), /cmdss/);
});

test('A5 explain: describePlan paints the ⚙️ tree without running sh:', async () => {
  const { describePlan, buildTaskPlan } = await import('../lib/index.ts');
  const { spawn, state } = makeSpawn(scriptBehavior);
  const taskfile = tf({ a: { deps: ['b'], vars: { V: { sh: 'echo x' } }, cmds: ['echo {{.V}}', { task: 'b' }] }, b: { cmds: ['echo h'] } });
  const node = await buildTaskPlan('a', undefined, { taskfile, platform: 'linux/x64', shCache: new Map(), dry: true, strictVars: false, rootDir: '/', specialsBase: {}, spawn });
  const tree = describePlan(node);
  assert.ok(tree.some((l: string) => l.includes('parallel')));
  assert.ok(tree.some((l: string) => l.includes('call b')));
  assert.equal(state.calls.filter((c) => c === 'echo x').length, 0);
});

test('ADR-022 tssh: shell: tssh runs pipelines in-process (no bash spawn)', async () => {
  const { spawn, state } = makeSpawn(() => { throw new Error('shell driver no debe spawnear nada'); });
  const { sink, lines } = collectSink();
  const r = await run({
    taskfile: validate({ version: '3', shell: 'tssh', tasks: { p: { cmds: ['echo alpha | grep alph'] } } }),
    tokens: ['p'], sink, spawn,
  });
  void state;
  assert.equal(r.exitCode, 0, JSON.stringify([...r.report.outcomes.values()]));
  assert.ok(lines.some((l) => l.includes('alpha')), lines.join('\n'));
});

test('ADR-023 IoC: new var form registered via RunOptions.extensions without core edits', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const r = await run({
    taskfile: tf({ a: { vars: { UP: { upper: 'hola' } }, cmds: ['echo {{.UP}}'] } }),
    tokens: ['a'], sink: collectSink().sink, spawn,
    extensions: {
      varResolvers: () => [{
        id: 'upper',
        when: (r2: unknown) => !!r2 && typeof r2 === 'object' && 'upper' in (r2 as object),
        handle: async (r2: unknown) => String((r2 as { upper: string }).upper).toUpperCase(),
      }],
    },
  });
  void state;
  assert.equal(r.exitCode, 0);
});
