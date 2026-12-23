/**
 * Compile per invocation (ESPECIFICACION B/F): var layers → resolve sh: (cache per string) →
 * render of steps → expand for:. Immutable product for the run (CompiledTask).
 * Only effect: running `sh:` via the injected spawn (fake in tests).
 */
import type { CompiledStep, CompiledTask } from './compiled.ts';
import { defaultSpawn } from './drivers.ts';
import { render } from './template.ts';
import type { Dep, RawVar, SpawnFn, Step, Task, Taskfile, VarValue } from './types.ts';

export type CompileCtx = {
  taskfile: Taskfile;
  platform: string;
  spawn?: SpawnFn;
  shCache: Map<string, Promise<string>>; // cache PER STRING, holds the in-flight promise (B5)
  dry?: boolean;                          // --dry: fast path, does NOT run sh: (B4)
  strictVars: boolean;
  secretNames?: Set<string>;          // var names marked secret: → masked in LogCmd
  varResolvers?: VarResolver[];               // dispatch override (extensions.ts / RunOptions)
  rootDir: string;
  specialsBase: Record<string, VarValue>;
};

/** SEQUENTIAL layers (fix for a finding with a real Taskfile): each layer resolves over the scope of the previous one,
 *  so `N: '{{.N | default "20"}}'` in task vars sees the CLI/taskfile N. task.vars wins the NAME,
 *  but its template looks outward — go-task semantics. */
async function layerVars(task: Task, callVars: Record<string, unknown> | undefined, ctx: CompileCtx, baseDir: string): Promise<Record<string, VarValue>> {
  // the specials (TASKFILE_DIR, CLI_ARGS…) are visible to the render of ALL layers (like go-task),
  // but users cannot overwrite them: they are re-imposed at the end.
  let scope = await resolveVars({ ...ctx.taskfile.vars, ...(callVars ?? {}) } as Record<string, RawVar>, baseDir, ctx, { ...ctx.specialsBase });
  scope = await resolveVars(task.vars as Record<string, RawVar>, baseDir, ctx, scope);
  return { ...scope, ...ctx.specialsBase };
}

async function runSh(script: string, dir: string, spawn: SpawnFn | undefined): Promise<string> {
  const fn = spawn ?? defaultSpawn;
  let out = '';
  const child = fn(process.env['TASKRUNNER_SHELL'] ?? 'bash', ['-e', '-c', script], { cwd: dir, onStdout: (c) => { out += c; } });
  const res = await child.done;
  if (res.error || (res.code ?? 0) !== 0) throw new Error(`sh: "${script.trim()}" failed (${res.error?.message ?? `exit ${res.code}`})`);
  return out;
}

/** dispatch api for var-form handlers (open/closed: register more forms, never edit this file) */
export type VarApi = { out: Record<string, VarValue>; dir: string; ctx: CompileCtx };
export type VarResolver = {
  id: string;
  when: (r: RawVar, api: VarApi) => boolean;
  handle: (r: RawVar, name: string, api: VarApi) => Promise<VarValue>;
};

const isObj = (r: RawVar): r is Record<string, unknown> => !!r && typeof r === 'object' && !Array.isArray(r);

export const defaultVarResolvers = (): VarResolver[] => [
  { id: 'list', when: (r) => Array.isArray(r), handle: async (r) => r as VarValue },
  { id: 'sh', when: (r) => isObj(r) && 'sh' in r, handle: async (r, name, { out, dir, ctx }) => {
      const script = render(String((r as { sh: string }).sh), out, { strict: ctx.strictVars, where: `vars.${name}` });
      if (ctx.dry) return '';                                     // fast-compile: dry never spawns (B4)
      let pending = ctx.shCache.get(script);                       // per-string cache with in-flight promise (B5)
      if (pending === undefined) {
        pending = runSh(script, dir, ctx.spawn).then((v) => (v.endsWith('\n') ? v.slice(0, -1) : v));
        pending.catch(() => ctx.shCache.delete(script));
        ctx.shCache.set(script, pending);
      }
      return pending;
    } },
  { id: 'secret', when: (r) => isObj(r) && 'secret' in r, handle: async (r, name, { ctx }) => { ctx.secretNames?.add(name); return String((r as { secret: string }).secret); } },
  { id: 'ref', when: (r) => isObj(r) && 'ref' in r, handle: async (r, _name, { out }) => {
      let cur: unknown = out;
      for (const k of String((r as { ref: string }).ref).replace(/^\./, '').split('.')) cur = (cur as Record<string, unknown> | undefined)?.[k];
      return cur as VarValue;
    } },
  { id: 'value', when: (r) => isObj(r) && 'value' in r, handle: async (r) => (r as { value: VarValue }).value },
  { id: 'template', when: (r) => typeof r === 'string', handle: async (r, name, { out, ctx }) => render(r as string, out, { strict: ctx.strictVars, where: `vars.${name}` }) },
  { id: 'literal', when: () => true, handle: async (r) => r as VarValue },
];

async function resolveVars(layered: Record<string, RawVar>, dir: string, ctx: CompileCtx, prev: Record<string, VarValue> = {}): Promise<Record<string, VarValue>> {
  const out: Record<string, VarValue> = { ...prev };
  const api: VarApi = { out, dir, ctx };
  const forms = ctx.varResolvers ?? defaultVarResolvers();
  for (const [name, raw] of Object.entries(layered)) {
    const form = forms.find((f) => f.when(raw, api));
    out[name] = await form!.handle(raw, name, api);
  }
  return out;
}

function resolveDir(base: string, extra: string | undefined): string {
  if (!extra) return base;
  if (extra.startsWith('/')) return extra;
  return `${base}/${extra}`.replace(/\/{2,}/g, '/');
}

/** full render of a step over a var scope (args, dir, env, if, echo) */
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

/** resolveDir with render of the relative part; absolute is respected */
function resolveStepDir(baseDir: string, extraRaw: string, vars: Record<string, VarValue>, ctx: CompileCtx, where: string): string {
  const extra = render(extraRaw, vars, { strict: ctx.strictVars, where });
  return extra.startsWith('/') ? extra : resolveDir(baseDir, extra);
}

// compileTask (the classic path) was removed together with the v3 scheduler: the canonical plan-builder is
// lib/interpreter/nodes.ts using the helpers below.
export async function compileScope(task: Task, callVars: Record<string, unknown> | undefined, ctx: CompileCtx, baseDir: string): Promise<Record<string, VarValue>> {
  return layerVars(task, callVars, ctx, baseDir);
}

/** working directory of a task: dir: relative to the taskfile root (Task semantics) */
export function taskBaseDir(task: Task, ctx: CompileCtx): string {
  return resolveDir(ctx.rootDir, task.dir);
}

export { renderStepCompiled, resolveDir };
