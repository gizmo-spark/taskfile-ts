import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { render } from '../lib/template.ts';
import { parseDotenv } from '../lib/dotenv.ts';
import { expandIncludes } from '../lib/includes.ts';
import { validate } from '../lib/validate.ts';

test('template: sprig-lite default (first filled value wins)', () => {
  assert.equal(render('{{.N | default "20"}}', {}), '20');
  assert.equal(render('{{.N | default "20"}}', { N: '5' }), '5');
  assert.equal(render('{{.filter | default .f | default ""}}', { f: 'db' }), 'db');
  assert.equal(render('{{.filter | default .f | default ""}}', {}), '');
});

test('template: if / if not / if-else with dot-path', () => {
  assert.equal(render('{{if .ENV}}--env "{{.ENV}}"{{end}}', { ENV: 'dev' }), '--env "dev"');
  assert.equal(render('{{if .ENV}}X{{end}}', {}), '');
  assert.equal(render('{{if not .ENV}}no env{{end}}', {}), 'no env');
  assert.equal(render('{{if .ENV}}SI{{else}}NO{{end}}', {}), 'NO');
  assert.equal(render('{{if .ENV}}SI{{else}}NO{{end}}', { ENV: 'x' }), 'SI');
});

test('template: not-ported expression gives a clear error', () => {
  assert.throws(() => render('{{upper .X}}', { X: 'a' }), /not ported/);
});

test('dotenv: parse with export/quotes/comments', () => {
  const p = parseDotenv('# comment\nA=1\nexport B="two three"\nC=\'four\'\nskip me\nD=\n');
  assert.deepEqual(p, { A: '1', B: 'two three', C: 'four', D: '' });
});

test('includes: namespaces by rewrite + alias ns:default + ref exclusions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskrunner-inc-'));
  fs.writeFileSync(path.join(dir, 'child.yml'), JSON.stringify({
    version: '3',
    tasks: { default: { cmds: ['echo hola'] }, hijo: { deps: ['default'], cmds: [{ task: 'default' }, { task: ':abs:otro' }] } },
  }));
  const merged = expandIncludes(
    { version: '3', includes: { ns: { taskfile: 'child.yml', aliases: ['n'] } }, tasks: {} },
    { parseYaml: (t) => JSON.parse(t) },
    dir,
  ) as { tasks: Record<string, { cmds?: { task?: string }[]; deps?: unknown[] }> };
  assert.ok(merged.tasks['ns:default']);
  assert.ok(merged.tasks['ns'], 'alias ns → ns:default');
  assert.ok(merged.tasks['n'], 'aliases[]');
  assert.equal(merged.tasks['ns:hijo']?.deps?.[0], 'ns:default', 'internal refs rewritten (string dep stays string)');
  assert.equal(merged.tasks['ns:hijo']?.cmds?.[0]?.task, 'ns:default');
  assert.equal(merged.tasks['ns:hijo']?.cmds?.[1]?.task, 'abs:otro', '":abs" escapes the namespace');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('includes: optional:true tolerates a missing file; required errors', () => {
  const merged = expandIncludes(
    { version: '3', includes: { fantasma: { taskfile: '/no/existe.yml', optional: true } }, tasks: {} },
    { parseYaml: (t) => JSON.parse(t) },
    '/tmp',
  );
  assert.deepEqual((merged as { tasks: unknown }).tasks, {});
  assert.throws(() => expandIncludes(
    { version: '3', includes: { fantasma: { taskfile: '/no/existe.yml' } }, tasks: {} },
    { parseYaml: (t) => JSON.parse(t) },
    '/tmp',
  ), /does not exist/);
});

test('validate: names with ":" (namespaces) and task aliases now OK', () => {
  const tf = validate({ version: '3', tasks: { 'ns:t': { aliases: ['nt'], cmds: ['echo x'] } } });
  assert.ok(tf.tasks['ns:t']);
  assert.ok(tf.tasks.nt, 'alias-task generated');
});

test('validate: dotenv as a list is accepted; default at the root merges into tasks', () => {
  const tf = validate({ version: '3', dotenv: ['~/.env'], default: { cmds: ['echo d'] }, tasks: {} });
  assert.deepEqual(tf.dotenv, ['~/.env']);
  assert.ok(tf.tasks.default, 'root default lifted as a task');
});
