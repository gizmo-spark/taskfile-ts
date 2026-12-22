/**
 * IR composite of the v4 core (ESPECIFICACION §L.1). Every node is data: kinds closed in the core,
 * no user callbacks (ctx travels only inside 'expand', an internal flat detail of the engine).
 * The plan is built PER INVOCATION (vars/sh: already resolved by compile.ts); execution is
 * the frame loop of ./loop.ts dispatching strategies per registry (§L.2).
 */
import { compileScope, renderStepCompiled, taskBaseDir, type CompileCtx } from '../compile.ts';
import type { CompiledStep } from '../compiled.ts';
import type { ForSpec, RunMode, StatusSpec, Taskfile, VarValue } from '../types.ts';
import { render } from '../template.ts';

export type Source = { file?: string; line?: number; col?: number; where?: string };

export type GuardTest =
  | { type: 'platforms'; accepts: string[] }
  | { type: 'shellProbe'; script: string; dir: string };

export type Node =
  | { kind: 'task'; name: string; runMode: RunMode; hashKey: string; deps: Node[]; body: Node;
      deferred: Node[]; silent?: boolean; guard?: GuardTest; timeout?: number; failfast?: boolean;
      preconditions?: { sh: string; msg?: string }[]; requires?: { vars?: string[] }[];
      status?: StatusSpec; baseDir: string;
      needsVar?: (name: string) => boolean }
  | { kind: 'seq'; items: Node[] }
  | { kind: 'parallel'; items: Node[] }
  | { kind: 'expand'; for: ForSpec; raw: CompiledStep; scope: Record<string, VarValue>; baseDir: string; ctx: CompileCtx; where: string; envChain?: Record<string, string>; fallbackIgnore?: boolean; guard?: GuardTest }
  | { kind: 'guard'; test: GuardTest; body: Node }
  | { kind: 'call'; target: string; vars: Record<string, unknown>; timeout?: number; src?: Source }
  | { kind: 'effect'; step: CompiledStep; baseDir: string; envChain?: Record<string, string>; src?: Source };

function renderCallVars(vars: Record<string, unknown> | undefined, scope: Record<string, VarValue>, ctx: CompileCtx, where: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(vars ?? {})) out[k] = typeof v === 'string' ? render(v, scope, { strict: ctx.strictVars, where }) : v;
  return out;
}

/** resolved step → effect | call node (task-ref is CONTROL, not a driver, in this core) */
export function stepNode(rendered: CompiledStep, where: string, baseDir: string, envChain?: Record<string, string>, fallbackIgnore?: boolean): Node {
  const guard: GuardTest | undefined = rendered.platforms?.length
    ? { type: 'platforms', accepts: rendered.platforms }
    : rendered.if ? { type: 'shellProbe', script: rendered.if, dir: rendered.dir ?? baseDir } : undefined;
  const leaf: Node = rendered.driver === 'task-ref'
    ? { kind: 'call', target: String((rendered.args as { task?: string }).task ?? ''), vars: (rendered.args as { vars?: Record<string, unknown> }).vars ?? {}, timeout: rendered.timeout, src: { where } }
    : { kind: 'effect', step: { ...rendered, ignoreError: rendered.ignoreError ?? fallbackIgnore, if: undefined, platforms: undefined }, baseDir, envChain, src: { where } };
  return guard ? { kind: 'guard', test: guard, body: leaf } : leaf;
}

/** spec cmd → node, leaving `for:` lazy (§L.1: the body is not cloned N times here) */
function cmdNode(rawStep: CompiledStep, scope: Record<string, VarValue>, ctx: CompileCtx, baseDir: string, where: string, envChain?: Record<string, string>, fallbackIgnore?: boolean): Node {
  if (rawStep.for && (!Array.isArray(rawStep.for) ? Object.keys(rawStep.for).length : rawStep.for.length)) {
    return { kind: 'expand', for: rawStep.for as ForSpec, raw: rawStep, scope, baseDir, ctx, where, envChain, fallbackIgnore };
  }
  // 3.54 oracle: {{.EXIT_CODE}} in a defer: is resolved at CLOSE time, not at plan time —
  // a sentinel survives rendering and the task strategy patches the real exit code in.
  const rendered = renderStepCompiled(rawStep, rawStep.deferred ? { ...scope, EXIT_CODE: '\u0001' } : scope, ctx, baseDir, where);
  if (ctx.secretNames?.size && rendered.echo) {
    for (const sn of ctx.secretNames) {
      const val = scope[sn];
      if (typeof val === 'string' && val.length) rendered.echo = rendered.echo.replaceAll(val, '*****');
    }
  }
  return stepNode(rendered, where, baseDir, envChain, fallbackIgnore);
}

/** 🖥 status:/sources: → ⚙️ StatusSpec (3.54: status scripts win over sources; any exit-0 = up to date) */
function taskStatusSpec(task: Taskfile['tasks'][string], baseDir: string): StatusSpec | undefined {
  const st = task.status;
  if (typeof st === 'string') return { mode: 'scripts', sh: [st] };
  if (Array.isArray(st)) return { mode: 'scripts', sh: st };
  if (st && typeof st === 'object' && Array.isArray(st.checksum)) return { mode: 'checksum', sources: st.checksum, baseDir };
  if (task.sources?.length) return { mode: 'checksum', sources: task.sources, baseDir };
  return undefined;
}

