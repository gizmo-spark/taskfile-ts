/**
 * Validate: YAML sugar → canonical IR (ESPECIFICACION, "sugar flattened at the edge").
 * Pure and without effects: it does NOT resolve vars nor run sh:/for: (that is compile, DIF #18).
 * Task edges (DIF #12): unknown keys and impossible combinations are REJECTED, never silenced.
 * `location` (line/column) is injected by the loader from the `yaml` AST when it comes from parsing.
 */
import { SpecError } from './errors.ts';
import type { Dep, RawCmd, RawDep, RawTask, RunMode, Step, Task, Taskfile, VarValue } from './types.ts';

// Sources: research/taskfile-schema.json (taskfile.dev/schema.json) + behavior verified in go-task-src.
const TASKFILE_KEYS = new Set(['version', 'vars', 'env', 'run', 'tasks', 'includes', 'dotenv', 'default', 'silent', 'shell', 'output']);
const TASKFILE_UNPORTED = new Set(['method', 'use_gitignore', 'set', 'shopt', 'interval', 'defer', 'profile']);
const TASK_KEYS = new Set(['desc', 'summary', 'deps', 'cmds', 'cmd', 'vars', 'env', 'dir', 'silent', 'run', 'platforms', 'if', 'aliases', 'ignore_error', 'timeout', 'preconditions', 'requires', 'failfast', 'status', 'sources', 'generates']);
// known from the schema but not yet ported: they are WARNED and ignored (the rest of the task runs)
const TASK_UNPORTED = new Set(['interactive', 'setup', 'prompt', 'internal', 'usage', 'label', 'prefix', 'method', 'use_gitignore', 'dotenv', 'set', 'shopt', 'watch']);
const CMD_UNPORTED = new Set(['status', 'sources', 'generates', 'prompt', 'set', 'shopt']);
const CMD_KEYS = new Set(['cmd', 'task', 'builtin', 'args', 'vars', 'dir', 'env', 'silent', 'ignore_error', 'platforms', 'timeout', 'echo', 'for', 'if', 'run']);

let warnings: string[] = [];
/** drain the warnings of the last validate (feature known-not-ported) */
export function takeWarnings(): string[] {
  const w = warnings;
  warnings = [];
  return w;
}

const RUN_MODES: RunMode[] = ['always', 'once', 'when_changed'];

function checkKeys(obj: Record<string, unknown>, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new SpecError(`unknown key "${key}"`, `${path}.${key}`);
  }
}

function normalizeVar(name: string, raw: unknown, path: string): { value: unknown } {
  if (raw === null || ['string', 'number', 'boolean'].includes(typeof raw)) return { value: raw };
  if (Array.isArray(raw)) return { value: raw };
  if (typeof raw === 'object') {
    const keys = Object.keys(raw as object);
    if (keys.includes('secret')) warnings.push(`var "${name}": secret: not ported yet (phase 2) — treated as literal`);
    const isRef = keys.includes('ref');
    if (isRef) return { value: raw as { ref: string } };
    const isSh = keys.includes('sh');
    const isValue = keys.includes('value');
    if (isSh && isValue) throw new SpecError('the var cannot have sh: and value at the same time', `${path}.${name}`);
    if (isSh || isValue) return { value: raw as { sh: string } | { value: unknown } };
    return { value: raw }; // literal map
  }
  throw new SpecError(`invalid var type (${typeof raw})`, `${path}.${name}`);
}

function normalizeVars(vars: Record<string, unknown> | undefined, path: string): Record<string, VarValue> {
  const out: Record<string, VarValue> = {};
  for (const [name, raw] of Object.entries(vars ?? {})) {
    (out as Record<string, unknown>)[name] = normalizeVar(name, raw, path).value;
  }
  return out;
}

function normalizeDep(raw: RawDep, path: string): Dep {
  if (typeof raw === 'string') return { task: raw };
  if (typeof raw === 'object' && raw !== null && typeof raw.task === 'string') {
    checkKeys(raw as Record<string, unknown>, new Set(['task', 'vars', 'silent', 'ignore_error', 'platforms', 'timeout']), `${path} dep "${raw.task}"`);
    return { task: raw.task, vars: raw.vars ? normalizeVars(raw.vars, `${path} dep "${raw.task}"`) as Record<string, unknown> : undefined, timeout: parseTimeout(raw.timeout) };
  }
  throw new SpecError('dep must be a string or {task: name}', path);
}

/** cmd-level run: (3.54 probes): accepted values; task-level fingerprint DOMINATES over always */
function validateCmdRun(run: unknown, path: string): RunMode | undefined {
  if (run === undefined) return undefined;
  if (!RUN_MODES.includes(run as RunMode)) throw new SpecError(`cmd run: invalid "${String(run)}" (always|once|when_changed)`, path);
  return run as RunMode;
}

