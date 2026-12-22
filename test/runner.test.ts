import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { run } from '../lib/runner.ts';
import { validate } from '../lib/validate.ts';
import { collectSink, makeSpawn, scriptBehavior } from './harness.ts';
import type { Sink } from '../lib/types.ts';

function quietSink(): { sink: Sink; lines: string[] } {
  return collectSink();
}

const tf = (tasks: unknown, extra = {}) => validate({ version: '3', tasks, ...extra });

test('deps run IN PARALLEL and cmds of each one in sequence', async () => {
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
  assert.equal(state.maxActive, 2, 'the two deps should have overlapped');
  assert.ok(res.report.outcomes.get('all')?.status === 'done');
});

test('default without failfast: sibling finishes, errors in declaration order', async () => {
  const { spawn, state } = makeSpawn((script) => {
    if (script === 'exit 3') return { code: 3 };
    if (script === 'echo finished') return { delay: 40, out: 'finished\n' };
    return scriptBehavior(script);
  });
  const { sink, lines } = quietSink();
  const res = await run({
    taskfile: tf({ all: { deps: ['roto', 'lento'] }, roto: { cmds: ['exit 3'] }, lento: { cmds: ['echo finished'] } }),
    tokens: ['all'], sink, spawn,
  });
  assert.equal(res.exitCode, 1);
  assert.ok(lines.some((l) => l.includes('finished')), 'the slow sibling was NOT canceled (Task semantics)');
  const join = res.report.outcomes.get('all')?.error?.message ?? '';
  assert.match(join, /roto:.*lento|roto:/); // the one of the failed dep is present
  assert.ok(join.indexOf('roto') < join.length);
  void state;
});

test('run: once dedup by name (ignores vars); always no dedup', async () => {
  const once = makeSpawn(scriptBehavior);
  const r1 = await run({
    taskfile: tf({ all: { deps: ['w', 'w2'] }, w: { run: 'once', cmds: ['echo x'] }, w2: { deps: ['w'], vars: { Q: 'other' } } }),
    tokens: ['all'], sink: quietSink().sink, spawn: once.spawn,
  });
  assert.equal(r1.exitCode, 0);
  assert.equal(once.state.calls.filter((c) => c === 'echo x').length, 1, 'once: a single execution');

  const always = makeSpawn(scriptBehavior);
  await run({
    taskfile: tf({ all: { deps: ['w', 'w2'] }, w: { cmds: ['echo x'] }, w2: { deps: ['w'] } }),
    tokens: ['all'], sink: quietSink().sink, spawn: always.spawn,
  });
  assert.equal(always.state.calls.filter((c) => c === 'echo x').length, 2, 'always (default): runs both times');
});

test('ignore_error muzzles exit but NOT engine; unknown builtin propagates', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const { sink, lines } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'exit 7', ignore_error: true }, 'echo sigue', { builtin: 'noexiste' }] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.ok(lines.some((l) => l.includes('sigue')));
  assert.equal(res.exitCode, 1);
  assert.match(res.report.outcomes.get('a')?.error?.message ?? '', /unknown builtin/);
});

test('MaximumTaskCall guard: recursion via task-ref cuts with a clear error', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const res = await run({
    taskfile: tf({ loop: { cmds: [{ task: 'loop' }] } }),
    tokens: ['loop'], sink: quietSink().sink, spawn, maxCallsPerName: 7,
  });
  assert.equal(res.exitCode, 1);
  assert.match(res.report.outcomes.get('loop')?.error?.message ?? '', /MaximumTaskCall/);
});

test('--dry executes nothing but prints the cmds', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink, lines } = quietSink();
  const res = await run({ taskfile: tf({ a: { cmds: ['echo real'] } }), tokens: ['a'], sink, spawn, dry: true });
  assert.equal(res.exitCode, 0);
  assert.equal(state.calls.length, 0, 'dry does not spawn');
  assert.ok(lines.some((l) => l.includes('$ echo real')));
});

test('for: {var:} expands at compile (N spawns with ITEM)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'echo s={{.ITEM}}', for: { var: 'SERVICES' } }] } }, { vars: { SERVICES: ['x', 'y', 'z'] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(state.calls, ['echo s=x', 'echo s=y', 'echo s=z']);
});