function hashPlan(name: string, deps: Node[], steps: CompiledStep[]): string {
  return JSON.stringify({
    name,
    deps: deps.map((d) => (d.kind === 'call' ? [d.target, d.vars] : d.kind)),
    steps: steps.map((s) => [s.driver, s.args, s.dir ?? '', s.env ?? {}, s.platforms ?? [], s.if ?? '']),
  });
}

/** spec task + call vars → composite IR node tree, per invocation */
export async function buildTaskPlan(name: string, callVars: Record<string, unknown> | undefined, ctx: CompileCtx): Promise<Node> {
  const task = ctx.taskfile.tasks[name];
  if (!task) throw new Error(`task not found: ${name}`);
  const baseDir = taskBaseDir(task, ctx);
  const scope = await compileScope(task, callVars, ctx, baseDir);

  const deps: Node[] = (task.deps ?? []).map((d) => ({
    kind: 'call' as const,
    target: d.task,
    vars: renderCallVars(d.vars, scope, ctx, `tasks.${name}.deps ${d.task}`),
    timeout: d.timeout,
    src: { where: `tasks.${name}.deps` },
  }));

  const cmds = task.cmds ?? [];
  const envChain = { ...(ctx.taskfile.env ?? {}), ...(task.env ?? {}) } as Record<string, string>;
  const all: Node[] = cmds.map((s, i) => cmdNode(s, scope, ctx, baseDir, `tasks.${name}.cmds[${i}]`, envChain, task.ignoreError));
  const isDeferred = (nd: Node): boolean => nd.kind === 'effect' && Boolean((nd as { step?: { deferred?: boolean } }).step?.deferred);
  const deferred = all.filter(isDeferred);
  const items = all.filter((nd) => !isDeferred(nd));
  const body: Node = { kind: 'seq', items };

  const guard: GuardTest | undefined = task.platforms?.length
    ? { type: 'platforms', accepts: task.platforms }
    : scope && task.if ? { type: 'shellProbe', script: render(task.if, scope, { strict: ctx.strictVars, where: `tasks.${name}.if` }), dir: baseDir } : undefined;

  const maskedPre = task.preconditions?.map((pc) => ({ sh: render(pc.sh, scope, { strict: ctx.strictVars, where: `tasks.${name}.preconditions` }), msg: pc.msg }));
  const node: Node = {
    kind: 'task',
    baseDir,
    status: taskStatusSpec(task, baseDir),
    deferred,
    failfast: task.failfast,
    needsVar: (vn: string) => scope[vn] !== undefined && scope[vn] !== '',
    preconditions: maskedPre,
    requires: task.requires,
    name,
    runMode: task.run ?? ctx.taskfile.run ?? 'always',
    hashKey: hashPlan(name, deps, cmds),
    deps,
    body,
    silent: task.silent,
    timeout: task.timeout,
    guard,
  };
  return node;
}

function describeFor(fs: ForSpec | undefined): string {
  if (!fs) return '?';
  if (Array.isArray(fs)) return JSON.stringify(fs);
  if (fs.matrix) return `matrix ${JSON.stringify(Object.keys(fs.matrix))}`;
  return `{{.${fs.var ?? '?'}}}${fs.split !== undefined ? ` split:${JSON.stringify(fs.split)}` : ''}${fs.as ? ` as:${fs.as}` : ''}`;
}

/** ⚙️ plan printout (task explain / web sim): one node per line, with 🖥 origin when known */
export function describePlan(node: Node, depth = 0, out: string[] = []): string[] {
  const label: Record<Node['kind'], () => string> = {
    task: () => `task ${node.kind === 'task' ? node.name : ''} [run:${node.kind === 'task' ? node.runMode : ''}${node.kind === 'task' && node.timeout ? ` timeout:${node.kind === 'task' ? node.timeout : ''}` : ''}]`,
    seq: () => 'seq (sequential cmds)',
    parallel: () => 'parallel (deps, ALWAYS in parallel)',
    expand: () => `for ${describeFor(node.kind === 'expand' ? node.for : undefined)} → N children in the loop`,
    guard: () => node.kind === 'guard' ? (node.test.type === 'platforms' ? `guard platforms ${JSON.stringify(node.test.accepts)}` : `guard if ${JSON.stringify(node.test.script)}`) : 'guard',
    call: () => `call ${node.kind === 'call' ? node.target : ''}${node.kind === 'call' && node.timeout ? ` (timeout ${node.timeout}ms)` : ''}`,
    effect: () => `${node.kind === 'effect' ? node.step.driver : ''}: ${String((node.kind === 'effect' ? (node.step.echo ?? node.step.args.cmd) : '') ?? '')}`,
  };
  out.push(`${'  '.repeat(depth)}· ${label[node.kind]()}`);
  if (node.kind === 'task' && node.deps.length) {
    out.push(`${'  '.repeat(depth + 1)}· parallel (deps, ALWAYS in parallel — loop convention ⚙️)`);
    for (const d of node.deps) describePlan(d, depth + 2, out);
    describePlan(node.body, depth + 1, out);
    return out;
  }
  const kids = node.kind === 'task' ? [node.body] : node.kind === 'guard' ? [node.body] : (node as { items?: Node[] }).items ?? [];
  for (const k of kids) describePlan(k, depth + 1, out);
  return out;
}

export type { Taskfile };
