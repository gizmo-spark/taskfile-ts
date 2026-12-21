import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lintProject } from '../lib/lint.ts';
import { parse } from 'yaml';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lint-'));
}

test('lint: text_forbidden + import_forbidden + required_paths on a fixture project', () => {
  // arrange
  const root = tmp();
  const recipes = tmp();
  fs.mkdirSync(`${root}/lib`, { recursive: true });
  fs.mkdirSync(`${recipes}/rules`, { recursive: true });
  fs.mkdirSync(`${recipes}/profiles`, { recursive: true });
  fs.writeFileSync(`${root}/lib/engine.ts`, 'import x from "node:http";\nconsole.log(1);\n');
  fs.writeFileSync(`${recipes}/rules/r.yaml`, [
    'rules:',
    '  - id: no-console',
    '    type: text_forbidden',
    "    scope: ['lib/*.ts', 'lib/**/*.ts']",
    "    pattern: 'console\\.'",
    '    severity: error',
    '    message: no console',
    '  - id: no-net',
    '    type: import_forbidden',
    "    scope: ['lib/*.ts']",
    '    imports:',
    "      - 'node:http'",
    '    severity: error',
    '    message: no net {import}',
    '  - id: layout',
    '    type: required_paths',
    '    paths: [lib, docs]',
    '    severity: warn',
    '    message: missing {path}',
  ].join('\n'));
  fs.writeFileSync(`${recipes}/profiles/p.yaml`, 'id: p1\nlanguage: typescript\nextensions: [".ts"]\nrules: [no-console, no-net, layout]\n');

  // act
  const res = lintProject(root, { profileId: 'p1', recipesDir: recipes, parse });

  // assert
  assert.equal(res.status, 'fail');
  assert.ok(res.violations.some((v) => v.code === 'no-console' && v.file === 'lib/engine.ts' && v.line === 2));
  assert.ok(res.violations.some((v) => v.code === 'no-net' && v.message.includes('node:http')));
  assert.ok(res.violations.some((v) => v.code === 'layout' && v.severity === 'warn' && v.message.includes('docs')));

  // clean project passes
  fs.rmSync(`${root}/lib/engine.ts`);
  fs.mkdirSync(`${root}/lib`, { recursive: true });
  fs.writeFileSync(`${root}/lib/engine.ts`, 'export const a = 1;\n');
  fs.mkdirSync(`${root}/docs`);
  const clean = lintProject(root, { profileId: 'p1', recipesDir: recipes, parse });
  assert.equal(clean.status, 'ok');

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(recipes, { recursive: true, force: true });
});

test('lint: unknown profile lists available ones', () => {
  const recipes = tmp();
  fs.mkdirSync(`${recipes}/profiles`, { recursive: true });
  fs.writeFileSync(`${recipes}/profiles/p.yaml`, 'id: solo\n');
  assert.throws(() => lintProject(tmp(), { profileId: 'nope', recipesDir: recipes, parse }), /available: solo/);
  fs.rmSync(recipes, { recursive: true, force: true });
});
