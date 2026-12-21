#!/usr/bin/env node
/**
 * selfhost.mjs — regresión semántica del motor USANDOLO COMO LIBRERÍA (sin spawnear el CLI).
 * Es el punto de extensión: cada rareza de Task que descubramos (SINTESIS DIFs) entra acá como
 * check con spawn falso y timers, y se ejecuta en e2e (`e2e/run.sh`).
 * Salida: líneas ok/FAIL + exit != 0 si algo falló. Cero dependencias externas.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const lib = await import(new URL('../lib/index.ts', import.meta.url).href);
const { run, validate } = lib;

// ── harness ──────────────────────────────────────────────────────────────────

function makeSpawn(behavior = () => ({})) {
  const calls = [];
  const state = { active: 0, maxActive: 0, kills: 0 };
  const spawn = (_file, args, opts) => {
    const script = String(args[args.length - 1] ?? '');
    calls.push(script);
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    let done;
    const b = behavior(script) ?? {};
    let resolveFn;
    done = new Promise((res) => { resolveFn = res; });
    const timer = setTimeout(() => {
      state.active--;
      if (b.out) opts.onStdout?.(b.out);
      resolveFn({ code: b.code ?? 0, signal: null });
    }, b.delay ?? 0);
    return { done, kill: () => { state.kills++; clearTimeout(timer); state.active--; resolveFn({ code: null, signal: 'SIGKILL' }); } };
  };
  return { spawn, calls, state };
}

const sink = { line: () => {} };
const tf = (tasks, extra = {}) => validate({ version: '3', tasks, ...extra });
const sleepish = (s) => (/^sleep/.test(s) ? { delay: Math.round((Number(s.split(' ')[1]) || 0) * 1000) }
  : /^echo/.test(s) ? { out: s + '\n' } : /^exit\s+(\d+)$/.test(s) ? { code: Number(/^exit\s+(\d+)$/.exec(s)[1]) } : undefined);

const checks = [];
function check(name, fn, flag = null) { checks.push([name, fn, flag]); }

// ── regresiones (una por DIF/semántica que nos importa) ─────────────────────

check('deps paralelas solapan; cmds secuenciales', async () => {
  const { spawn, state } = makeSpawn(sleepish);
  const r = await run({ taskfile: tf({ all: { deps: ['a', 'b'] }, a: { cmds: ['sleep 0.05'] }, b: { cmds: ['sleep 0.05'] } }), tokens: ['all'], sink, spawn });
  assert.equal(r.exitCode, 0);
  assert.equal(state.maxActive, 2);
});

check('run: once dedup por nombre (ignorando vars)', async () => {
  const { spawn, calls } = makeSpawn(sleepish);
  await run({ taskfile: tf({ all: { deps: ['w', 'w2'] }, w: { run: 'once', cmds: ['echo x'] }, w2: { deps: ['w'], vars: { Q: 'otro' } } }), tokens: ['all'], sink, spawn });
  assert.equal(calls.filter((c) => c === 'echo x').length, 1);
});

check('sin failfast: join en orden de DECLARACIÓN (no de término)', async () => {
  const { spawn, calls } = makeSpawn((s) => (s === 'exit 1' ? { code: 1, delay: 30 } : s === 'exit 2' ? { code: 2, delay: 0 } : sleepish(s)));
  const r = await run({ taskfile: tf({ all: { deps: ['r1', 'r2'] }, r1: { cmds: ['exit 1'] }, r2: { cmds: ['exit 2'] } }), tokens: ['all'], sink, spawn });
  assert.equal(r.exitCode, 1);
  const msg = r.report.outcomes.get('all').error.message;
  assert.ok(msg.indexOf('r1') < msg.indexOf('r2'), `orden declarativo esperado, got: ${msg}`);
  void calls;
});

check('ignore_error: exit sí, engine no', async () => {
  const { spawn } = makeSpawn(sleepish);
  const okExit = await run({ taskfile: tf({ a: { cmds: [{ cmd: 'exit 5', ignore_error: true }, 'echo sigue'] } }), tokens: ['a'], sink, spawn });
  assert.equal(okExit.exitCode, 0);
  const engine = await run({ taskfile: tf({ a: { cmds: [{ builtin: 'invento', ignore_error: true }, 'echo no'] } }), tokens: ['a'], sink, spawn });
  assert.equal(engine.exitCode, 1);
});

check('for: se expande en compile sobre var del taskfile', async () => {
  const { spawn, calls } = makeSpawn(sleepish);
  await run({ taskfile: tf({ a: { cmds: [{ cmd: 'echo i={{.ITEM}}', for: { var: L } }] } }, { vars: { [L]: ['p', 'q'] } }), tokens: ['a'], sink, spawn });
  assert.deepEqual(calls.filter((c) => c.startsWith('echo i=')), ['echo i=p', 'echo i=q']);
});

check('sh: cacheado por cadena + trim de exactamente un newline', async () => {
  const { spawn, calls } = makeSpawn((s) => (s === 'echo hola' ? { out: 'hola\n' } : sleepish(s)));
  await run({ taskfile: tf({ a: { vars: { V: { sh: 'echo hola' }, W: { sh: 'echo hola' } }, cmds: ['echo {{.V}}|{{.W}}'] } }), tokens: ['a'], sink, spawn });
  assert.equal(calls.filter((c) => c === 'echo hola').length, 1);          // cache por cadena
  assert.ok(calls.includes('echo hola|hola'));                             // sin \n extra
});

check('sprig-lite: default e if', async () => {
  const { spawn, calls } = makeSpawn(sleepish);
  await run({ taskfile: tf({ a: { vars: { T: '{{.FLAG | default "on"}}', U: '{{if .FLAG}}SI{{else}}NO{{end}}' }, cmds: ['echo {{.T}} {{.U}}'] } }), tokens: ['a'], sink, spawn });
  assert.ok(calls.includes('echo on NO'), JSON.stringify(calls));
});

check('CLI K=V vs vars de task (capas secuenciales)', async () => {
  const { spawn, calls } = makeSpawn(sleepish);
  await run({ taskfile: tf({ a: { vars: { N: '{{.N | default "20"}}' }, cmds: ['echo N={{.N}}'] } }), tokens: ['a', 'N=3'], sink, spawn });
  assert.ok(calls.includes('echo N=3'), JSON.stringify(calls));
});

check('includes: alias ns → ns:default con refs reescritas', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-selfhost-'));
  fs.writeFileSync(path.join(dir, 'lib.yml'), JSON.stringify({ version: '3', tasks: { default: { cmds: ['echo lib'] }, extra: { deps: ['default'], cmds: [{ task: 'default' }] } } }));
  const { expandIncludes } = await import('../lib/includes.ts');
  const rootRaw = { version: '3', includes: { ns: { taskfile: 'lib.yml', aliases: ['n'] } }, tasks: {} };
  const merged = expandIncludes(rootRaw, { parseYaml: (t) => JSON.parse(t) }, dir);
  const taskfile = validate(merged);
  assert.ok(taskfile.tasks['ns:default'] && taskfile.tasks.ns && taskfile.tasks.n);
  assert.deepEqual(taskfile.tasks['ns:extra'].deps, [{ task: 'ns:default' }]);
  const { spawn, calls } = makeSpawn(sleepish);
  await run({ taskfile, tokens: ['n'], sink, spawn });
  assert.ok(calls.includes('echo lib'));
  fs.rmSync(dir, { recursive: true, force: true });
});

check('concurrency=1 sin deadlock en cadena a→b→c', async () => {
  const { spawn, state } = makeSpawn(sleepish);
  const r = await run({ taskfile: tf({ a: { deps: ['b'] }, b: { deps: ['c'] }, c: { cmds: ['sleep 0.01'] } }), tokens: ['a'], sink, spawn, concurrency: 1 });
  assert.equal(r.exitCode, 0);
  assert.equal(state.maxActive, 1);
});

check('MaximumTaskCall corta recursión infinita', async () => {
  const { spawn } = makeSpawn(sleepish);
  const r = await run({ taskfile: tf({ loop: { cmds: [{ task: 'loop' }] } }), tokens: ['loop'], sink, spawn, maxCallsPerName: 10 });
  assert.equal(r.exitCode, 1);
  assert.match(r.report.outcomes.get('loop').error.message, /MaximumTaskCall/);
});

check('ciclo de espera entre dueños run: once → error claro (sin colgar)', async () => {
  const { spawn } = makeSpawn(sleepish);
  const r = await run({ taskfile: tf({ a: { run: 'once', cmds: [{ task: 'b' }] }, b: { run: 'once', cmds: [{ task: 'a' }] } }), tokens: ['a'], sink, spawn });
  assert.equal(r.exitCode, 1);
  assert.match(r.report.outcomes.get('a').error.message, /ciclo de espera/);
});

check('concurrency=2 con waiters respeta el tope', async () => {
  const { spawn, calls, state } = makeSpawn(sleepish);
  const r = await run({
    taskfile: tf({ all: { deps: ['a', 'b', 'c', 'd'] }, a: { cmds: ['sleep 0.02'] }, b: { cmds: ['sleep 0.02'] }, c: { cmds: ['sleep 0.02'] }, d: { cmds: ['sleep 0.02'] } }),
    tokens: ['all'], sink, spawn, concurrency: 2,
  });
  assert.equal(r.exitCode, 0);
  assert.equal(calls.filter((c) => c === 'sleep 0.02').length, 4);
  assert.equal(state.maxActive, 2, `tope N=2 excedido: ${state.maxActive}`);
});

check('join con timeout propio: joiner vence (124) y el dueño sigue', async () => {
  const { spawn, calls, state } = makeSpawn(sleepish);
  const r = await run({
    taskfile: tf({ holder: { cmds: [{ task: 'shared' }] }, joiner: { cmds: ['sleep 0.01', { task: 'shared', timeout: '20ms' }] }, shared: { run: 'once', cmds: ['sleep 0.08'] } }),
    tokens: ['holder', 'joiner'], sink, spawn, parallel: true,
  });
  assert.equal(r.report.outcomes.get('holder').status, 'done');
  assert.equal(r.report.outcomes.get('joiner').error.kind, 'timeout');
  assert.equal(r.report.outcomes.get('joiner').error.exitCode, 124);
  assert.equal(calls.filter((c) => c === 'sleep 0.08').length, 1, 'run: once: un solo dueño');
  assert.equal(state.kills, 0, 'el joiner no mata al dueño');
});

check('errores de spec: snippet con caret alineado a línea/col', async () => {
  const text = 'version: "3"\ntasks:\n  rota:\n    cmdss: []\n';
  let msg = '';
  try { lib.loadFromText(text, () => ({ version: '3', tasks: { rota: { cmdss: [] } } }), '/demo/Taskfile.yml'); }
  catch (e) { msg = e.message; }
  assert.match(msg, /línea 4, col 5/);
  const lines = msg.split('\n');
  const src = lines.findIndex((l) => l.includes('cmdss: []'));
  assert.ok(src >= 0, `falta la línea fuente: ${msg}`);
  assert.equal(lines[src + 1].trim(), '^');
  assert.equal(lines[src + 1].indexOf('^'), lines[src].indexOf('cmdss'));
});

check('builtin sleep respeta signal: failfast corta la espera', async () => {
  const { spawn } = makeSpawn(sleepish);
  const t0 = Date.now();
  const r = await run({
    taskfile: tf({ all: { deps: ['lento', 'roto'] }, lento: { cmds: [{ builtin: 'sleep', args: { ms: 5000 } }] }, roto: { cmds: ['exit 2'] } }),
    tokens: ['all'], sink, spawn, failfast: true,
  });
  assert.equal(r.exitCode, 1);
  assert.match(r.report.outcomes.get('all').error.message, /exit 2/);
  assert.ok(Date.now() - t0 < 1000, 'el sleep no fue abortado por failfast');
});

// ── runner ───────────────────────────────────────────────────────────────────

const L = 'LISTA';
let fails = 0;
for (const [name, fn, flag] of checks) {
  try {
    await fn();
    console.log(`  ✔ ${name}${flag === 'xfail' ? ' (xfail: esperado, revisar semántica de trim)' : ''}`);
    if (flag === 'xfail') { /* si pasa, está bien; si quisiéramos dureza, sepromueve a check normal */ }
  } catch (e) {
    if (flag === 'xfail') { console.log(`  ~ xfail (known): ${name}: ${e.message.split('\n')[0]}`); continue; }
    fails++;
    console.log(`  ✘ ${name}: ${e.message.split('\n')[0]}`);
  }
}
console.log(fails ? `selfhost: ${fails} FAIL` : 'selfhost: todos OK');
process.exit(fails ? 1 : 0);
