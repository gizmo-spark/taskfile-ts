/** Admission-checklist fixtures (research/REVIEW.md §C): pure barriers, no sleeps nor services. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../lib/runner.ts';
import { validate } from '../lib/validate.ts';
import { collectSink, makeBarrierSpawn } from './harness.ts';

const tf = (tasks: unknown, extra = {}) => validate({ version: '3', tasks, ...extra });

test('§C lease N=2: two in flight, the waiter goes before the new applicant', { timeout: 3000 }, async () => {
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
  assert.deepEqual(bar.state.calls, ['A', 'B'], 'N=2: exactly two effects in flight');

  // release A → the lease passes to the queued waiter (C), it is neither lost nor duplicated
  bar.release('A');
  await bar.started(3);
  assert.equal(bar.state.calls[2], 'C', 'FIFO: the queued waiter starts first');

  // while C runs, A's branch queues a new applicant: it must wait for its lease
  await newcomerAttempted;
  assert.equal(bar.state.active, 2, 'the new applicant cannot exceed N=2');
  assert.ok(!bar.state.calls.includes('NEW'), 'NEW was not spawned yet');

  bar.release('B');
  await bar.started(4);
  assert.equal(bar.state.calls[3], 'NEW', 'when the next slot frees up, NEW starts');
  bar.release('C');
  bar.release('NEW');

  const r = await running;

  // assert
  assert.equal(r.exitCode, 0);
  assert.equal(bar.state.maxActive, 2, 'maxActive never exceeds the cap');
});

test('§C lease: a driver rejection after releasing the lease lets the next waiter run', { timeout: 3000 }, async () => {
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
  assert.equal(bar.fail('BOOM', 'driver crashed'), true, 'BOOM rejects its done');
  await bar.started(2);
  bar.release('OK');
  const r = await running;

  // assert
  assert.equal(r.exitCode, 1);
  assert.equal(bar.state.maxActive, 1);
  assert.match(r.report.outcomes.get('all')?.error?.message ?? '', /driver crashed/);
  assert.ok(bar.state.calls.includes('OK'), 'the waiter ran despite the previous rejection');
});

test('§C join with its own deadline: the joiner expires (124) and the owner continues', { timeout: 3000 }, async () => {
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
  assert.deepEqual([...bar.state.calls].sort(), ['GATE', 'WORK'], 'owner and joiner start in parallel');
  bar.release('GATE');
  await joinerFailed;
  assert.equal(bar.state.active, 1, 'only the owner (WORK) stays in flight');
  bar.release('WORK');
  const r = await running;

  // assert
  assert.equal(r.report.outcomes.get('holder')?.status, 'done');
  const err = r.report.outcomes.get('joiner')?.error;
  assert.equal(err?.kind, 'timeout');
  assert.equal(err?.exitCode, 124);
  assert.equal(bar.state.calls.filter((c) => c === 'WORK').length, 1, 'run: once: a single owner');
  assert.equal(bar.state.killCount, 0, 'the joiner does not kill the owner');
});

test('§C cycles among owners: a(run: once)→b(run: once)→a yields a clear error', { timeout: 3000 }, async () => {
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
  assert.match(r.report.outcomes.get('a')?.error?.message ?? '', /wait cycle/);
});

test("§C batches A/B/C: failure of B does not block C (descendant of A)", { timeout: 3000 }, async () => {
  // arrange — parallel(seq(A,C),B): characterizes the current IR; C starts when A settles without waiting for B
  // (the "full batch" with publish in order is the future node of REVIEW §B.3), but the isolation
  // of descendants already holds: B fails and C runs anyway.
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
  assert.equal(bar.state.calls[2], 'C', 'C is a descendant of A only');
  bar.release('B', 2);
  bar.release('C');
  const r = await running;

  // assert
  assert.equal(r.exitCode, 1);
  const msg = r.report.outcomes.get('all')?.error?.message ?? '';
  assert.match(msg, /branchB:.*exit 2/);
  assert.ok(!/\bC:/.test(msg), `C must not appear as a failure: ${msg}`);
  assert.equal(bar.state.calls.filter((c) => c === 'C').length, 1, 'C ran despite the failure of B');
});

test('§C batches A/B/C: if A fails, C is blocked and B finishes', { timeout: 3000 }, async () => {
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
  assert.ok(!bar.state.calls.includes('C'), 'C (descendant of A) stays blocked');
  assert.ok(bar.state.calls.includes('B'), 'B (non-descendant sibling) runs anyway');
});
