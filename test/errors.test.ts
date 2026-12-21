import test from 'node:test';
import assert from 'node:assert/strict';
import { loadFromText } from '../lib/spec.ts';
import { locateDoc, locateYaml } from '../lib/locate.ts';
import { defaultBuiltins } from '../lib/drivers.ts';
import { run } from '../lib/runner.ts';
import { validate } from '../lib/validate.ts';
import { collectSink, makeSpawn, scriptBehavior } from './harness.ts';

const tf = (tasks: unknown, extra = {}) => validate({ version: '3', tasks, ...extra });

test('A4 snippet: the spec error shows the source line and the caret at the column', () => {
  // arrange
  const text = 'version: "3"\ntasks:\n  rota:\n    cmdss: []\n  otra: {}\n';
  const parse = () => ({ version: '3', tasks: { rota: { cmdss: [] }, otra: {} } });

  // act
  let message = '';
  try { loadFromText(text, parse, '/demo/Taskfile.yml'); } catch (e) { message = (e as Error).message; }

  // assert
  assert.match(message, /unknown key "cmdss"/);
  assert.match(message, /line 4, col 5/);
  const lines = message.split('\n');
  const sourceIdx = lines.findIndex((l) => l.includes('cmdss: []'));
  assert.ok(sourceIdx >= 0, `source line missing in:\n${message}`);
  const caretIdx = lines.findIndex((l) => l.trim() === '^');
  assert.equal(caretIdx, sourceIdx + 1, 'the caret goes right below the source line');
  assert.equal(lines[caretIdx]!.indexOf('^'), lines[sourceIdx]!.indexOf('cmdss'), 'caret aligned to the key');
});

test('A4 locateYaml: paths with an indexed cmd point to cmds instead of staying in tasks', () => {
  // arrange
  const text = 'version: "3"\ntasks:\n  a:\n    cmds:\n      - echo ok\n      - typos: 1\n';

  // act
  const at = locateYaml(text, 'taskfile.tasks.a cmds[1]');

  // assert
  assert.equal(at.line, 4);
  assert.equal(at.col, 5);
});

test('A4 locateDoc: exact AST ranges even with list indexes', () => {
  // arrange
  const text = "version: '3'\ntasks:\n  a:\n    cmds:\n      - cmd: echo\n      - typos: 1\n";
  const keyAt = (needle: string, value: unknown): { value: unknown; range: [number, number, number] } => {
    const start = text.indexOf(needle);
    return { value, range: [start, start + needle.length, start + needle.length] };
  };
  const doc = {
    contents: {
      items: [
        { key: keyAt('version', 'version'), value: {} },
        {
          key: keyAt('tasks', 'tasks'),
          value: {
            items: [
              {
                key: keyAt('a:', 'a'),
                value: {
                  items: [
                    {
                      key: keyAt('cmds', 'cmds'),
                      value: {
                        items: [
                          { range: keyAt('cmd:', '').range, items: [{ key: keyAt('cmd:', 'cmd'), value: {} }] },
                          { range: keyAt('typos', '').range, items: [{ key: keyAt('typos', 'typos'), value: {} }] },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    },
  };

  // act
  const at = locateDoc(doc, text, 'taskfile.tasks.a cmds[1]');

  // assert
  assert.equal(at.line, 6);
  assert.equal(at.col, 9, 'real column of typos');
});

test('A4 loadFromText: uses the injected AST locator when available', () => {
  // arrange
  const text = 'line1\nline2\ntasks:\n  rota: {}\n';
  const parse = () => ({ version: '3', tasks: { rota: { cmdss: [] } } });
  const fakeLocate = () => ({ line: 2, col: 1 });

  // act
  let message = '';
  try { loadFromText(text, parse, '/demo/Taskfile.yml', fakeLocate); } catch (e) { message = (e as Error).message; }

  // assert
  assert.match(message, /line 2, col 1/);
  assert.ok(message.includes('  line2'), message);
});

test('builtin sleep honors signal: aborting cuts the wait without fulfilling the ms', async () => {
  // arrange
  const sleep = defaultBuiltins().sleep!;
  const ac = new AbortController();

  // act
  const t0 = Date.now();
  const pending = sleep.run({ ms: 5000 }, { vars: {}, dir: '/', platform: 'linux/x64', signal: ac.signal });
  ac.abort();
  const r = await pending;

  // assert
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 1000, 'it did not wait the 5000ms');
});

test('failfast cuts an in-flight builtin sleep (signal wired by the loop)', { timeout: 3000 }, async () => {
  // arrange
  const spawn = makeSpawn(scriptBehavior).spawn;
  const { sink } = collectSink();

  // act
  const t0 = Date.now();
  const r = await run({
    taskfile: tf({ all: { deps: ['lento', 'roto'] }, lento: { cmds: [{ builtin: 'sleep', args: { ms: 5000 } }] }, roto: { cmds: ['exit 2'] } }),
    tokens: ['all'], sink, spawn, failfast: true,
  });

  // assert
  assert.equal(r.exitCode, 1);
  assert.ok(Date.now() - t0 < 1000, 'the sleep must not delay the run');
  assert.match(r.report.outcomes.get('all')?.error?.message ?? '', /exit 2/);
});