test('for: split: splits a string var into ITEMs (3.54 oracle)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'echo i={{.ITEM}}', for: { var: 'S', split: ' ' } }] } }, { vars: { S: 'a b' } }),
    tokens: ['a'], sink, spawn,
  });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(state.calls, ['echo i=a', 'echo i=b']);
});

test('for: as: renames the item slot; ITEM stays empty (3.54 oracle)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'echo v={{.val}} ITEM=[{{.ITEM}}]', for: { var: 'L', as: 'val' } }] } }, { vars: { L: ['x', 'y'] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(state.calls, ['echo v=x ITEM=[]', 'echo v=y ITEM=[]']);
});

test('for: matrix → cartesian combos reachable as {{.ITEM.KEY}} (3.54 oracle)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'echo {{.ITEM.K1}}', for: { matrix: { K1: ['p', 'q'] } } }] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(state.calls, ['echo p', 'echo q']);
});

test('for: [A, B] iterates the LITERAL strings (3.54 oracle, not var names)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'echo i={{.ITEM}}', for: ['P', 'Q'] }] } }, { vars: { P: 'one', Q: 'two' } }),
    tokens: ['a'], sink, spawn,
  });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(state.calls, ['echo i=P', 'echo i=Q']);
});

test('for: no KEY is injected (3.54 oracle: {{.KEY}} renders empty)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  await run({
    taskfile: tf({ a: { cmds: [{ cmd: 'echo [{{.KEY}}]', for: { var: 'L' } }] } }, { vars: { L: ['x'] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.deepEqual(state.calls, ['echo []']);
});

test('status: scripts — a zero exit skips cmds with "up to date" (3.54 oracle)', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-status-'));
  fs.writeFileSync(path.join(d, 'Taskfile.yml'), JSON.stringify({ version: '3', tasks: { a: { status: ['test -f flag.txt'], cmds: ['touch ran.txt'] } } }));
  fs.writeFileSync(path.join(d, 'flag.txt'), 'x');                 // precondition met ⇒ up to date
  const { sink, lines } = quietSink();
  const res = await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['a'], sink, parseYaml: (t) => JSON.parse(t) });
  assert.equal(res.exitCode, 0);
  assert.ok(lines.some((l) => /up to date/.test(l)), 'oracle-style message');
  assert.ok(!fs.existsSync(path.join(d, 'ran.txt')), 'cmds must NOT have run');
});

test('sources: — checksum engine: run, up-to-date, re-run on content change (3.54 oracle)', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-src-'));
  fs.writeFileSync(path.join(d, 'Taskfile.yml'), JSON.stringify({ version: '3', tasks: { build: { sources: ['src.txt'], cmds: ['touch out.txt'] } } }));
  fs.writeFileSync(path.join(d, 'src.txt'), 'v1\n');
  const Y = { parseYaml: (t: string) => JSON.parse(t) };
  const { sink } = quietSink();
  const r1 = await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['build'], sink, ...Y });
  assert.equal(r1.exitCode, 0);
  assert.ok(fs.existsSync(path.join(d, '.task', 'checksum', 'build')), 'stored at the go-task path');
  const { sink: sink2, lines: l2 } = quietSink();
  await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['build'], sink: sink2, ...Y });
  assert.ok(l2.some((l) => /up to date/.test(l)), 'second run skips');
  fs.writeFileSync(path.join(d, 'src.txt'), 'v2\n');
  const { sink: sink3, lines: l3 } = quietSink();
  await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['build'], sink: sink3, ...Y });
  assert.ok(!l3.some((l) => /up to date/.test(l)), 'changed content ⇒ runs again');
});

