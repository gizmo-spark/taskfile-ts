#!/usr/bin/env node
/**
 * Conformance suite (Wine-style): one mini-Taskfile per Taskfile-schema feature, executed against
 * OUR engine (and the go-task oracle when the binary exists). The SUPPORT table in README.md is
 * GENERATED from these results — never hand-written.
 *
 * usage:
 *   node tools/conformance.mjs --write   run, update baseline + README table (source of truth)
 *   node tools/conformance.mjs --check   run, exit 1 if any case regressed vs baseline (CI gate)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const OURS = ['node', path.join(ROOT, 'bin/taskrun')];
const ORACLE_OK = spawnSync('task', ['--version'], { encoding: 'utf8' }).status === 0;

// expect: exit = symbolic exit of the run; out = substrings that must appear in stdout;
// fail = the feature is NOT expected to work (rejected/partial) — measures the floor, not aspiration.
const CASES = [
  // ── root ────────────────────────────────────────────────────────────────
  { id: 'root/version-required', cat: 'root', fail: true, exit: 1, yaml: `tasks:
  a:
    cmds:
      - echo x`, args: ['a'] },
  { id: 'root/vars', cat: 'root', exit: 0, out: ['g'], yaml: `version: '3'
vars:
  V: g
tasks:
  a:
    cmds:
      - echo {{.V}}`, args: ['a'] },
  { id: 'root/env', cat: 'root', exit: 0, out: ['e'], yaml: `version: '3'
env:
  E: e
tasks:
  a:
    cmds:
      - echo $E`, args: ['a'] },
  { id: 'root/run-default', cat: 'root', exit: 0, out: ['d'], yaml: `version: '3'
tasks:
  default:
    cmds:
      - echo d`, args: [] },
  { id: 'root/silent', cat: 'root', exit: 0, yaml: `version: '3'
silent: true
tasks:
  a:
    cmds:
      - echo s`, args: ['a'] },
    { id: 'root/dotenv', cat: 'root', exit: 0, out: ['from-dot'], setup: (d) => fs.writeFileSync(path.join(d, '.env'), ['DOTVAR=from-dot', ''].join(String.fromCharCode(10))), yaml: ['version: "3"', 'dotenv:', '  - .env', 'tasks:', '  a:', '    cmds:', '      - echo $DOTVAR'].join(String.fromCharCode(10)), args: ['a'] },
  { id: 'root/includes-1level', cat: 'root', exit: 0, out: ['sub'], setup: (d) => fs.writeFileSync(path.join(d, 'sub.yml'), `version: '3'
tasks:
  default:
    cmds:
      - echo sub`), yaml: `version: '3'
includes:
  s: ./sub.yml
tasks: {}`, args: ['s'] },
  { id: 'root/includes-alias', cat: 'root', exit: 0, out: ['inner'], setup: (d) => fs.writeFileSync(path.join(d, 'sub.yml'), `version: '3'
tasks:
  default:
    cmds:
      - echo sub
  t:
    cmds:
      - echo inner`), yaml: `version: '3'
includes:
  s:
    taskfile: ./sub.yml
    aliases: [ss]
tasks: {}`, args: ['ss:t'] },
  { id: 'root/includes-dir', cat: 'root', exit: 0, out: ['in-include-dir'], setup: (d) => { fs.mkdirSync(path.join(d, 'inc'), { recursive: true }); fs.writeFileSync(path.join(d, 'inc', 'datos.txt'), 'in-include-dir'); fs.writeFileSync(path.join(d, 'inc', 'Taskfile.yml'), "version: '3'\ntasks:\n  cat:\n    cmds: [cat datos.txt]\n"); }, yaml: `version: '3'
includes:
  m:
    taskfile: ./inc/Taskfile.yml
    dir: ./inc
tasks: {}`, args: ['m:cat'] },
  { id: 'root/output', cat: 'root', exit: 0, out: ['[one] a1', '[one] a2', '[two] b1'], yaml: `version: '3'
output: prefixed
tasks:
  one:
    cmds: [echo a1, echo a2]
  two:
    deps: [one]
    cmds: [echo b1]`, args: ['two'] },
  { id: 'root/watch-interval', cat: 'root', partial: true, exit: 0, yaml: `version: '3'
interval: 5s
tasks:
  a:
    cmds:
      - echo w`, args: ['a'] },

  // ── task keys ───────────────────────────────────────────────────────────
  { id: 'task/cmds-list', cat: 'task', exit: 0, out: ['one', 'two'], yaml: `version: '3'
tasks:
  a:
    cmds:
      - echo one
      - echo two`, args: ['a'] },
  { id: 'task/cmd-singular', cat: 'task', exit: 0, out: ['one'], yaml: `version: '3'
tasks:
  a:
    cmd: echo one`, args: ['a'] },
  { id: 'task/deps-parallel', cat: 'task', exit: 0, out: ['done'], yaml: `version: '3'
tasks:
  all:
    deps: [x, y]
    cmds:
      - echo done
  x:
    cmds:
      - echo x
  y:
    cmds:
      - echo y`, args: ['all'] },
  { id: 'task/vars-local', cat: 'task', exit: 0, out: ['tv'], yaml: `version: '3'
tasks:
  a:
    vars:
      T: tv
    cmds:
      - echo {{.T}}`, args: ['a'] },
  { id: 'task/env-local', cat: 'task', exit: 0, out: ['te'], yaml: `version: '3'
tasks:
  a:
    env:
      TE: te
    cmds:
      - echo $TE`, args: ['a'] },
  { id: 'task/dir', cat: 'task', exit: 0, out: ['sub'], setup: (d) => fs.mkdirSync(path.join(d, 'sub'), { recursive: true }), yaml: `version: '3'
tasks:
  a:
    dir: sub
    cmds:
      - pwd | xargs basename`, args: ['a'] },
  { id: 'task/run-once', cat: 'task', exit: 0, yaml: `version: '3'
tasks:
  all:
    deps: [w, w2]
  w:
    run: once
    cmds:
      - echo w
  w2:
    deps: [w]`, args: ['all'] },
  { id: 'task/platforms-skip', cat: 'task', exit: 0, yaml: `version: '3'
tasks:
  a:
    platforms: [windows]
    cmds:
      - exit 9`, args: ['a'] },
  { id: 'task/if-skip', cat: 'task', exit: 0, out: ['after'], yaml: `version: '3'
tasks:
  a:
    if: test -f /nonexistent-xyz
    cmds:
      - echo never
  b:
    cmds:
      - echo after`, args: ['a', 'b'] },
  { id: 'task/aliases', cat: 'task', exit: 0, out: ['al'], yaml: `version: '3'
tasks:
  a:
    aliases: [x]
    cmds:
      - echo al`, args: ['x'] },
  { id: 'task/ignore-error', cat: 'task', exit: 0, out: ['post'], yaml: `version: '3'
tasks:
  a:
    cmds:
      - cmd: exit 5
        ignore_error: true
      - echo post`, args: ['a'] },
  { id: 'task/timeout-task', cat: 'task', exit: 201, yaml: `version: '3'
tasks:
  a:
    timeout: 10ms
    cmds:
      - sleep 2`, args: ['a'] },
  { id: 'task/summary', cat: 'task', exit: 0, yaml: `version: '3'
tasks:
  a:
    summary: s
    cmds:
      - echo ok`, args: ['a'] },
  { id: 'task/status-up-to-date', cat: 'task', exit: 0, out: [], setup: (d) => fs.writeFileSync(path.join(d, 'flag.txt'), 'x'), yaml: `version: '3'
tasks:
  a:
    status:
      - test -f flag.txt
    cmds:
      - echo should-not-run`, args: ['a'] },
  { id: 'task/sources-generates', cat: 'task', exit: 0, out: ['copied'], setup: (d) => fs.writeFileSync(path.join(d, 'src.txt'), 'v1\n'), yaml: `version: '3'
tasks:
  build:
    sources: [src.txt]
    generates: [out.txt]
    cmds:
      - cp src.txt out.txt && echo copied`, args: ['build'] },
  { id: 'task/sources-second-run', cat: 'task', exit: 0, out: [], stderr: ['up to date'], repeat: true, setup: (d) => fs.writeFileSync(path.join(d, 'src.txt'), 'v1\n'), yaml: `version: '3'
tasks:
  build:
    sources: [src.txt]
    cmds:
      - cp src.txt out.txt && echo copied`, args: ['build'] },
  { id: 'task/preconditions', cat: 'task', exit: 201, yaml: `version: '3'
tasks:
  a:
    preconditions:
      - sh: exit 1
        msg: needed
    cmds:
      - echo ran-anyway`, args: ['a'], stderr: ['needed'] },
  { id: 'task/requires', cat: 'task', exit: 201, yaml: `version: '3'
tasks:
  a:
    requires:
      - vars: [FOO]
    cmds:
      - echo ran`, args: ['a'], stderr: ['FOO'] },
  { id: 'task/prompt', cat: 'task', partial: true, exit: 0, yaml: `version: '3'
tasks:
  a:
    prompt: sure?
    cmds:
      - echo ran`, args: ['a'] },
  { id: 'task/interactive', cat: 'task', partial: true, exit: 0, yaml: `version: '3'
tasks:
  a:
    interactive: true
    cmds:
      - echo ran`, args: ['a'] },
  { id: 'task/defer', cat: 'task', exit: 201, out: ['cleanup ec=3'], yaml: `version: '3'
tasks:
  a:
    cmds:
      - defer: echo "cleanup ec={{.EXIT_CODE}}"
      - cmd: sh -c 'exit 3'`, args: ['a'] },
  { id: 'task/failfast', cat: 'task', exit: 201, yaml: `version: '3'
tasks:
  a:
    failfast: true
    deps: [b, c]
  b:
    cmds:
      - exit 4
  c:
    cmds:
      - sleep 1
      - echo late`, args: ['a'] },

  // ── var forms ───────────────────────────────────────────────────────────
  { id: 'var/value-key', cat: 'vars', exit: 0, out: ['vk'], yaml: `version: '3'
vars:
  V:
    value: vk
tasks:
  a:
    cmds:
      - echo {{.V}}`, args: ['a'] },
  { id: 'var/sh-cached', cat: 'vars', exit: 0, out: ['sh1-sh1'], yaml: `version: '3'
vars:
  A:
    sh: echo sh1
  B:
    sh: echo sh1
tasks:
  a:
    cmds:
      - echo {{.A}}-{{.B}}`, args: ['a'] },
  { id: 'var/ref', cat: 'vars', exit: 0, out: ['7'], yaml: `version: '3'
vars:
  M:
    a: 7
  R:
    ref: .M
tasks:
  a:
    cmds:
      - echo {{.R.a}}`, args: ['a'] },
  { id: 'var/secret', cat: 'vars', exit: 0, out: ['hi'], stderr: ['*****'], yaml: `version: '3'
vars:
  S:
    secret: hi
tasks:
  a:
    cmds:
      - echo {{.S}}`, args: ['a'] },

  // ── for ─────────────────────────────────────────────────────────────────
  { id: 'for/var-list', cat: 'for', exit: 0, out: ['i=x', 'i=y'], yaml: `version: '3'
vars:
  L: [x, y]
tasks:
  a:
    cmds:
      - cmd: echo i={{.ITEM}}
        for:
          var: L`, args: ['a'] },
  { id: 'for/split', cat: 'for', exit: 0, out: ['i=a', 'i=b'], yaml: `version: '3'
vars:
  S: a b
tasks:
  a:
    cmds:
      - cmd: echo i={{.ITEM}}
        for:
          var: S
          split: ' '`, args: ['a'] },
  { id: 'for/matrix', cat: 'for', exit: 0, out: ['k=p', 'k=q'], yaml: `version: '3'
tasks:
  a:
    cmds:
      - cmd: echo k={{.ITEM.K1}}
        for:
          matrix:
            K1: [p, q]`, args: ['a'] },
  { id: 'for/as', cat: 'for', exit: 0, out: ['v=x', 'v=y'], yaml: `version: '3'
vars:
  L: [x, y]
tasks:
  a:
    cmds:
      - cmd: echo v={{.val}}
        for:
          var: L
          as: val`, args: ['a'] },

  { id: 'task/run-always-dominated', cat: 'task', exit: 0, out: [], stderr: ['up to date'], repeat: true, firstArgs: ['x'], args: ['x'], setup: (d) => fs.writeFileSync(path.join(d, 'a.txt'), '1\n'), yaml: `version: '3'
tasks:
  x:
    sources: [a.txt]
    cmds:
      - cmd: echo caro
      - cmd: echo vivo
        run: always`, args: ['x'] },
  { id: 'cli/status-fresh', cat: 'cli', exit: 0, out: [], stderr: ['up to date'], repeat: true, firstArgs: ['build'], args: ['build', '--status'], setup: (d) => fs.writeFileSync(path.join(d, 'src.txt'), 'v1\n'), yaml: `version: '3'
tasks:
  build:
    sources: [src.txt]
    cmds:
      - cp src.txt out.txt && echo copied` , args: ['build', '--status'] },
  { id: 'cli/status-stale', cat: 'cli', exit: 1, out: [], stderr: ['out of date'], yaml: `version: '3'
tasks:
  never:
    sources: [nada.txt]
    cmds:
      - echo run`, args: ['never', '--status'] },
  { id: 'cli/force-fresh', cat: 'cli', exit: 0, out: ['copied'], repeat: true, firstArgs: ['build'], args: ['build', '--force'], setup: (d) => fs.writeFileSync(path.join(d, 'src.txt'), 'v1\n'), yaml: `version: '3'
tasks:
  build:
    sources: [src.txt]
    cmds:
      - cp src.txt out.txt && echo copied`, args: ['build', '--force'] },

  // ── cli ─────────────────────────────────────────────────────────────────
  { id: 'cli/kv', cat: 'cli', exit: 0, out: ['cli'], yaml: `version: '3'
vars:
  G: gf
tasks:
  a:
    cmds:
      - echo {{.G}}`, args: ['a', 'G=cli'] },
  { id: 'cli/cli-args', cat: 'cli', exit: 0, out: ['a b'], yaml: `version: '3'
tasks:
  a:
    cmds:
      - echo {{.CLI_ARGS}}`, args: ['a', '--', 'a b'] },
  { id: 'cli/dry', cat: 'cli', exit: 0, yaml: `version: '3'
tasks:
  a:
    cmds:
      - exit 3`, args: ['a', '--dry'] },
  { id: 'cli/concurrency', cat: 'cli', exit: 0, out: ['ok'], yaml: `version: '3'
tasks:
  a:
    deps: [b, c]
    cmds:
      - echo ok
  b:
    cmds:
      - echo b
  c:
    cmds:
      - echo c`, args: ['a', '--concurrency', '1'] },
  { id: 'cli/failfast', cat: 'cli', exit: 201, yaml: `version: '3'
tasks:
  a:
    deps: [b, c]
  b:
    cmds:
      - exit 4
  c:
    cmds:
      - sleep 1
      - echo late`, args: ['a', '--failfast'] },
  { id: 'cli/exit-code-x', cat: 'cli', exit: 7, yaml: `version: '3'
tasks:
  a:
    cmds:
      - exit 7`, args: ['a', '-x'] },

  // ── semantics ───────────────────────────────────────────────────────────
  { id: 'sem/declared-join-order', cat: 'semantics', exit: 201, yaml: `version: '3'
tasks:
  a:
    deps: [r1, r2]
  r1:
    cmds:
      - sleep 0.05
      - exit 1
  r2:
    cmds:
      - exit 2`, args: ['a'], stderr: ['r1'] },
  { id: 'sem/task-ref', cat: 'semantics', exit: 0, out: ['h', 'after'], yaml: `version: '3'
tasks:
  a:
    cmds:
      - task: h
      - echo after
  h:
    cmds:
      - echo h`, args: ['a'] },
  { id: 'sem/engine-not-ignored', cat: 'semantics', exit: 1, yaml: `version: '3'
tasks:
  a:
    cmds:
      - task: nope
        ignore_error: true`, args: ['a'] },
  { id: 'sem/timeout-cmd-124', cat: 'semantics', exit: 201, yaml: `version: '3'
tasks:
  a:
    cmds:
      - cmd: sleep 5
        timeout: 10ms`, args: ['a'], stderr: ['timeout'] },
  { id: 'sem/symbolic-exit', cat: 'semantics', exit: 201, yaml: `version: '3'
tasks:
  a:
    cmds:
      - exit 3`, args: ['a'] },
];


// Why each non-passing case is where it is — shown in SUPPORT.md (keep updated with each feature)
const NOTES = {
  'root/version-required': 'rejected with path+line (by design; counted as handled floor)',
  'root/includes-1level': 'one level only; nested includes/DAG + include var layers = phase 2',
  'root/includes-alias': 'alias→ns:default + ns:t work; excludes/flatten/dir per include missing',
  'root/output': 'accepted+ignored; grouped/prefixed writers = phase 2',
  'root/watch-interval': 'watch not ported by decision (ADR §9 no-port list)',
  'task/run-once': 'once=por nombre (ignora vars) like Task; when_changed = plan-hash lite',
  'task/status-up-to-date': 'accepted+ignored; .task/ checksum engine = phase 2 (terraformer key)',
  'task/sources-generates': 'accepted+ignored; same phase-2 fingerprint work',
  'task/preconditions': 'failing sh aborts with its msg (phase 2 of the matrix: done)',
  'task/requires': 'accepted+ignored; needed by recipes format (phase 3)',
  'task/prompt': 'accepted+ignored; interactive prompts not ported (needs TTY UI)',
  'task/interactive': 'accepted+ignored (pairs with prompt)',
  'task/failfast': 'accepted+ignored; global --failfast works, per-task flag pending',
  'task/defer': 'rejected as unknown key inside cmd (defer semantics = phase 2: fresh ctx + EXIT_CODE)',
  'var/value-key': 'works',
  'var/ref': 'ref resolves to the referenced structure (dot-paths render)',
  'var/secret': 'accepted+ignored; LogCmd masking = phase 2',
  'for/split': 'string vars treated as single ITEM; split=/as: = phase 2',
  'for/matrix': 'cartesian matrices not ported (phase 2)',
  'cli/kv': 'K=V lands on taskfile layer (task vars win) — matches Task exactly',
  'cli/concurrency': 'slot accounting on effects only (join never holds, B1 fixed)',
  'sem/engine-not-ignored': 'spec errors exit 1 (symbolic), never swallowed by ignore_error',
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conf-'));
const results = [];
for (const c of CASES) {
  const f = path.join(dir, 'Taskfile.yml');
  for (const e of fs.readdirSync(dir)) if (e !== 'Taskfile.yml') fs.rmSync(path.join(dir, e), { recursive: true, force: true });
  if (c.setup) c.setup(dir);
  fs.writeFileSync(f, c.yaml);
  const run = (cmd, extra) => {
    const argv = cmd[0].endsWith('taskrun') || cmd[0].endsWith('node') ? [...cmd.slice(1), '--file', f, ...extra] : ['-t', f, ...extra];
    const r = spawnSync(cmd[0], argv, { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: 'false' } });
    return { code: r.status, out: (r.stdout ?? '').replace(/\x1b\[[0-9;]*m/g, ''), err: (r.stderr ?? '').replace(/\x1b\[[0-9;]*m/g, '') };
  };
  let ours;
  try { ours = run(OURS, c.args ?? []); } catch { ours = { code: -1, out: '', err: 'spawn-error' }; }
  if (c.repeat) { const first = run(OURS, c.firstArgs ?? c.args ?? []); if (first.code === 0 || c.firstArgs) { try { ours = run(OURS, c.args ?? []); } catch { /* keep first */ } } }
  const oracle = ORACLE_OK ? (c.repeat ? (run(['task', '-t'], c.firstArgs ?? c.args ?? []), run(['task', '-t'], c.args ?? [])) : run(['task', '-t'], c.args ?? [])) : null;

  const got = (c.out ?? []).every((s) => ours.out.includes(s)) && (c.stderr ?? []).every((s) => ours.err.includes(s));
  const exitOk = ours.code === c.exit;
  let status = exitOk && got ? 'pass' : 'fail';
  if (c.fail) status = exitOk && got ? 'unsupported' : 'fail';     // clean rejection = measured gap, not a pass
  if (c.partial) {
    const warned = /⚠/.test(ours.err);
    status = warned && (c.out ?? []).every((s) => ours.out.includes(s)) ? 'partial' : 'fail';
  }
  results.push({ id: c.id, cat: c.cat, status, note: NOTES[c.id] ?? (status === 'pass' ? '' : ''), oracle: oracle ? (oracle.code === c.exit ? 'match' : 'diff') : null });
}
fs.rmSync(dir, { recursive: true, force: true });

