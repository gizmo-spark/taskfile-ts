/**
 * Drivers (ESPECIFICACION C/§4): único punto con efectos. `args` opacos al core.
 * El scheduler solo conoce `Step.driver` + registry + errores con `kind`.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import type { Driver, DriverCtx, SpawnFn, Step, StepResult } from './types.ts';
import { render } from './template.ts';

// ── registry ─────────────────────────────────────────────────────────────────

export function createDriverRegistry(drivers: Record<string, Driver>): {
  get: (name: string) => Driver;
  names: () => string[];
} {
  return {
    get: (name) => {
      const d = drivers[name];
      if (!d) throw new Error(`driver desconocido "${name}" (registrados: ${Object.keys(drivers).join(', ')})`);
      return d;
    },
    names: () => Object.keys(drivers),
  };
}

// ── shell: bash -e -c (DECIDIDA en §J/2; fallback sh) — spawn INYECTABLE ─────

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
  return { done, kill: () => { try { child.kill('SIGKILL'); } catch { /* ya murió */ } } };
};

export const shellDriver: Driver = {
  describe: (step) => String((step.args as { cmd?: string }).cmd ?? ''),
  run: async (step, ctx) => {
    const args = step.args as { cmd?: string };
    if (typeof args.cmd !== 'string') return { ok: false, kind: 'engine', exitCode: -1, message: 'shell: falta cmd' };
    const spawn = ctx.spawn ?? defaultSpawn;
    const shell = detectShell();
    // semántica Task: el env del taskfile/task/step NO pisa claves ya existentes en el entorno (DIF #10)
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
    if (timedOut) return { ok: false, kind: 'timeout', exitCode: 124, message: `timeout tras ${step.timeout} ms` };
    const code = res.code ?? (res.signal ? 130 : 0);
    return code === 0 ? { ok: true } : { ok: false, kind: 'exit', exitCode: code, message: `exit ${code}` };
  },
};

// ── builtin: tabla JS portable (nuestro superset; Task no tiene builtins) ────

const ok = (): StepResult => ({ ok: true });
const fail = (message: string): StepResult => ({ ok: false, kind: 'engine', exitCode: -1, message });

export const defaultBuiltins = (): import('./types.ts').BuiltinTable => ({
  echo: {
    doc: 'Imprime un mensaje (sin shell). args: { message: string }',
    run: async (args, ctx) => {
      const message = render(String(args['message'] ?? ''), ctx.vars);
      ctx.out?.('out', message + '\n');
      return ok();
    },
  },
  sleep: {
    doc: 'Espera N ms (útil en recipes de wait). args: { ms: number }',
    run: async (args, ctx) => {
      const ms = Number(args['ms']);
      if (!Number.isFinite(ms) || ms < 0) return fail('sleep: ms inválido');
      const signal = ctx.signal;
      if (!signal) { await new Promise((r) => setTimeout(r, ms)); return ok(); }
      if (signal.aborted) return { ok: false, kind: 'engine', exitCode: 130, message: 'cancelado' };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const completed = await new Promise<boolean>((resolve) => {
        const onAbort = (): void => { if (timer) clearTimeout(timer); resolve(false); };
        timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(true); }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return completed ? ok() : { ok: false, kind: 'engine', exitCode: 130, message: 'cancelado' };
    },
  },
  write: {
    doc: 'Escribe un archivo con mkdir-p (equivalente a `mkdir -p && cat >f`). args: { path, content }',
    run: async (args, ctx) => {
      const fsx = ctx.fs;
      if (!fsx) return fail('write: fs no inyectado al driver');
      const relPath = render(String(args['path'] ?? ''), ctx.vars);
      const content = render(String(args['content'] ?? ''), ctx.vars);
      if (!relPath) return fail('write: falta path');
      const full = (relPath.startsWith('/') ? relPath : `${ctx.dir}/${relPath}`).replace(/\/{2,}/g, '/');
      await fsx.promises.mkdir(full.slice(0, full.lastIndexOf('/')) || '/', { recursive: true });
      await fsx.promises.writeFile(full, content);
      return ok();
    },
  },
});

export function builtinDriver(builtins: import('./types.ts').BuiltinTable): Driver {
  return {
    describe: (step) => {
      const a = step.args as { builtin?: string; args?: Record<string, unknown> };
      return `!${a.builtin} ${JSON.stringify(a.args ?? {})}`;
    },
    run: async (step, ctx) => {
      const a = step.args as { builtin?: string; args?: Record<string, unknown> };
      const b = builtins[a.builtin ?? ''];
      if (!b) return { ok: false, kind: 'engine', exitCode: -1, message: `builtin desconocido "${a.builtin}" (task builtins lista los disponibles)` };
      try {
        return await b.run(a.args ?? {}, ctx);
      } catch (e) {
        return { ok: false, kind: 'engine', exitCode: -1, message: `builtin "${a.builtin}": ${(e as Error).message}` };
      }
    },
  };
}

// task-ref NO es driver en el núcleo v4: es nodo de control (lib/interpreter/nodes.ts → call/join).
// Los drivers son solo EFECTOS: shell y builtin.
