/**
 * Drivers (ESPECIFICACION C/§4): the only point with effects. `args` opaque to the core.
 * The scheduler only knows `Step.driver` + registry + errors with `kind`.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import type { Driver, DriverCtx, SpawnFn, Step, StepResult } from './types.ts';
import { render } from './template.ts';

// ── registry ─────────────────────────────────────────────────────────────────

/** createDriverRegistry: public seam of this layer (see module header for the why) */

/** createDriverRegistry: public seam of this layer (see module header for the why) */
export function createDriverRegistry(drivers: Record<string, Driver>): {
  get: (name: string) => Driver;
  names: () => string[];
} {
  return {
    get: (name) => {
      const d = drivers[name];
      if (!d) throw new Error(`unknown driver "${name}" (registered: ${Object.keys(drivers).join(', ')})`);
      return d;
    },
    names: () => Object.keys(drivers),
  };
}

// ── shell: bash -e -c (DECIDED in §J/2; fallback sh) — INJECTABLE spawn ─────

let cachedShell: string | null = null;
function detectShell(): string {
  if (cachedShell) return cachedShell;
  cachedShell = process.env['TASKRUNNER_SHELL'] ?? (() => {
    try { nodeSpawn('bash', ['-c', 'true']).kill(); return 'bash'; } catch { return 'sh'; }
  })();
  return cachedShell;
}

export const defaultSpawn: SpawnFn = (file, args, opts) => {
  let child;
  try {
    child = nodeSpawn(file, [...args], { cwd: opts.cwd, env: opts.env, signal: opts.signal, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return { done: Promise.resolve({ code: null, signal: null, error: e as Error }), kill: () => {} };
  }
  child.stdout?.on('data', (d: Buffer) => opts.onStdout?.(d.toString('utf8')));
  child.stderr?.on('data', (d: Buffer) => opts.onStderr?.(d.toString('utf8')));
  const done = new Promise<{ code: number | null; signal: string | null; error?: Error }>((resolve) => {
    child.on('error', (e: Error) => resolve({ code: null, signal: null, error: e }));
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  return { done, kill: () => { try { child.kill('SIGKILL'); } catch { /* already dead */ } } };
};

export const shellDriver: Driver = {
  describe: (step) => String((step.args as { cmd?: string }).cmd ?? ''),
  run: async (step, ctx) => {
    const args = step.args as { cmd?: string };
    if (typeof args.cmd !== 'string') return { ok: false, kind: 'engine', exitCode: -1, message: 'shell: missing cmd' };
    const spawn = ctx.spawn ?? defaultSpawn;
    const shell = detectShell();
    // Task semantics: the taskfile/task/step env does NOT overwrite keys already present in the environment (DIF #10)
    const env = { ...process.env } as import('./platform.ts').ProcEnv;
    for (const [k, v] of Object.entries(ctx.env ?? {})) if (!(k in env)) env[k] = v;
    const child = spawn(shell, ['-e', '-c', args.cmd], {
      cwd: ctx.dir,
      env,
      signal: ctx.signal,
      onStdout: (c) => ctx.out?.('out', c),
      onStderr: (c) => ctx.out?.('err', c),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    if (step.timeout) {
      timer = setTimeout(() => { timedOut = true; child.kill(); }, step.timeout);
    }
    const res = await child.done;
    if (timer) clearTimeout(timer);
    if (res.error && !timedOut) return { ok: false, kind: 'engine', exitCode: -1, message: res.error.message };
    if (timedOut) return { ok: false, kind: 'timeout', exitCode: 124, message: `timeout after ${step.timeout} ms` };
    const code = res.code ?? (res.signal ? 130 : 0);
    return code === 0 ? { ok: true } : { ok: false, kind: 'exit', exitCode: code, message: `exit ${code}` };
  },
};

// ── builtin: portable JS table (our superset; Task has no builtins) ────────

const ok = (): StepResult => ({ ok: true });
const fail = (message: string): StepResult => ({ ok: false, kind: 'engine', exitCode: -1, message });

export const defaultBuiltins = (): import('./types.ts').BuiltinTable => ({
  echo: {
    doc: 'Prints a message (no shell). args: { message: string }',
    run: async (args, ctx) => {
      const message = render(String(args['message'] ?? ''), ctx.vars);
      ctx.out?.('out', message + '\n');
      return ok();
    },
  },
  sleep: {
    doc: 'Waits N ms (useful in wait recipes). args: { ms: number }',
    run: async (args, ctx) => {
      const ms = Number(args['ms']);
      if (!Number.isFinite(ms) || ms < 0) return fail('sleep: invalid ms');
      const signal = ctx.signal;
      if (!signal) { await new Promise((r) => setTimeout(r, ms)); return ok(); }
      if (signal.aborted) return { ok: false, kind: 'engine', exitCode: 130, message: 'canceled' };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const completed = await new Promise<boolean>((resolve) => {
        const onAbort = (): void => { if (timer) clearTimeout(timer); resolve(false); };
        timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(true); }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return completed ? ok() : { ok: false, kind: 'engine', exitCode: 130, message: 'canceled' };
    },
  },
  write: {
    doc: 'Writes a file with mkdir-p (equivalent to `mkdir -p && cat >f`). args: { path, content }',
    run: async (args, ctx) => {
      const fsx = ctx.fs;
      if (!fsx) return fail('write: fs not injected into the driver');
      const relPath = render(String(args['path'] ?? ''), ctx.vars);
      const content = render(String(args['content'] ?? ''), ctx.vars);
      if (!relPath) return fail('write: missing path');
      const full = (relPath.startsWith('/') ? relPath : `${ctx.dir}/${relPath}`).replace(/\/{2,}/g, '/');
      await fsx.promises.mkdir(full.slice(0, full.lastIndexOf('/')) || '/', { recursive: true });
      await fsx.promises.writeFile(full, content);
      return ok();
    },
  },
});

/** builtinDriver: public seam of this layer (see module header for the why) */

/** builtinDriver: public seam of this layer (see module header for the why) */
export function builtinDriver(builtins: import('./types.ts').BuiltinTable): Driver {
  return {
    describe: (step) => {
      const a = step.args as { builtin?: string; args?: Record<string, unknown> };
      return `!${a.builtin} ${JSON.stringify(a.args ?? {})}`;
    },
    run: async (step, ctx) => {
      const a = step.args as { builtin?: string; args?: Record<string, unknown> };
      const b = builtins[a.builtin ?? ''];
      if (!b) return { ok: false, kind: 'engine', exitCode: -1, message: `unknown builtin "${a.builtin}" (task builtins lists the available ones)` };
      try {
        return await b.run(a.args ?? {}, ctx);
      } catch (e) {
        return { ok: false, kind: 'engine', exitCode: -1, message: `builtin "${a.builtin}": ${(e as Error).message}` };
      }
    },
  };
}

// task-ref is NOT a driver in the v4 core: it is a control node (lib/interpreter/nodes.ts → call/join).
// Drivers are only EFFECTS: shell and builtin.