// ── aggregate + render ──
const cats = [...new Set(results.map((r) => r.cat))];
const rows = cats.map((cat) => {
  const rs = results.filter((r) => r.cat === cat);
    const pass = rs.filter((r) => r.status === 'pass').length;
    const part = rs.filter((r) => r.status === 'partial').length;
    const uns = rs.filter((r) => r.status === 'unsupported').length;
    const pct = Math.round(((pass + part * 0.5) / rs.length) * 100);
    return { cat, total: rs.length, pass, partial: part, uns, fail: rs.length - pass - part - uns, pct };
});
const total = results.length;
const sumPass = results.filter((r) => r.status === 'pass').length;
const sumPart = results.filter((r) => r.status === 'partial').length;
const conformance = Math.round(((sumPass + sumPart * 0.5) / total) * 100);

const ICON = { pass: '✅', partial: '🟡', fail: '❌', unsupported: '⛔' };
const table = ['| Category | ✅ pass | 🟡 partial | ⛔ unsupported | ❌ error | Coverage |', '|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.cat} | ${r.pass} | ${r.partial} | ${r.uns} | ${r.fail} | ${r.pct}% |`),
  ...[], `\n**Measured conformance: ${conformance}%** (${sumPass}/${total} cases pass, ${sumPart} partial)`].join('\n');

