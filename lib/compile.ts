/**
 * Compile por invocación (ESPECIFICACION B/F): capas de vars → resolve sh: (cache por cadena) →
 * render de steps → expand for:. Producto inmutable para la corrida (CompiledTask).
 * Único efecto: correr `sh:` vía spawn inyectado (en tests, fake).
 */
import type { CompiledStep, CompiledTask } from './compiled.ts';
import { defaultSpawn } from './drivers.ts';
import { render } from './template.ts';
import type { Dep, RawVar, SpawnFn, Step, Task, Taskfile, VarValue } from './types.ts';

export type CompileCtx = {
  taskfile: Taskfile;
  platform: string;
  spawn?: SpawnFn;
  shCache: Map<string, Promise<string>>; // cache POR CADENA, guarda la promesa en vuelo (B5)
  dry?: boolean;                          // --dry: fast path, NO ejecuta sh: (B4)
  strictVars: boolean;
  rootDir: string;
  specialsBase: Record<string, VarValue>;
};

/** capas SECUENCIALES (fix hallazgo con Taskfile real): cada capa se resuelve sobre el scope de la anterior,
 *  para que `N: '{{.N | default "20"}}'` en vars de task vea el N de CLI/taskfile. task.vars gana el NOMBRE,
 *  pero su plantilla mira hacia afuera — semántica go-task. */
async function layerVars(task: Task, callVars: Record<string, unknown> | undefined, ctx: CompileCtx, baseDir: string): Promise<Record<string, VarValue>> {
  // los especiales (TASKFILE_DIR, CLI_ARGS…) son visibles al render de TODAS las capas (como go-task),
  // pero no los pisan los usuarios: se re-impone al final.
  let scope = await resolveVars({ ...ctx.taskfile.vars, ...(callVars ?? {}) } as Record<string, RawVar>, baseDir, ctx, { ...ctx.specialsBase });
  scope = await resolveVars(task.vars as Record<string, RawVar>, baseDir, ctx, scope);
  return { ...scope, ...ctx.specialsBase };
}

async function runSh(script: string, dir: string, spawn: SpawnFn | undefined): Promise<string> {
  const fn = spawn ?? defaultSpawn;
  let out = '';
  const child = fn(process.env['TASKRUNNER_SHELL'] ?? 'bash', ['-e', '-c', script], { cwd: dir, onStdout: (c) => { out += c; } });
  const res = await child.done;
  if (res.error || (res.code ?? 0) !== 0) throw new Error(`sh: "${script.trim()}" falló (${res.error?.message ?? `exit ${res.code}`})`);
  return out;
}

async function resolveVars(layered: Record<string, RawVar>, dir: string, ctx: CompileCtx, prev: Record<string, VarValue> = {}): Promise<Record<string, VarValue>> {
  const out: Record<string, VarValue> = { ...prev };
  for (const [name, raw] of Object.entries(layered)) {
    if (Array.isArray(raw)) { out[name] = raw as VarValue; continue; }   // listas no se templatean (viven para for:/refs)
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'sh' in raw) {
      const script = render(String((raw as { sh: string }).sh), out, { strict: ctx.strictVars, where: `vars.${name}` });
      if (ctx.dry) { out[name] = ''; continue; }                          // fast-compile: dry no spawnea (B4)
      let pending = ctx.shCache.get(script);
      if (pending === undefined) {
        pending = runSh(script, dir, ctx.spawn).then((v) => (v.endsWith('\n') ? v.slice(0, -1) : v));
        pending.catch(() => ctx.shCache.delete(script));                  // un fallo no cachea resultado
        ctx.shCache.set(script, pending);
      }
      out[name] = await pending;
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in raw) {
      out[name] = (raw as { value: VarValue }).value;
    } else if (typeof raw === 'string') {
      out[name] = render(raw, out, { strict: ctx.strictVars, where: `vars.${name}` });
    } else {
      out[name] = raw as VarValue;
    }
  }
  return out;
}

function resolveDir(base: string, extra: string | undefined): string {
  if (!extra) return base;
  if (extra.startsWith('/')) return extra;
  return `${base}/${extra}`.replace(/\/{2,}/g, '/');
}

/** render completo de un step sobre un scope de vars (args, dir, env, if, echo) */
function renderStepCompiled(step: CompiledStep, vars: Record<string, VarValue>, ctx: CompileCtx, baseDir: string, where: string): CompiledStep {
  return {
    ...step,
    for: undefined,
    args: renderArgs(step.args, vars, ctx, where),
    dir: step.dir !== undefined ? resolveStepDir(baseDir, step.dir, vars, ctx, where) : undefined,
    env: step.env ? Object.fromEntries(Object.entries(step.env).map(([k, v]) => [k, render(v, vars, { strict: ctx.strictVars, where })])) : undefined,
    if: step.if ? render(step.if, vars, { strict: ctx.strictVars, where }) : undefined,
    echo: step.echo ? render(step.echo, vars, { strict: ctx.strictVars, where }) : undefined,
    vars,
  };
}

function renderArgs(args: Record<string, unknown>, vars: Record<string, VarValue>, ctx: CompileCtx, where: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) out[k] = typeof v === 'string' ? render(v, vars, { strict: ctx.strictVars, where }) : v;
  return out;
}

/** resolveDir con render de la parte relativa; absoluto se respeta */
function resolveStepDir(baseDir: string, extraRaw: string, vars: Record<string, VarValue>, ctx: CompileCtx, where: string): string {
  const extra = render(extraRaw, vars, { strict: ctx.strictVars, where });
  return extra.startsWith('/') ? extra : resolveDir(baseDir, extra);
}

// compileTask (ruta classic) se eliminó junto al scheduler v3: el plan-builder canónico es
// lib/interpreter/nodes.ts usando los helpers de abajo.
export async function compileScope(task: Task, callVars: Record<string, unknown> | undefined, ctx: CompileCtx, baseDir: string): Promise<Record<string, VarValue>> {
  return layerVars(task, callVars, ctx, baseDir);
}
export function taskBaseDir(task: Task, ctx: CompileCtx): string {
  return resolveDir(ctx.rootDir, task.dir);
}
export { renderStepCompiled, resolveDir };
