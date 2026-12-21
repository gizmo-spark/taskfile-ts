#!/usr/bin/env node
/**
 * Golden: same Taskfile (compatible subset), same CLI args, two engines:
 *   - the `task` binary (go-task 3.54)   - our `taskrun`
 * Compares STDOUT of the children (normalized order) + exit code. It does not compare echo format
 * (different prefixes on purpose). Skips when `task` is absent. Usage: node tools/golden.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI = process.env.TASKFILE_TS_BIN ?? path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'taskrun');
const TASK_BIN = spawnSync('task', ['--version'], { encoding: 'utf8' });
if (TASK_BIN.status !== 0) { console.log('golden: task binary not available — skip'); process.exit(0); }
if (spawnSync('node', [CLI, '--version'], { encoding: 'utf8' }).status !== 0) { console.log('golden: bin/taskrun not resolvable — skip'); process.exit(0); }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-'));
fs.writeFileSync(path.join(dir, 'Taskfile.yml'), `version: '3'
vars:
  G: global
  LISTA: [uno, dos]
tasks:
  hola:
    cmds:
      - echo "hola {{.G}}"
  capas:
    vars: { G: de-task }
    cmds:
      - echo "capas {{.G}}"
  for-item:
    cmds:
      - cmd: echo "item {{.ITEM}}"
        for: { var: LISTA }
  padre:
    deps: [hijo-a, hijo-b]
    cmds:
      - echo "final"
  hijo-a:
    cmds:
      - echo "a"
  hijo-b:
    run: once
    cmds:
      - echo "b"
  duplicada:
    deps: [hijo-b, hijo-b]
    cmds:
      - echo "dup done"
  con-error:
    cmds:
      - cmd: exit 5
        ignore_error: true
      - echo "post-ignore"
  falla:
    cmds:
      - echo "voy-falla"
      - exit 7
  saltada:
    platforms: [windows]
    cmds:
      - echo "no-debe-salir"
  ref:
    cmds:
      - task: hola
      - echo "luego-ref"
`);

// NOTE: the embedded Taskfile payloads below are data compared against go-task stdout — keep them byte-identical.
const cases = [
  { name: 'basic vars 🖥', args: ['hola'], exit: 0 },
  { name: 'K=V taskfile layer', args: ['hola', 'G=cli'], exit: 0 },
  { name: 'task beats CLI', args: ['capas', 'G=cli'], exit: 0 },
  { name: 'for: ITEM', args: ['for-item'], exit: 0 },
  { name: 'parallel deps', args: ['padre'], exit: 0 },
  { name: 'once dedup between deps', args: ['duplicada'], exit: 0 },
  { name: 'ignore_error', args: ['con-error'], exit: 0 },
  { name: 'failure exit code', args: ['falla'], exit: 201 },   // go-task's symbolic band (-x gives the real one)
  { name: 'platforms skip', args: ['saltada'], exit: 0 },
  { name: 'task-ref as cmd', args: ['ref'], exit: 0 },
];

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env: { ...process.env, TASKRUNNER_SHELL: 'bash', GITHUB_ACTIONS: 'false', RUNNER_DEBUG: undefined } });
  const lines = stripAnsi(r.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean).sort();
  return { lines, exit: r.status };
};

let fails = 0;
for (const c of cases) {
  const go = run('task', c.args);
  const ours = run('node', [CLI, ...c.args]);
  const sameOrder = JSON.stringify(go.lines) === JSON.stringify(ours.lines);
  const sameExit = go.exit === ours.exit && ours.exit === c.exit;
  if (sameOrder && sameExit) { console.log(`✔ ${c.name}`); }
  else {
    fails++;
    console.log(`✘ ${c.name}`);
    if (!sameOrder) console.log(`   stdout go:   ${JSON.stringify(go.lines)}\n   stdout ours: ${JSON.stringify(ours.lines)}`);
    if (!sameExit) console.log(`   exit go=${go.exit} ours=${ours.exit} expected=${c.exit}`);
  }
}
fs.rmSync(dir, { recursive: true, force: true });
console.log(fails ? `golden: ${fails} DIFF(s)` : 'golden: total parity on the 10 cases');
process.exit(fails ? 1 : 0);
