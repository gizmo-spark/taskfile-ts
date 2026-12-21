/** Harness de tests: SpawnFn falso con delays/códigos/out controlados y contadores de solapamiento. */
import type { Sink, SpawnFn } from '../lib/types.ts';

export type Behavior = { code?: number; delay?: number; out?: string; err?: string };

export type FakeState = {
  calls: string[];
  active: number;
  maxActive: number;
  killCount: number;
};

export function makeSpawn(behaviors: (script: string) => Behavior | undefined): { spawn: SpawnFn; state: FakeState } {
  const state: FakeState = { calls: [], active: 0, maxActive: 0, killCount: 0 };
  const spawn: SpawnFn = (file, args, opts) => {
    const script = String(args[args.length - 1] ?? '');
    state.calls.push(script);
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    let resolveDone: (r: { code: number | null; signal: string | null }) => void = () => {};
    const done = new Promise<{ code: number | null; signal: string | null }>((r) => { resolveDone = r; });
    const b = behaviors(script) ?? {};
    const timer = setTimeout(() => {
      state.active--;
      if (b.out) opts.onStdout?.(b.out);
      if (b.err) opts.onStderr?.(b.err);
      resolveDone({ code: b.code ?? 0, signal: null });
    }, b.delay ?? 0);
    const die = () => { state.killCount++; clearTimeout(timer); state.active--; resolveDone({ code: null, signal: 'SIGKILL' }); };
    if (opts.signal) { if (opts.signal.aborted) die(); else opts.signal.addEventListener('abort', die, { once: true }); }
    const kill = () => die();
    return { done, kill };
  };
  return { spawn, state };
}

/** mini-interprete de los cmds de los fixtures: echo / sleep / exit */
export function scriptBehavior(script: string): Behavior | undefined {
  const echo = /^echo\s+(.*)$/.exec(script);
  if (echo) return { out: (echo[1] ?? '').replace(/^["']|["']$/g, '') + '\n' };
  const sleep = /^sleep\s+([\d.]+)$/.exec(script);
  if (sleep) return { delay: Math.round(Number(sleep[1]) * 1000) };
  const exit = /^exit\s+(\d+)$/.exec(script);
  if (exit) return { code: Number(exit[1]) };
  return undefined;
}

export function collectSink(): { sink: Sink; lines: string[] } {
  const lines: string[] = [];
  return { sink: { line: (task, stream, text) => lines.push(`${task}|${stream}|${text}`) }, lines };
}

export type BarrierControl = {
  spawn: SpawnFn;
  state: FakeState;
  /** resolves once at least n spawns were invoked (after acquiring their lease) */
  started: (n: number) => Promise<void>;
  /** complete the first in-flight call of `script` with exit code (default 0) */
  release: (script: string, code?: number) => boolean;
  /** reject the `done` promise of the first in-flight call of `script` (driver rejection) */
  fail: (script: string, message?: string) => boolean;
};

/** Fake spawn con BARRERAS (sin sleeps): cada invocación queda en vuelo hasta release/fail explícito. */
export function makeBarrierSpawn(): BarrierControl {
  const state: FakeState = { calls: [], active: 0, maxActive: 0, killCount: 0 };
  type Pending = {
    script: string;
    done: boolean;
    resolve: (r: { code: number | null; signal: string | null }) => void;
    reject: (e: Error) => void;
  };
  const inFlight: Pending[] = [];
  const waiters: Array<{ n: number; resolve: () => void }> = [];

  const notify = (): void => {
    for (const w of [...waiters]) {
      if (state.calls.length >= w.n) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve();
      }
    }
  };

  const spawn: SpawnFn = (_file, args, opts) => {
    const script = String(args[args.length - 1] ?? '');
    state.calls.push(script);
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);

    let resolveDone: (r: { code: number | null; signal: string | null }) => void = () => {};
    let rejectDone: (e: Error) => void = () => {};
    const done = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const entry: Pending = {
      script,
      done: false,
      resolve: (r) => { if (entry.done) return; entry.done = true; state.active--; resolveDone(r); },
      reject: (e) => { if (entry.done) return; entry.done = true; state.active--; rejectDone(e); },
    };
    inFlight.push(entry);

    const die = (): void => { state.killCount++; entry.resolve({ code: null, signal: 'SIGKILL' }); };
    if (opts.signal) {
      if (opts.signal.aborted) die();
      else opts.signal.addEventListener('abort', die, { once: true });
    }
    notify();
    return { done, kill: die };
  };

  return {
    spawn,
    state,
    started: (n) => (state.calls.length >= n ? Promise.resolve() : new Promise<void>((resolve) => { waiters.push({ n, resolve }); })),
    release: (script, code = 0) => {
      const e = inFlight.find((p) => p.script === script && !p.done);
      if (!e) return false;
      e.resolve({ code, signal: null });
      return true;
    },
    fail: (script, message = 'driver rejected') => {
      const e = inFlight.find((p) => p.script === script && !p.done);
      if (!e) return false;
      e.reject(new Error(message));
      return true;
    },
  };
}
