/** Fixtures de la checklist de admisión (research/REVIEW.md §C): barreras puras, sin sleeps ni servicios. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../lib/runner.ts';
import { validate } from '../lib/validate.ts';
import { collectSink, makeBarrierSpawn } from './harness.ts';

const tf = (tasks: unknown, extra = {}) => validate({ version: '3', tasks, ...extra });

test('§C lease N=2: dos en vuelo, el waiter pasa antes que el nuevo solicitante', { timeout: 3000 }, async () => {
  // arrange
  const bar = makeBarrierSpawn();
  const { sink } = collectSink();
  let onNewcomer: () => void = () => {};
  const newcomerAttempted = new Promise<void>((resolve) => { onNewcomer = resolve; });

  // act
  const running = run({
    taskfile: tf({
      all: { deps: ['a', 'b', 'c'] },
      a: { cmds: ['A', { task: 'new' }] },
      b: { cmds: ['B'] },
      c: { cmds: ['C'] },
      new: { cmds: ['NEW'] },
    }),
    tokens: ['all'], sink, spawn: bar.spawn, concurrency: 2,
    trace: (ev) => { if (ev.ev === 'spawn' && ev.label === 'NEW') onNewcomer(); },
  });

  await bar.started(2);
  assert.deepEqual(bar.state.calls, ['A', 'B'], 'N=2: exactamente dos efectos en vuelo');

  // release A → el lease pasa al waiter en cola (C), no se pierde ni se duplica
  bar.release('A');
  await bar.started(3);
  assert.equal(bar.state.calls[2], 'C', 'FIFO: el waiter en cola arranca primero');

  // mientras C corre, la rama de A encola un nuevo solicitante: debe esperar su lease
  await newcomerAttempted;
  assert.equal(bar.state.active, 2, 'el nuevo solicitante no puede exceder N=2');
  assert.ok(!bar.state.calls.includes('NEW'), 'NEW todavía no fue spawneado');

  bar.release('B');
  await bar.started(4);
  assert.equal(bar.state.calls[3], 'NEW', 'al liberarse el siguiente slot arranca NEW');
  bar.release('C');
  bar.release('NEW');

  const r = await running;

  // assert
  assert.equal(r.exitCode, 0);
  assert.equal(bar.state.maxActive, 2, 'maxActive nunca supera el tope');
});

test('§C lease: rechazo del driver tras soltar el lease deja correr al siguiente waiter', { timeout: 3000 }, async () => {
  // arrange
  const bar = makeBarrierSpawn();
  const { sink } = collectSink();

  // act
  const running = run({
    taskfile: tf({ all: { deps: ['boom', 'ok'] }, boom: { cmds: ['BOOM'] }, ok: { cmds: ['OK'] } }),
    tokens: ['all'], sink, spawn: bar.spawn, concurrency: 1,
  });
  await bar.started(1);
  assert.deepEqual(bar.state.calls, ['BOOM']);
  assert.equal(bar.fail('BOOM', 'driver crashed'), true, 'BOOM rechaza su done');
  await bar.started(2);
  bar.release('OK');
  const r = await running;

  // assert
  assert.equal(r.exitCode, 1);
  assert.equal(bar.state.maxActive, 1);
  assert.match(r.report.outcomes.get('all')?.error?.message ?? '', /driver crashed/);
  assert.ok(bar.state.calls.includes('OK'), 'el waiter corrió pese al rechazo del anterior');
});

test('§C join con deadline propio: el joiner vence (124) y el dueño sigue', { timeout: 3000 }, async () => {
  // arrange
  const bar = makeBarrierSpawn();
  const { sink } = collectSink();
  const frameTask = new Map<number, string>();
  let onJoinerFailed: () => void = () => {};
  const joinerFailed = new Promise<void>((resolve) => { onJoinerFailed = resolve; });

  // act
  const running = run({
    taskfile: tf({
      holder: { cmds: [{ task: 'shared' }] },
      joiner: { cmds: ['GATE', { task: 'shared', timeout: '20ms' }] },
      shared: { run: 'once', cmds: ['WORK'] },
    }),
    tokens: ['holder', 'joiner'], sink, spawn: bar.spawn, parallel: true,
    trace: (ev) => {
      if (ev.ev === 'frame') frameTask.set(ev.id, ev.task);
      if (ev.ev === 'finish' && frameTask.get(ev.frame) === 'joiner' && ev.status === 'failed') onJoinerFailed();
    },
  });
  await bar.started(2);
  assert.deepEqual([...bar.state.calls].sort(), ['GATE', 'WORK'], 'dueño y joiner arrancan en paralelo');
  bar.release('GATE');
  await joinerFailed;
  assert.equal(bar.state.active, 1, 'solo el dueño (WORK) sigue en vuelo');
  bar.release('WORK');
  const r = await running;

  // assert
  assert.equal(r.report.outcomes.get('holder')?.status, 'done');
  const err = r.report.outcomes.get('joiner')?.error;
  assert.equal(err?.kind, 'timeout');
  assert.equal(err?.exitCode, 124);
  assert.equal(bar.state.calls.filter((c) => c === 'WORK').length, 1, 'run: once: un solo dueño');
  assert.equal(bar.state.killCount, 0, 'el joiner no mata al dueño');
});

test('§C ciclos entre dueños: a(run: once)→b(run: once)→a da error claro', { timeout: 3000 }, async () => {
  // arrange
  const bar = makeBarrierSpawn();
  const { sink } = collectSink();

  // act
  const r = await run({
    taskfile: tf({
      a: { run: 'once', cmds: [{ task: 'b' }] },
      b: { run: 'once', cmds: [{ task: 'a' }] },
    }),
    tokens: ['a'], sink, spawn: bar.spawn,
  });

  // assert
  assert.equal(r.exitCode, 1);
  assert.match(r.report.outcomes.get('a')?.error?.message ?? '', /ciclo de espera/);
});

test('§C tandas A/B/C: el fallo de B no bloquea a C (descendiente de A)', { timeout: 3000 }, async () => {
  // arrange — parallel(seq(A,C),B): caracteriza el IR actual; C arranca al asentar A sin esperar B
  // (la "tanda completa" con publish en orden es el nodo futuro de REVIEW §B.3), pero el aislamiento
  // de descendientes ya vale: B falla y C corre igual.
  const bar = makeBarrierSpawn();
  const { sink } = collectSink();

  // act
  const running = run({
    taskfile: tf({
      all: { deps: ['branchA', 'branchB'] },
      branchA: { cmds: ['A', { task: 'C' }] },
      branchB: { cmds: ['B'] },
      C: { cmds: ['C'] },
    }),
    tokens: ['all'], sink, spawn: bar.spawn,
  });
  await bar.started(2);
  bar.release('A');
  await bar.started(3);
  assert.equal(bar.state.calls[2], 'C', 'C es descendiente solo de A');
  bar.release('B', 2);
  bar.release('C');
  const r = await running;

  // assert
  assert.equal(r.exitCode, 1);
  const msg = r.report.outcomes.get('all')?.error?.message ?? '';
  assert.match(msg, /branchB:.*exit 2/);
  assert.ok(!/\bC:/.test(msg), `C no debe aparecer como fallo: ${msg}`);
  assert.equal(bar.state.calls.filter((c) => c === 'C').length, 1, 'C corrió pese al fallo de B');
});

test('§C tandas A/B/C: si A falla, C se bloquea y B termina', { timeout: 3000 }, async () => {
  // arrange
  const bar = makeBarrierSpawn();
  const { sink } = collectSink();

  // act
  const running = run({
    taskfile: tf({
      all: { deps: ['branchA', 'branchB'] },
      branchA: { cmds: ['A', { task: 'C' }] },
      branchB: { cmds: ['B'] },
      C: { cmds: ['C'] },
    }),
    tokens: ['all'], sink, spawn: bar.spawn,
  });
  await bar.started(2);
  bar.release('A', 1);
  bar.release('B');
  const r = await running;

  // assert
  assert.equal(r.exitCode, 1);
  assert.match(r.report.outcomes.get('all')?.error?.message ?? '', /branchA:.*exit 1/);
  assert.ok(!bar.state.calls.includes('C'), 'C (descendiente de A) queda bloqueada');
  assert.ok(bar.state.calls.includes('B'), 'B (hermana no descendiente) corre igual');
});