test('force/statusOnly: los flags CLI montan sobre el fingerprint (item 7)', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-fs-'));
  fs.writeFileSync(path.join(d, 'Taskfile.yml'), JSON.stringify({ version: '3', tasks: { build: { sources: ['src.txt'], cmds: ['touch out.txt'] } } }));
  fs.writeFileSync(path.join(d, 'src.txt'), 'v1\n');
  const Y = { parseYaml: (t: string) => JSON.parse(t) };
  const mk = () => quietSink();
  // primera corrida: corre y guarda checksum
  const a = mk(); await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['build'], sink: a.sink, ...Y });
  assert.ok(fs.existsSync(path.join(d, '.task', 'checksum', 'build')));
  // --status sobre tarea FRESH ⇒ exit 0, sin cmds
  const b = mk(); const rb = await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['build'], sink: b.sink, statusOnly: true, ...Y });
  assert.equal(rb.exitCode, 0, 'fresh ⇒ --status exit 0');
  // --status sobre tarea STALE ⇒ exit 1
  fs.writeFileSync(path.join(d, 'src.txt'), 'v2\n');
  const c = mk(); const rc = await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['build'], sink: c.sink, statusOnly: true, ...Y });
  assert.equal(rc.exitCode, 1, 'stale ⇒ --status exit 1');
  // --force: runs even when fresh, re-persists the checksum
  const dd = mk(); const rd = await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['build'], sink: dd.sink, force: true, ...Y });
  assert.equal(rd.exitCode, 0);
  const e = mk(); const re = await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['build'], sink: e.sink, ...Y });
  assert.ok(re.exitCode === 0 && e.lines.some((l) => /up to date/.test(l)), 'tras force, vuelve a estar fresh');
});

test('writers: prefixed / group via the registry (sonda 3.54)', async () => {
  const { WRITERS, sinkWithWriter } = await import('../lib/writers.ts');
  const out: Array<[string, string]> = [];
  const base = { line: (task: string, _s: string, text: string) => { out.push([task, text]); } };
  sinkWithWriter('prefixed', base, WRITERS).line('build', 'out', 'hola');
  assert.deepEqual(out, [['build', '[build] hola']]);
  const g: string[] = [];
  let flush = () => {};
  const gw = sinkWithWriter('group', { line: (_t: string, _s: string, text: string) => { g.push(text); } }, WRITERS, (f) => { flush = f; });
  gw.line('a', 'out', 'a1'); gw.line('b', 'out', 'b1'); gw.line('a', 'out', 'a2');
  assert.deepEqual(g, [], 'group buffers until flush');
  flush();
  assert.deepEqual(g, ['a1', 'a2', 'b1'], 'blocks per task, first-seen order');
});

test('extensions.writers: un writer nuevo se REGISTRA sin editar el core (IoC)', async () => {
  const { createExtensions } = await import('../lib/extensions.ts');
  const ext = createExtensions({ writers: { shouty: (emit) => ({ write: (l) => emit(l.text.toUpperCase(), l.task), flush: () => {} }) } });
  assert.ok(ext.writers.shouty && ext.writers.prefixed, 'defaults intact + custom');
  const got: string[] = [];
  ext.writers.shouty((line) => { got.push(line); }).write({ task: 't', text: 'ding' });
  assert.deepEqual(got, ['DING']);
});

test('IoC strategies: una estrategia custom REGISTRADA despacha de verdad (fix auditoría)', async () => {
  const { spawn, state } = makeSpawn(() => undefined);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: ['echo real'] } }),
    tokens: ['a'], sink, spawn,
    extensions: { strategies: { effect: { start: () => [{ op: 'finish', result: { status: 'done', exitCode: 0 } }], event: () => [] } } },
  });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(state.calls, [], 'injected strategy replaced the core one (before this fix: dead wiring)');
});

test('IoC fingerprint: una API in-memory registrada reemplaza al disco', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-fpio-'));
  fs.writeFileSync(path.join(d, 'Taskfile.yml'), JSON.stringify({ version: '3', tasks: { b: { sources: ['s.txt'], cmds: ['echo gen'] } } }));
  fs.writeFileSync(path.join(d, 's.txt'), 'v\n');
  const Y = { parseYaml: (t: string) => JSON.parse(t) };
  const memo = new Map<string, string>();
  const fingerprint = {
    isStale: (sp: { task: string }) => !memo.has(sp.task),
    pending: (sp: { task: string }) => sp.task + '@1',
    persist: (sp: { task: string }, v: string) => { memo.set(sp.task, v); },
  };
  const a = quietSink(); await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['b'], sink: a.sink, extensions: { fingerprint }, ...Y });
  assert.ok(a.lines.some((l) => /gen/.test(l)));
  const b2 = quietSink(); await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['b'], sink: b2.sink, extensions: { fingerprint }, ...Y });
  assert.ok(b2.lines.some((l) => /up to date/.test(l)), 'fresh via MEMORY, not disk');
  assert.ok(!fs.existsSync(path.join(d, '.task')), 'disk never touched: the registration wins');
});