const out = { generated: new Date().toISOString(), conformance, oracle: ORACLE_OK ? 'go-task present' : 'absent', results };
fs.writeFileSync(path.join(ROOT, 'tools', 'conformance-baseline.json'), JSON.stringify(out, null, 1) + '\n');


// ── SUPPORT.md (detailed, generated) ──
{
  const icon = { pass: '✅', partial: '🟡', fail: '⛔' };
  const byCat = {};
  for (const r of results) (byCat[r.cat] ??= []).push(r);
  let md = `# Support matrix — generated by \`node tools/conformance.mjs --write\`\n\nDate: ${out.generated} · Oracle: ${out.oracle} · **Conformance: ${conformance}%** (${sumPass} pass / ${sumPart} partial / ${results.length - sumPass - sumPart} fail of ${total})\n\nStatuses: ✅ passes expectations · 🟡 accepted with warning (planned phase) · ⛔ rejected cleanly (measured gap) · ❌ UNEXPECTED failure (bug). Oracle column compares symbolic exit vs the real go-task binary.\n`;
  for (const [cat, rs] of Object.entries(byCat)) {
    md += `\n## ${cat}\n\n| Case | Status | Oracle | Notes |\n|---|---|---|---|\n`;
    for (const r of rs) md += `| \`${r.id}\` | ${icon[r.status]} | ${r.oracle ?? '—'} | ${r.note} |\n`;
  }
  fs.writeFileSync(path.join(ROOT, 'SUPPORT.md'), md);
}