function normalizeCmd(raw: RawCmd, path: string): Step {
  if (typeof raw === 'string') return { driver: 'shell', args: { cmd: raw }, echo: raw };
  if (Array.isArray(raw) || raw === null || typeof raw !== 'object') throw new SpecError('cmd must be a string or map', path);
  const map = raw as Record<string, unknown>;
  if (map.defer !== undefined && Object.keys(map).length === 1) {
    return { driver: 'shell', args: { cmd: String(map.defer) }, ignoreError: true, echo: String(map.defer), deferred: true } as Step;
  }
  for (const k of Object.keys(map)) if (CMD_UNPORTED.has(k)) warnings.push(`cmd with "${k}:" not ported — ignored`);
  checkKeys(map, new Set([...CMD_KEYS, ...CMD_UNPORTED]), path);
  const has = (k: string): boolean => map[k] !== undefined;
  for (const k of Object.keys(map)) if (CMD_UNPORTED.has(k)) warnings.push(`cmd with "${k}:" not ported yet — ignored`);
  if (has('cmd') && has('task')) throw new SpecError('a cmd cannot have both cmd: and task:', path);
  const decoders: Array<{ when: boolean; make: () => Step }> = [
    { when: has('task'), make: () => ({
        driver: 'task-ref',
        args: { task: String(map.task), vars: map.vars ?? {} },
        timeout: parseTimeout(map.timeout),
        echo: `task: ${String(map.task)}`,
        silent: Boolean(map.silent),
        ignoreError: Boolean(map.ignore_error),
        for: map.for as Step['for'],
    runMode: validateCmdRun(map.run, path),
        if: map.if as string | undefined,
        platforms: map.platforms as string[] | undefined,
      }) },
    { when: has('builtin'), make: () => ({
        driver: 'builtin',
        args: { builtin: String(map.builtin), args: (map.args as Record<string, unknown> | undefined) ?? {} },
        silent: Boolean(map.silent),
        ignoreError: Boolean(map.ignore_error),
        for: map.for as Step['for'],
    runMode: validateCmdRun(map.run, path),
        if: map.if as string | undefined,
        echo: `!${String(map.builtin)}`,
      }) },
    { when: has('cmd'), make: () => ({
        driver: 'shell',
        args: { cmd: String(map.cmd) },
        dir: map.dir as string | undefined,
        env: map.env ? Object.fromEntries(Object.entries(map.env as Record<string, unknown>).map(([k, val]) => [k, String(val)])) : undefined,
        silent: Boolean(map.silent),
        ignoreError: Boolean(map.ignore_error),
        platforms: map.platforms as string[] | undefined,
        timeout: parseTimeout(map.timeout),
        for: map.for as Step['for'],
    runMode: validateCmdRun(map.run, path),
        if: map.if as string | undefined,
        echo: String(map.echo ?? map.cmd),
      }) },
  ];
  const hit = decoders.find((d) => d.when);
  if (!hit) throw new SpecError('cmd without cmd:/task:/builtin:', path);
  return hit.make();
}

/** timeout: number (ms) or Task-style string ("30s", "1m", "500ms") → ms */
function parseTimeout(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'number') return v;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(String(v).trim());
  if (!m) throw new SpecError(`invalid timeout "${String(v)}"`, 'cmd');
  const n = Number(m[1]);
  const mult = ({ ms: 1, s: 1000, m: 60000, h: 3600000 } as Record<string, number>)[m[2] ?? 's'] ?? 1000;
  return n * mult;
}