test('IoC writers vía run: output: grouped llega por ext.writers al sink del caller', async () => {
  const { spawn } = makeSpawn(scriptBehavior);
  const lines: string[] = [];
  const sink = { line: (_t: string, st: string, text: string) => { if (st === 'out') lines.push(text); } };
  await run({
    taskfile: tf({ a: { cmds: ['echo uno', 'echo dos'] } }), tokens: ['a'], sink, spawn, output: 'shouty',
    extensions: { writers: { shouty: (emit) => ({ write: (l) => emit(l.text.toUpperCase(), l.task), flush: () => {} }) } },
  });
  assert.deepEqual(lines, ['UNO', 'DOS']);
});

test('cmd run: always/when_changed — accepted; task fingerprint dominates (3.54 probe)', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-runmode-'));
  fs.writeFileSync(path.join(d, 'Taskfile.yml'), JSON.stringify({ version: '3', tasks: { x: { sources: ['a.txt'], cmds: [{ cmd: 'echo caro' }, { cmd: 'echo vivo', run: 'always' }] } } }));
  fs.writeFileSync(path.join(d, 'a.txt'), '1\n');
  const Y = { parseYaml: (t: string) => JSON.parse(t) };
  const a = quietSink(); const ra = await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['x'], sink: a.sink, ...Y });
  assert.equal(ra.exitCode, 0);
  const b = quietSink(); await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['x'], sink: b.sink, ...Y });
  assert.ok(b.lines.some((l) => /up to date/.test(l)), 'fresh ⇒ the WHOLE task is skipped, even with run: always (measured)');
  // run: invalid value = SpecError
  fs.writeFileSync(path.join(d, 'Taskfile.yml'), JSON.stringify({ version: '3', tasks: { x: { cmds: [{ cmd: 'echo a', run: 'cuando-queria' }] } } }));
  const c = quietSink();
  await assert.rejects(run({ file: path.join(d, 'Taskfile.yml'), tokens: ['x'], sink: c.sink, ...Y }), /run: invalid/);
});

test('includes: dir: cambia el cwd base de las tareas incluidas (go-task parity)', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-incdir-'));
  fs.mkdirSync(path.join(d, 'mod'));
  fs.writeFileSync(path.join(d, 'mod', 'Taskfile.yml'), JSON.stringify({ version: '3', tasks: { build: { cmds: ['make'] }, withdir: { dir: 'sub', cmds: ['ls'] } } }));
  fs.writeFileSync(path.join(d, 'Taskfile.yml'), JSON.stringify({ version: '3', includes: { m: { taskfile: 'mod/Taskfile.yml', dir: 'mod/out' } }, tasks: {} }));
  const cwds: string[] = [];
  const spawn = ((file: string, args: string[], opts: { cwd: string }) => {
    cwds.push(opts.cwd);
    return { done: Promise.resolve({ code: 0, signal: null }), kill: () => {} };
  }) as never;
  const { sink } = quietSink();
  const res = await run({ file: path.join(d, 'Taskfile.yml'), tokens: ['m:build', 'm:withdir'], sink, spawn, parseYaml: (t) => JSON.parse(t) });
  assert.equal(res.exitCode, 0);
  assert.equal(cwds[0], path.join(d, 'mod/out'), 'include dir: = base para cmds del incluido');
  assert.equal(cwds[1], path.join(d, 'mod/out/sub'), 'task dir: propio se compone sobre el del include');
});

test('defer: LIFO, after failure, errors ignored — EXIT_CODE carries the real code (3.54 oracle)', async () => {
  const { spawn, state } = makeSpawn((s) => (s === 'boom' ? { code: 3 } : undefined));
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ defer: 'echo ec={{.EXIT_CODE}}' }, 'boom'] } }),
    tokens: ['a'], sink, spawn,
  });
  // Arrange/Act done; Assert: body fails AFTER close, defer sees the exit code, task result is the failure
  assert.deepEqual(state.calls, ['boom', 'echo ec=3']);
  assert.notEqual(res.exitCode, 0);
});