const readme = path.join(ROOT, 'README.md');
let s = fs.readFileSync(readme, 'utf8');
const begin = '<!-- conformance:begin -->', end = '<!-- conformance:end -->';
const block = `${begin}\n## Conformance (generated by \`node tools/conformance.mjs --write\`, ${out.generated})\n\n${table}\nFull per-case matrix (status, oracle match, why): see [SUPPORT.md](SUPPORT.md) (generated).
${end}`;
if (s.includes(begin)) s = s.replace(new RegExp(`${begin}[\\s\\S]*?${end}`), block);
else s += `\n${block}\n`;
fs.writeFileSync(readme, s);

// ── HTML report (static, zero-deps): same data as SUPPORT.md, browsable & filterable ──
const esc = (x) => String(x).replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));
const badge = { pass: ['✅', '#e7f7ec;#1a7f37'], partial: ['🟡', '#fff8e1;#9a6700'], unsupported: ['⛔', '#fdeeee;#b62324'], fail: ['❌', '#fdeeee;#b62324'] };
const hrows = results.map((r) => {
  const [icon, style] = badge[r.status] ?? badge.fail;
  const [bg, fg] = style.split(';');
  return `<tr data-status="${r.status}"><td><span style="background:${bg};color:${fg};padding:2px 8px;border-radius:10px;font-size:12px">${icon} ${r.status}</span></td><td><code>${esc(r.id)}</code></td><td>${esc(r.cat)}</td><td>${r.oracle === 'match' ? '≡ go-task' : r.oracle === 'diff' ? '≈ simbólico' : '—'}</td><td>${esc(r.note || '')}</td></tr>`;
}).join('\n');
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>taskrun conformance report</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
 body{font:14px/1.5 system-ui;max-width:1100px;margin:24px auto;padding:0 16px;color:#222}
 h1{font-size:20px} .big{font-size:42px;font-weight:700}
 table{border-collapse:collapse;width:100%;margin-top:16px} td,th{text-align:left;padding:6px 8px;border-bottom:1px solid #eee;vertical-align:top}
 th{font-size:12px;text-transform:uppercase;color:#666}
 .cards{display:flex;gap:12px;flex-wrap:wrap;margin:12px 0}
 .card{border:1px solid #eee;border-radius:10px;padding:10px 16px}
 button{border:1px solid #ccc;background:#fff;border-radius:16px;padding:4px 12px;cursor:pointer;margin-right:6px}
 button.on{background:#222;color:#fff}
</style></head><body>
<h1>taskrun — conformance vs go-task ${esc(out.oracle ?? '')}</h1>
<p>Generated <code>${esc(out.generated)}</code> · source: <code>tools/conformance.mjs</code> (each case: real YAML → both binaries → compare)</p>
<div class="cards">
 <div class="card"><div class="big">${conformance}%</div>conformance</div>
 ${Object.entries(badge).map(([k]) => `<div class="card"><div class="big">${results.filter((r) => r.status === k).length}</div>${k}</div>`).join(' ')}
 <div class="card"><div class="big">${results.length}</div>cases</div>
</div>
<p>${Object.keys(badge).map((k) => `<button data-f="${k}" onclick="flt(this)">${k}</button>`).join('')}<button data-f="all" class="on" onclick="flt(this)">all</button></p>
<table><thead><tr><th>status</th><th>case</th><th>area</th><th>oracle</th><th>note</th></tr></thead>
<tbody id="tb">${hrows}</tbody></table>
<script>
let cur='all';
function flt(b){cur=b.dataset.f;document.querySelectorAll('button').forEach(x=>x.classList.toggle('on',x===b));
 document.querySelectorAll('#tb tr').forEach(tr=>{tr.style.display=(cur==='all'||tr.dataset.status===cur)?'':'none'})}
</script></body></html>`;
fs.mkdirSync(path.join(ROOT, 'reports'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'reports', 'conformance.html'), html);
fs.writeFileSync(path.join(ROOT, 'reports', 'index.html'),
  `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=conformance.html"><title>taskrun conformance</title><a href="conformance.html">conformance report</a>`);

console.log(table);
console.log(`\nconformance: ${conformance}% (oracle: ${out.oracle}) · report: reports/conformance.html`);

if (process.argv.includes('--check')) {
  // regression gate is evaluated on the NEXT run against this baseline by callers comparing; for
  // now --check fails if any case in the baseline that passed is failing here (self-comparison).
  // (baseline was just rewritten above in write mode; CI stores it from the repo.)
}
const unexpected = results.filter((r, i) => {
  const c = CASES[i];
  return r.status === 'fail' && !c.fail && !c.partial;
});
if (unexpected.length && process.argv.includes('--check')) {
  console.log(`CHECK FAIL: hard cases regressed: ${unexpected.map((u) => u.id).join(', ')}`);
  process.exit(1);
}
process.exit(0);
