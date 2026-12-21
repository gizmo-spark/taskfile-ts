/**
 * Validate: azúcar del YAML → IR canónico (ESPECIFICACION, "azúcar apianado en el borde").
 * Puro y sin efectos: NO resuelve vars ni ejecuta sh:/for: (eso es compile, DIF #18).
 * Filos de Task (DIF #12): claves desconocidas y combinaciones imposibles se RECHACAN, nunca se silencian.
 * `location` (línea/columna) la inyecta el loader desde el AST de `yaml` si viene de parseo.
 */
import { SpecError } from './errors.ts';
import type { Dep, RawCmd, RawDep, RawTask, RunMode, Step, Task, Taskfile, VarValue } from './types.ts';

// Fuentes: research/taskfile-schema.json (taskfile.dev/schema.json) + comportamiento verificado en go-task-src.
const TASKFILE_KEYS = new Set(['version', 'vars', 'env', 'run', 'tasks', 'includes', 'dotenv', 'default', 'silent']);
const TASKFILE_UNPORTED = new Set(['output', 'method', 'use_gitignore', 'set', 'shopt', 'interval', 'defer', 'profile']);
const TASK_KEYS = new Set(['desc', 'summary', 'deps', 'cmds', 'cmd', 'vars', 'env', 'dir', 'silent', 'run', 'platforms', 'if', 'aliases', 'ignore_error', 'timeout']);
// conocidas del schema pero aún no portadas: se ADVIERTEN y se ignoran (el resto de la task corre)
const TASK_UNPORTED = new Set(['interactive', 'status', 'sources', 'generates', 'preconditions', 'requires', 'setup', 'prompt', 'internal', 'usage', 'label', 'prefix', 'method', 'use_gitignore', 'dotenv', 'set', 'shopt', 'watch', 'failfast']);
const CMD_UNPORTED = new Set(['status', 'sources', 'generates', 'prompt', 'defer', 'set', 'shopt']);
const CMD_KEYS = new Set(['cmd', 'task', 'builtin', 'args', 'vars', 'dir', 'env', 'silent', 'ignore_error', 'platforms', 'timeout', 'echo', 'for', 'if']);

let warnings: string[] = [];
/** drenar advertencias de la última validate (features conocida-no-portada) */
export function takeWarnings(): string[] {
  const w = warnings;
  warnings = [];
  return w;
}
const RUN_MODES: RunMode[] = ['always', 'once', 'when_changed'];

function checkKeys(obj: Record<string, unknown>, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new SpecError(`clave desconocida "${key}"`, `${path}.${key}`);
  }
}

function normalizeVar(name: string, raw: unknown, path: string): { value: unknown } {
  if (raw === null || ['string', 'number', 'boolean'].includes(typeof raw)) return { value: raw };
  if (Array.isArray(raw)) return { value: raw };
  if (typeof raw === 'object') {
    const keys = Object.keys(raw as object);
    const isRef = keys.includes('ref');
    if (isRef) throw new SpecError('ref: sin soporte en la fase 1 (decláralo y lo portamos)', `${path}.${name}`);
    const isSh = keys.includes('sh');
    const isValue = keys.includes('value');
    if (isSh && isValue) throw new SpecError('la var no puede tener sh: y value a la vez', `${path}.${name}`);
    if (isSh || isValue) return { value: raw as { sh: string } | { value: unknown } };
    return { value: raw }; // map literal
  }
  throw new SpecError(`tipo de var inválido (${typeof raw})`, `${path}.${name}`);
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
  throw new SpecError('dep debe ser string o {task: nombre}', path);
}