function normalizeTask(name: string, raw: RawTask | string | undefined, path: string): Task {
  // `name: []` or `name: ""` = empty task (Task allows it); `name: [cmds...]` does not (ambiguity: Task rejects it)
  if (raw === undefined || raw === '' || (Array.isArray(raw) && raw.length === 0)) return { name };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SpecError('a task must be a map (or an empty list); for cmds use cmds:', `${path}.${name}`);
  }
  const map = raw as Record<string, unknown>;
  const ignored = Object.keys(map).filter((k) => TASK_UNPORTED.has(k));
  for (const k of ignored) warnings.push(`tasks.${name}: "${k}:" is not in the port yet (phase 2) — ignored`);
  checkKeys(map, new Set([...TASK_KEYS, ...TASK_UNPORTED]), `${path}.${name}`);
  if (map.cmd !== undefined && map.cmds !== undefined) throw new SpecError('a task cannot have cmd: and cmds: together', `${path}.${name}`);
  const rawCmds = map.cmds ?? (map.cmd !== undefined ? [map.cmd] : undefined);
  if (map.run !== undefined && !RUN_MODES.includes(map.run as RunMode)) {
    throw new SpecError(`run: invalid "${String(map.run)}" (always|once|when_changed)`, `${path}.${name}`);
  }
  return {
    name,
    desc: map.desc as string | undefined,
    summary: map.summary as string | undefined,
    deps: (map.deps as RawDep[] | undefined)?.map((d) => normalizeDep(d, `${path}.${name}`)),
    cmds: (rawCmds as RawCmd[] | undefined)?.map((c, i) => normalizeCmd(c, `${path}.${name} cmds[${i}]`)),
    ignoreError: map.ignore_error as boolean | undefined,
    timeout: parseTimeout(map.timeout),
    vars: normalizeVars(map.vars as Record<string, unknown> | undefined, `${path}.${name}`),
    env: map.env ? Object.fromEntries(Object.entries(map.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined,
    dir: map.dir as string | undefined,
    silent: map.silent as boolean | undefined,
    run: map.run as RunMode | undefined,
    platforms: map.platforms as string[] | undefined,
    if: map.if as string | undefined,
    aliases: map.aliases as string[] | undefined,
    preconditions: (map.preconditions as (string | { sh: string; msg?: string })[] | undefined)?.map((pc) => (typeof pc === 'string' ? { sh: pc } : pc)),
    requires: map.requires as { vars?: string[]; optional?: boolean }[] | undefined,
    failfast: map.failfast as boolean | undefined,
    status: map.status as Task['status'],
    sources: map.sources as string[] | undefined,
    generates: map.generates as string[] | undefined,
  };
}

/** 3-tier schema gate: official keys, ported subset, clean rejections with line/col */
export function validate(raw: unknown, opts: { path?: string } = {}): Taskfile {
  warnings = [];
  const where = opts.path ?? 'taskfile';
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new SpecError('the taskfile must be a map', where);
  const tf = raw as Partial<Taskfile> & Record<string, unknown>;
  checkKeys(tf as Record<string, unknown>, new Set([...TASKFILE_KEYS, ...TASKFILE_UNPORTED]), where);
  if (tf.includes !== undefined) throw new SpecError('includes: already supported via expandIncludes — this error means the runner did not expand before validating', where);
  for (const k of TASKFILE_UNPORTED) {
    if ((tf as Record<string, unknown>)[k] !== undefined) warnings.push(`"${k}:" at the root is not in the port yet (see DESIGN §7) — ignored`);
  }
  if (tf.dotenv !== undefined && !Array.isArray(tf.dotenv)) throw new SpecError('dotenv: must be a list of files', where);
  if (tf.shell !== undefined && !['bash', 'tssh'].includes(String(tf.shell))) throw new SpecError(`shell: must be bash|tssh, got "${String(tf.shell)}"`, where);
  if (typeof tf.version !== 'string' || tf.version.trim() === '') {
    throw new SpecError('version: required (string, e.g. "3")', where);
  }
  if (tf.version.split('.')[0] !== '3') {
    throw new SpecError(`version "${tf.version}": this port only speaks the v3 format`, where);
  }
  if (tf.run !== undefined && !RUN_MODES.includes(tf.run)) throw new SpecError(`run: invalid "${String(tf.run)}"`, where);
  if (tf.tasks === undefined || tf.tasks === null || typeof tf.tasks !== 'object' || Array.isArray(tf.tasks)) {
    throw new SpecError('tasks: must be a map', where);
  }
  const tasks: Record<string, Task> = {};
  for (const [name, rawTask] of Object.entries(tf.tasks)) {
    tasks[name] = normalizeTask(name, rawTask as RawTask | undefined, `${where}.tasks`);
  }
  // `default:` at the root (shape of gizmo's personal wrapper): only valid if tasks.default does not exist
  const rootDefault = (raw as Record<string, unknown>).default;
  if (rootDefault !== undefined && !tasks.default) tasks.default = normalizeTask('default', rootDefault as RawTask, where);
  // task aliases → alias-tasks that delegate (same as includes)
  for (const [name, task] of Object.entries(tasks)) {
    for (const alias of task.aliases ?? []) {
      if (!tasks[alias]) tasks[alias] = normalizeTask(alias, { desc: `alias → ${name}`, cmds: [{ task: name }] } as RawTask, `${where}.tasks-alias`);
    }
  }
  return {
    version: tf.version,
    vars: normalizeVars(tf.vars as Record<string, unknown> | undefined, where),
    env: (tf.env ?? {}) as Record<string, string>,
    run: tf.run,
    dotenv: tf.dotenv as string[] | undefined,
    shell: tf.shell as 'bash' | 'tssh' | undefined,
    output: typeof tf.output === 'string' ? tf.output : undefined,
    silent: tf.silent as boolean | undefined,
    tasks,
  };
}

