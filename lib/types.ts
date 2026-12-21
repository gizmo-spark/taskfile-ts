/**
 * IR canónico del motor (espejo de DESIGN §3 / ESPECIFICACION A):
 *   Step = unidad ejecutable · Task = unidad referenciable · Taskfile = unidad distribuíble.
 * Regla: `lib/` no importa nada del CLI host ni de red. Efectos solo vía drivers, sink y DI.
 * Sintaxis: TypeScript erasable-only (sin enum/namespace) — corre con type-stripping de Node ≥22.18
 * y es insumo directo de un futuro `bun compile --aot`.
 */

// ── Pasos (unidad ejecutable) ────────────────────────────────────────────────

/** Paso del IR ya normalizado. `driver` + campos opacos al core según el driver. */
export type Step = {
  driver: string;                    // 'shell' | 'builtin' | 'task-ref' | …
  /** args opacos al core; cada driver interpreta los suyos (shell: {cmd}) */
  args: Record<string, unknown>;
  dir?: string;
  env?: Record<string, string>;
  silent?: boolean;
  /** ignorar SOLO errores de comando (kind exit/timeout); los de motor nunca (DIF #21) */
  ignoreError?: boolean;
  platforms?: string[];              // ['linux/amd64', …] — mismatch ⇒ skip silencioso (success)
  if?: string;                       // plantilla shell: exit≠0 ⇒ skip silencioso (success)
  for?: { var: string };             // se expande en COMPILE (DIF #18)
  timeout?: number;                  // ms — kind 'timeout' (exit 124)
  echo?: string;                     // LogCmd ya resuelto (qué se imprime; puede diferir del cmd real)
};

/** Forma del spec YAML: string de shell, map con cmd, o referencia a otra task. */
export type RawCmd = string | ({ task: string; vars?: Record<string, unknown> } & Record<string, unknown>) | ({ builtin: string; args?: Record<string, unknown> } & Record<string, unknown>);

export type StepSugar = RawCmd | Step;

// ── Tareas (unidad referenciable) ────────────────────────────────────────────

export type Dep = { task: string; vars?: Record<string, unknown>; timeout?: number };
export type RawDep = string | Dep;

export type RunMode = 'always' | 'once' | 'when_changed';

export type Task = {
  name: string;                      // nombre plano (fase 2: namespace via includes)
  desc?: string;
  summary?: string;
  deps?: Dep[];
  cmds?: Step[];
  vars?: Record<string, RawVar>;
  env?: Record<string, string>;
  dir?: string;
  silent?: boolean;
  run?: RunMode;                     // undefined ⇒ default del taskfile
  platforms?: string[];
  if?: string;                       // skip silencioso de la task entera
  aliases?: string[];                // → alias-tasks que delegan (normaliza include aliases)
  ignoreError?: boolean;             // nivel task (schema oficial): aplica a todos sus cmds
  timeout?: number;                  // ms — deadline del FRAME (A2), no del efecto individual
};

export type RawTask = Omit<Task, 'deps' | 'cmds'> & { deps?: RawDep[]; cmds?: StepSugar[] };

// ── Vars ─────────────────────────────────────────────────────────────────────

/** value literal | sh: dinámico (cache por cadena, fase 1 lite) | ref: objeto (fase 2: sin soporte claro) */
export type RawVar = string | number | boolean | unknown[] | { sh: string } | { value: unknown } | Record<string, unknown>;
export type VarValue = string | number | boolean | unknown[] | Record<string, unknown>;

// ── Taskfile ─────────────────────────────────────────────────────────────────

export type Taskfile = {
  version: string;
  vars: Record<string, RawVar>;
  env: Record<string, string>;
  run?: RunMode;
  dotenv?: string[];
  silent?: boolean;                  // cascada de silent a nivel archivo (DIF #25)
  tasks: Record<string, Task>;
};

export type RawTaskfile = Partial<Omit<Taskfile, 'tasks' | 'vars' | 'env' | 'run'>> & {
  tasks?: Record<string, RawTask>;
  vars?: Record<string, RawVar>;
  env?: Record<string, string>;
  run?: RunMode;
};

// ── Ejecución ────────────────────────────────────────────────────────────────

/**
 * Resultado de un step. `kind` ES obligatoria en fallos: el scheduler necesita distinguir
 * error-de-comando (ignore_error aplica) de error-de-motor (nunca aplica).
 */
export type StepResult =
  | { ok: true }
  | { ok: false; kind: 'exit'; exitCode: number; message: string }
  | { ok: false; kind: 'timeout'; exitCode: number; message: string }
  | { ok: false; kind: 'engine'; exitCode: number; message: string };

export type TaskStatus = 'done' | 'failed' | 'skipped-platform' | 'up-to-date';

export type TaskOutcome = { name: string; status: TaskStatus; error?: StepResult & { ok: false } };

/** informe de una corrida: invocations conserva orden y repeticiones; outcomes-por-nombre es conveniencia (B6) */
export type RunReport = { outcomes: Map<string, TaskOutcome>; failed: boolean; invocations?: TaskOutcome[] };

/** Contexto del driver: lo único que un executor puede tocar del mundo. */
export type DriverCtx = {
  /** vars resueltas del task en ejecución (para templates dentro de drivers, p.ej. builtin:write) */
  vars: Record<string, VarValue>;
  dir: string;                       // cwd efectivo (taskfile dir + task dir + step dir ya aplicados)
  platform: string;                  // `${process.platform}/${process.arch}` — inyectable en tests
  fs?: typeof import('node:fs');     // DI para builtins que tocan disco
  /** env resuelto (taskfile→task→step) para drivers de proceso; sin pisar claves del entorno (semántica Task) */
  env?: Record<string, string>;
  spawn?: SpawnFn;                   // DI para drivers que levantan procesos
  /** streaming crudo del efecto (stdout/stderr del hijo) → el loop lo encamina al Sink */
  out?: (stream: 'out' | 'err', chunk: string) => void;
  /** A1: cancelación del efecto en vuelo (failfast / timeout de frame). El driver DEBE respetarla. */
  signal?: AbortSignal;
};

/** Efecto de spawn inyectable (tests: fake; prod: node:child_process.spawn). */
export type SpawnFn = (file: string, args: readonly string[], opts: {
  cwd?: string;
  env?: import('./platform.ts').ProcEnv;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}) => {
  done: Promise<{ code: number | null; signal: string | null; error?: Error }>;
  kill: () => void;
};

export type DriverDeps = {
  spawn?: SpawnFn;                   // shell/sandbox
  builtins?: BuiltinTable;           // builtin
};

/** Contrato único de executor (DESIGN §C). Sin if/else semánticos en el core. */
export type Driver = {
  run: (step: Step, ctx: DriverCtx) => Promise<StepResult>;
  describe: (step: Step, ctx: DriverCtx) => string;   // para --dry / eco LogCmd
};

export type Builtin = {
  doc: string;
  run: (args: Record<string, unknown>, ctx: DriverCtx) => Promise<StepResult>;
};
export type BuiltinTable = Record<string, Builtin>;

// ── Output ───────────────────────────────────────────────────────────────────

export type Sink = {
  /** una línea completa ya formateable; `task` para prefijo/color */
  line: (task: string, stream: 'out' | 'err', text: string) => void;
};