function normalizeCmd(raw: RawCmd, path: string): Step {
  if (typeof raw === 'string') return { driver: 'shell', args: { cmd: raw }, echo: raw };
  if (Array.isArray(raw) || raw === null || typeof raw !== 'object') throw new SpecError('cmd debe ser string o mapa', path);
  const map = raw as Record<string, unknown>;
  for (const k of Object.keys(map)) if (CMD_UNPORTED.has(k)) warnings.push(`cmd con "${k}:" no portado — se ignora`);
  checkKeys(map, new Set([...CMD_KEYS, ...CMD_UNPORTED]), path);
  const has = (k: string): boolean => map[k] !== undefined;
  if (has('cmd') && has('task')) throw new SpecError('un cmd no puede tener cmd: y task: juntos', path);
  if (has('task')) {
    return {
      driver: 'task-ref',
      args: { task: String(map.task), vars: map.vars ?? {} },
      timeout: parseTimeout(map.timeout),
      echo: `task: ${String(map.task)}`,
      silent: Boolean(map.silent),
      ignoreError: Boolean(map.ignore_error),
      platforms: map.platforms as string[] | undefined,
    };
  }
  if (has('builtin')) {
    return {
      driver: 'builtin',
      args: { builtin: String(map.builtin), args: (map.args as Record<string, unknown> | undefined) ?? {} },
      silent: Boolean(map.silent),
      ignoreError: Boolean(map.ignore_error),
      for: map.for as { var: string } | undefined,
      if: map.if as string | undefined,
      echo: `!${String(map.builtin)}`,
    };
  }
  if (has('cmd')) {
    const env = map.env ? Object.fromEntries(Object.entries(map.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined;
    return {
      driver: 'shell',
      args: { cmd: String(map.cmd) },
      dir: map.dir as string | undefined,
      env,
      silent: Boolean(map.silent),
      ignoreError: Boolean(map.ignore_error),
      platforms: map.platforms as string[] | undefined,
      timeout: parseTimeout(map.timeout),
      for: map.for as { var: string } | undefined,
      if: map.if as string | undefined,
      echo: String(map.echo ?? map.cmd),
    };
  }
  throw new SpecError('cmd sin cmd:/task:/builtin:', path);
}

/** timeout: número (ms) o string estilo Task ("30s", "1m", "500ms") → ms */
function parseTimeout(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'number') return v;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(String(v).trim());
  if (!m) throw new SpecError(`timeout inválido "${String(v)}"`, 'cmd');
  const n = Number(m[1]);
  const mult = ({ ms: 1, s: 1000, m: 60000, h: 3600000 } as Record<string, number>)[m[2] ?? 's'] ?? 1000;
  return n * mult;
}

function normalizeTask(name: string, raw: RawTask | string | undefined, path: string): Task {
  // `name: []` o `name: ""` = task vacía (Task lo permite); `name: [cmds...]` no (ambigüedad: Task la rechaza)
  if (raw === undefined || raw === '' || (Array.isArray(raw) && raw.length === 0)) return { name };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SpecError('una task debe ser mapa (o lista vacía); para cmds usá cmds:', `${path}.${name}`);
  }
  const map = raw as Record<string, unknown>;
  const ignored = Object.keys(map).filter((k) => TASK_UNPORTED.has(k));
  for (const k of ignored) warnings.push(`tasks.${name}: "${k}:" aún no está en el port (fase 2) — se ignora`);
  checkKeys(map, new Set([...TASK_KEYS, ...TASK_UNPORTED]), `${path}.${name}`);
  if (map.cmd !== undefined && map.cmds !== undefined) throw new SpecError('una task no puede tener cmd: y cmds: juntas', `${path}.${name}`);
  const rawCmds = map.cmds ?? (map.cmd !== undefined ? [map.cmd] : undefined);
  if (map.run !== undefined && !RUN_MODES.includes(map.run as RunMode)) {
    throw new SpecError(`run: inválido "${String(map.run)}" (always|once|when_changed)`, `${path}.${name}`);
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
  };
}

export function validate(raw: unknown, opts: { path?: string } = {}): Taskfile {
  warnings = [];
  const where = opts.path ?? 'taskfile';
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new SpecError('el taskfile debe ser un mapa', where);
  const tf = raw as Partial<Taskfile> & Record<string, unknown>;
  checkKeys(tf as Record<string, unknown>, new Set([...TASKFILE_KEYS, ...TASKFILE_UNPORTED]), where);
  if (tf.includes !== undefined) throw new SpecError('includes: ya soportado vía expandIncludes — este error indica que el runner no expandió antes de validar', where);
  for (const k of TASKFILE_UNPORTED) {
    if ((tf as Record<string, unknown>)[k] !== undefined) warnings.push(`"${k}:" en raíz todavía no está en el port (ver DESIGN §7) — se ignora`);
  }
  if (tf.dotenv !== undefined && !Array.isArray(tf.dotenv)) throw new SpecError('dotenv: debe ser una lista de archivos', where);
  if (typeof tf.version !== 'string' || tf.version.trim() === '') {
    throw new SpecError('version: obligatoria (string, p.ej. "3")', where);
  }
  if (tf.version.split('.')[0] !== '3') {
    throw new SpecError(`version "${tf.version}": este port solo habla el formato v3`, where);
  }
  if (tf.run !== undefined && !RUN_MODES.includes(tf.run)) throw new SpecError(`run: inválido "${String(tf.run)}"`, where);
  if (tf.tasks === undefined || tf.tasks === null || typeof tf.tasks !== 'object' || Array.isArray(tf.tasks)) {
    throw new SpecError('tasks: debe ser un mapa', where);
  }
  const tasks: Record<string, Task> = {};
  for (const [name, rawTask] of Object.entries(tf.tasks)) {
    tasks[name] = normalizeTask(name, rawTask as RawTask | undefined, `${where}.tasks`);
  }
  // `default:` en raíz (forma del wrapper personal de gizmo): solo vale si tasks.default no existe
  const rootDefault = (raw as Record<string, unknown>).default;
  if (rootDefault !== undefined && !tasks.default) tasks.default = normalizeTask('default', rootDefault as RawTask, where);
  // aliases de task → tareas-alias que delegan (idém. includes)
  for (const [name, task] of Object.entries(tasks)) {
    for (const alias of task.aliases ?? []) {
      if (!tasks[alias]) tasks[alias] = { name: alias, desc: `alias → ${name}`, cmds: [{ driver: 'task-ref', args: { task: name } }] };
    }
  }
  return {
    version: tf.version,
    vars: normalizeVars(tf.vars as Record<string, unknown> | undefined, where),
    env: (tf.env ?? {}) as Record<string, string>,
    run: tf.run,
    dotenv: tf.dotenv as string[] | undefined,
    silent: tf.silent as boolean | undefined,
    tasks,
  };
}