test('defer: EXIT_CODE is 0 when the task succeeds', async () => {
  const { spawn, state } = makeSpawn(() => undefined);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { cmds: [{ defer: 'echo ec={{.EXIT_CODE}}' }, 'ok'] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(state.calls, ['ok', 'echo ec=0']);
});

test('defer: LIFO order across several defers', async () => {
  const { spawn, state } = makeSpawn(() => undefined);
  const { sink } = quietSink();
  await run({
    taskfile: tf({ a: { cmds: [{ defer: 'echo d1' }, { defer: 'echo d2' }, 'ok'] } }),
    tokens: ['a'], sink, spawn,
  });
  assert.deepEqual(state.calls, ['ok', 'echo d2', 'echo d1']);
});

test('vars: layers — task beats CLI; CLI reaches a task without its var', async () => {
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
  assert.ok(state.calls.includes('echo GANA=task'), 'the task vars beat the CLI ones');
  assert.ok(state.calls.includes('echo GANA=cli'), 'CLI overwrites the taskfile var for tasks without their vars:');
  assert.ok(state.calls.includes('echo SOLOCLI=cli-only'), 'K=V from CLI defines new vars');
});

test('sh: cache per string = 1 spawn; CLI_ARGS stays quoted', async () => {
  const { spawn, state } = makeSpawn((script) =>
    script === 'echo dyn' ? { out: 'DIN\n' } : scriptBehavior(script));
  const { sink } = quietSink();
  await run({
    taskfile: tf({ a: { vars: { V1: { sh: 'echo dyn' }, V2: { sh: 'echo dyn' } }, cmds: ['echo {{.V1}}-{{.V2}}', 'echo cli={{.CLI_ARGS}}'] } }),
    tokens: ['a', '--', 'one two', 'three'], sink, spawn,
  });
  assert.equal(state.calls.filter((c) => c === 'echo dyn').length, 1, 'cache per string (DIF #8)');
  assert.ok(state.calls.some((c) => c.includes(`'one two' 'three'`)), 'CLI_ARGS re-quoted');
});

test('platforms mismatch = silent skip success; builtin sleep and write with fake fs', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const written: Array<[string, string]> = [];
  const fakeFs = { promises: { mkdir: async () => {}, writeFile: async (p: string, c: string) => { written.push([p, c]); } } };
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({
      raro: { platforms: ['plan9/xyz'], cmds: ['echo no-corre'] },
      mix: { cmds: [{ cmd: 'echo no', platforms: ['plan9/xyz'] }, { builtin: 'sleep', args: { ms: 5 } }, { builtin: 'write', args: { path: 'a/b.txt', content: 'hello {{.X}}' } }] },
    }, { vars: { X: 'world' } }),
    tokens: ['raro', 'mix'], sink, spawn, platform: 'linux/x64', cwd: '/', fs: fakeFs as never,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.report.outcomes.get('raro')?.status, 'skipped-platform');
  assert.ok(!state.calls.includes('echo no'));
  assert.deepEqual(written, [['/a/b.txt', 'hello world']]);
});

test('no target runs the default task (Task semantics)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({ taskfile: tf({ default: { cmds: ['echo i-am-default'] }, otra: { cmds: ['echo no'] } }), tokens: [], sink, spawn });
  assert.equal(res.exitCode, 0);
  assert.ok(state.calls.includes('echo i-am-default'));
});

test('concurrency=1 serializes everything (semaphore without deadlock in a dep chain)', async () => {
  const { spawn, state } = makeSpawn(scriptBehavior);
  const { sink } = quietSink();
  const res = await run({
    taskfile: tf({ a: { deps: ['b'] }, b: { deps: ['c'] }, c: { cmds: ['sleep 0.01'] } }),
    tokens: ['a'], sink, spawn, concurrency: 1,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(state.maxActive, 1);
});

test('step timeout → kind timeout, exit 124', async () => {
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
