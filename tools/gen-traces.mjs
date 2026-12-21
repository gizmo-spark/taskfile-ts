#!/usr/bin/env node
/**
 * Genera web/sim/traces.json ejecutando escenarios REALES del motor (lib/) con spawn falso y
 * tiempos determinísticos. La web sim/ solo reproduce estas trazas: si el engine cambia, se
 * regenera y el diff del JSON es el informe. Uso: node tools/gen-traces.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, validate } from '../lib/index.ts';
import { buildTaskPlan } from '../lib/interpreter/nodes.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', 'web', 'sim', 'traces.json');
fs.mkdirSync(path.dirname(OUT), { recursive: true });

// deterministic fake spawn: `sleep N` waits N*1000ms; echo emits stdout; exit K fails.
function makeSpawn() {
  const calls = [];
  return {
    calls,
    spawn: (_file, args, opts) => {
      const script = String(args[args.length - 1] ?? '');
      calls.push(script);
      let resolve; const done = new Promise((r) => { resolve = r; });
      const sleep = /^sleep\s+([\d.]+)$/.exec(script);
      const fail = /^exit\s+(\d+)$/.exec(script);
      const echo = /^echo\s+(.*)$/.exec(script);
      const delay = sleep ? Math.round(Number(sleep[1]) * 1000) : 5;
      setTimeout(() => {
        if (echo) opts.onStdout?.(echo[1].replace(/^["']|["']$/g, '') + '\n');
        resolve(fail ? { code: Number(fail[1]), signal: null } : { code: 0, signal: null });
      }, delay);
      return { done, kill: () => resolve({ code: null, signal: 'SIGKILL' }) };
    },
  };
}

const scenarios = [
  {
    id: 'dedup',
    title: 'Dedup ⚙️: run: once, dueño y joiner',
    desc: 'x e y piden "shared" (once 🖥): x es dueño (ejecuta), y es joiner (hereda el resultado sin ejecutar).',
    yaml: `version: '3'\ntasks:\n  all:\n    deps: [x, y]\n  x:\n    cmds: [{ task: shared }]\n  y:\n    cmds: [{ task: shared }]\n  shared:\n    run: once\n    cmds:\n      - sleep 0.05\n      - echo compile`,
    tasks: { all: { deps: ['x', 'y'] }, x: { cmds: [{ task: 'shared' }] }, y: { cmds: [{ task: 'shared' }] }, shared: { run: 'once', cmds: ['sleep 0.05', 'echo compile'] } },
    target: 'all',
  },
  {
    id: 'order',
    title: 'Orden declarativo ⚙️: dos deps fallan, sin failfast',
    desc: 'r2 falla primero (10ms) pero r1 también termina su carrera (60ms): el error informa en el ORDEN en que se declararon las deps, no de llegada.',
    yaml: `version: '3'\ntasks:\n  all:\n    deps: [r1, r2]\n  r1:\n    cmds:\n      - sleep 0.06\n      - exit 1\n  r2:\n    cmds:\n      - exit 2`,
    tasks: { all: { deps: ['r1', 'r2'] }, r1: { cmds: ['sleep 0.06', 'exit 1'] }, r2: { cmds: ['exit 2'] } },
    target: 'all',
  },
  {
    id: 'expand',
    title: 'For 🖥 perezoso ⚙️ + guard platforms',
    desc: 'El nodo expand itera SERVICES generando un efecto por ítem en el loop (no clona el plan); el cmd con platforms: incompatibles se salta en silencio (guard).',
    yaml: `version: '3'\nvars:\n  SERVICES: [auth, billing]\ntasks:\n  deploy:\n    cmds:\n      - cmd: echo item={{.ITEM}}\n        for: { var: SERVICES }\n      - cmd: echo solo-win\n        platforms: [windows/amd64]`,
    tasks: { deploy: { cmds: [{ cmd: 'echo item={{.ITEM}}', for: { var: 'SERVICES' } }, { cmd: 'echo solo-win', platforms: ['windows/amd64'] }] } },
    target: 'deploy',
    vars: { SERVICES: ['auth', 'billing'] },
  },
];

function ctxFor(sc) {
  return {
    taskfile: validate({ version: '3', tasks: sc.tasks, ...(sc.vars ? { vars: sc.vars } : {}) }),
    platform: 'linux/x64', shCache: new Map(), strictVars: false, rootDir: '/demo', specialsBase: { TASK: sc.target, TASKFILE_DIR: '/demo' },
  };
}

function walk(node) {
  const base = { kind: node.kind, label: labelFor(node) };
  const kids = node.kind === 'task' ? [...node.deps, node.body] : node.items ?? (node.body ? [node.body] : []);
  const children = kids.map(walk);
  return children.length ? { ...base, children } : base;
}
function labelFor(node) {
  const out = { task: () => `task:${node.name ?? '?'}`, seq: () => 'seq', parallel: () => 'parallel', expand: () => `for {{.${node.sourceVar ?? '?'}}}`, guard: () => node.test?.type === 'platforms' ? `platforms ${JSON.stringify(node.test.accepts ?? [])}` : `if ${node.test?.script ?? ''}`, call: () => `call ${node.target ?? '?'}`, effect: () => node.step?.echo ?? String(node.step?.args?.cmd ?? node.kind) };
  return (out[node.kind] ?? (() => node.kind))();
}

const sink = { line: () => {} };
const results = [];
for (const sc of scenarios) {
  const h = makeSpawn();
  const events = [];
  const t0 = Date.now();
  const r = await run({ taskfile: validate({ version: '3', tasks: sc.tasks, ...(sc.vars ? { vars: sc.vars } : {}) }), tokens: [sc.target], sink, spawn: h.spawn, platform: 'linux/x64', trace: (ev) => events.push({ ...ev, ms: Date.now() - t0 }) });
  results.push({ ...sc, nodes: walk(await buildTaskPlan(sc.target, undefined, ctxFor(sc))), events, spawns: h.calls, report: [...(r.report.invocations ?? r.report.outcomes.values())] });
  await new Promise((res) => setTimeout(res, 120));
}

fs.writeFileSync(OUT, JSON.stringify({ generated: new Date().toISOString(), scenarios: results }, null, 1));
console.log('traces →', OUT, '| escenarios:', results.map((s) => `${s.id}:${s.events.length}ev`).join(' '));
