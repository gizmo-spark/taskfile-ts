import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { render } from '../lib/template.ts';
import { parseDotenv } from '../lib/dotenv.ts';
import { expandIncludes } from '../lib/includes.ts';
import { validate } from '../lib/validate.ts';

test('template: default de sprig-lite (primer valor lleno gana)', () => {
  assert.equal(render('{{.N | default "20"}}', {}), '20');
  assert.equal(render('{{.N | default "20"}}', { N: '5' }), '5');
  assert.equal(render('{{.filter | default .f | default ""}}', { f: 'db' }), 'db');
  assert.equal(render('{{.filter | default .f | default ""}}', {}), '');
});

test('template: if / if not / if-else con dot-path', () => {
  assert.equal(render('{{if .ENV}}--env "{{.ENV}}"{{end}}', { ENV: 'dev' }), '--env "dev"');
  assert.equal(render('{{if .ENV}}X{{end}}', {}), '');
  assert.equal(render('{{if not .ENV}}sin env{{end}}', {}), 'sin env');
  assert.equal(render('{{if .ENV}}SI{{else}}NO{{end}}', {}), 'NO');
  assert.equal(render('{{if .ENV}}SI{{else}}NO{{end}}', { ENV: 'x' }), 'SI');
});

test('template: expresión no portada da error claro', () => {
  assert.throws(() => render('{{upper .X}}', { X: 'a' }), /no portada/);
});

test('dotenv: parse con export/comillas/comentarios', () => {
  const p = parseDotenv('# comentario\nA=1\nexport B="dos tres"\nC=\'cuatro\'\nskip me\nD=\n');
  assert.deepEqual(p, { A: '1', B: 'dos tres', C: 'cuatro', D: '' });
});

test('includes: namespaces por reescritura + alias ns:default + excludes de refs', () => {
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
  assert.equal(merged.tasks['ns:hijo']?.deps?.[0], 'ns:default', 'refs internas reescritas (string dep queda string)');
  assert.equal(merged.tasks['ns:hijo']?.cmds?.[0]?.task, 'ns:default');
  assert.equal(merged.tasks['ns:hijo']?.cmds?.[1]?.task, 'abs:otro', '":abs" escapa el namespace');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('includes: optional:true tolera archivo ausente; requerido da error', () => {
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
  ), /no existe/);
});

test('validate: nombres con ":" (namespaces) y aliases de task ahora OK', () => {
  const tf = validate({ version: '3', tasks: { 'ns:t': { aliases: ['nt'], cmds: ['echo x'] } } });
  assert.ok(tf.tasks['ns:t']);
  assert.ok(tf.tasks.nt, 'alias-task generado');
});

test('validate: dotenv como lista se acepta; default en raíz mergea a tasks', () => {
  const tf = validate({ version: '3', dotenv: ['~/.env'], default: { cmds: ['echo d'] }, tasks: {} });
  assert.deepEqual(tf.dotenv, ['~/.env']);
  assert.ok(tf.tasks.default, 'default de raíz levantado como task');
});
