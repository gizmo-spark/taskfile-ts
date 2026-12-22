/**
 * Canonical IR of the engine (mirror of DESIGN §3 / ESPECIFICACION A):
 *   Step = executable unit · Task = referenceable unit · Taskfile = distributable unit.
 * Rule: `lib/` imports nothing from the host CLI nor from the network. Effects only via drivers, sink and DI.
 * Syntax: erasable-only TypeScript (no enum/namespace) — runs with type-stripping of Node ≥22.18
 * and is direct input for a future `bun compile --aot`.
 */

// ── Steps (executable unit) ──────────────────────────────────────────────────

/** Already-normalized IR step. `driver` + fields opaque to the core per driver. */
export type Step = {
  driver: string;                    // 'shell' | 'builtin' | 'task-ref' | …
  /** args opaque to the core; each driver interprets its own (shell: {cmd}) */
  args: Record<string, unknown>;
  dir?: string;
  env?: Record<string, string>;
  silent?: boolean;
  runMode?: RunMode;                 // cmd-level run: (probe: no overrides task fingerprint in 3.54)
  /** cmd-level defer: — planned as an effect, executed LIFO at task close with EXIT_CODE patched in */
  deferred?: boolean;
  /** ignore ONLY command errors (kind exit/timeout); never engine ones (DIF #21) */
  ignoreError?: boolean;
  platforms?: string[];              // ['linux/amd64', …] — mismatch ⇒ silent skip (success)
  if?: string;                       // shell template: exit≠0 ⇒ silent skip (success)
  for?: ForSpec;                     // expanded per-invocation at COMPILE/DISPATCH time (DIF #18); 3.54 oracle: as: replaces ITEM, no KEY, matrix → {{.ITEM.K}}
  timeout?: number;                  // ms — kind 'timeout' (exit 124)
  echo?: string;                     // already-resolved LogCmd (what gets printed; may differ from the real cmd)
};

/** YAML spec shape: shell string, map with cmd, or reference to another task. */
export type RawCmd = string | ({ task: string; vars?: Record<string, unknown> } & Record<string, unknown>) | ({ builtin: string; args?: Record<string, unknown> } & Record<string, unknown>);

export type StepSugar = RawCmd | Step;

// ── Tasks (referenceable unit) ───────────────────────────────────────────────

export type Dep = { task: string; vars?: Record<string, unknown>; timeout?: number };
export type RawDep = string | Dep;

export type RunMode = 'always' | 'once' | 'when_changed';

export type Task = {
  name: string;                      // plain name (phase 2: namespace via includes)
  desc?: string;
  summary?: string;
  deps?: Dep[];
  cmds?: Step[];
  vars?: Record<string, RawVar>;
  env?: Record<string, string>;
  dir?: string;
  silent?: boolean;
  run?: RunMode;                     // undefined ⇒ taskfile default
  platforms?: string[];
  if?: string;                       // silent skip of the whole task
  aliases?: string[];                // → alias-tasks that delegate (normalizes include aliases)
  ignoreError?: boolean;             // task level (official schema): applies to all its cmds
  timeout?: number;                  // ms — deadline of the FRAME (A2), not of the individual effect
  preconditions?: { sh: string; msg?: string }[]; // failing sh = ERROR with msg (vs if: which skips)
  status?: string | string[] | { checksum: string[] }; // scripts: any exit 0 ⇒ up to date; checksum: fingerprint engine
  sources?: string[];                  // ⇒ checksum mode (generates: accepted, informational)
  generates?: string[];
  requires?: { vars?: string[]; optional?: boolean }[];
  failfast?: boolean;                // per-task: cancel siblings of this task's deps
};

export type RawTask = Omit<Task, 'deps' | 'cmds'> & { deps?: RawDep[]; cmds?: StepSugar[] };

// ── Vars ─────────────────────────────────────────────────────────────────────

/** literal value | sh: dynamic (cache per string, phase 1 lite) | ref: object (phase 2: no clear support) */
export type RawVar = string | number | boolean | unknown[] | { sh: string } | { value: unknown } | Record<string, unknown>;
/** resolved status: spec carried by the task node (never re-parsed at run) */
export type StatusSpec = { mode: 'scripts'; sh: string[] } | { mode: 'checksum'; sources: string[]; baseDir: string };

export type ForSpec = { var?: string; split?: string; as?: string; matrix?: Record<string, unknown[]> } | unknown[];

export type VarValue = string | number | boolean | unknown[] | Record<string, unknown>;

// ── Taskfile ─────────────────────────────────────────────────────────────────

export type Taskfile = {
  version: string;
  vars: Record<string, RawVar>;
  env: Record<string, string>;
  run?: RunMode;
  dotenv?: string[];
  shell?: 'bash' | 'tssh';              // dialect: POSIX interpreter in-process (ADR-022)
  output?: string;                      // writer style (ext.writers): interleaved|prefixed|group|custom
  silent?: boolean;                  // silent cascade at file level (DIF #25)
  tasks: Record<string, Task>;
};

export type RawTaskfile = Partial<Omit<Taskfile, 'tasks' | 'vars' | 'env' | 'run'>> & {
  tasks?: Record<string, RawTask>;
  vars?: Record<string, RawVar>;
  env?: Record<string, string>;
  run?: RunMode;
};

// ── Execution ────────────────────────────────────────────────────────────────

/**
 * Result of a step. `kind` IS mandatory on failures: the scheduler needs to distinguish
 * command errors (ignore_error applies) from engine errors (it never applies).
 */
export type StepResult =
  | { ok: true }
  | { ok: false; kind: 'exit'; exitCode: number; message: string }
  | { ok: false; kind: 'timeout'; exitCode: number; message: string }
  | { ok: false; kind: 'engine'; exitCode: number; message: string };

export type TaskStatus = 'done' | 'failed' | 'skipped-platform' | 'up-to-date';

export type TaskOutcome = { name: string; status: TaskStatus; error?: StepResult & { ok: false } };

/** report of a run: invocations keeps order and repetitions; outcomes-per-name is convenience (B6) */
export type RunReport = { outcomes: Map<string, TaskOutcome>; failed: boolean; invocations?: TaskOutcome[] };

/** Driver context: the only thing an executor may touch of the world. */
export type DriverCtx = {
  /** resolved vars of the running task (for templates inside drivers, e.g. builtin:write) */
  vars: Record<string, VarValue>;
  dir: string;                       // effective cwd (taskfile dir + task dir + step dir already applied)
  platform: string;                  // `${process.platform}/${process.arch}` — injectable in tests
  fs?: typeof import('node:fs');     // DI for builtins that touch disk
  /** resolved env (taskfile→task→step) for process drivers; without overwriting environment keys (Task semantics) */
  env?: Record<string, string>;
  spawn?: SpawnFn;                   // DI for drivers that spawn processes
  /** raw streaming of the effect (child stdout/stderr) → the loop routes it to the Sink */
  out?: (stream: 'out' | 'err', chunk: string) => void;
  /** A1: cancellation of the in-flight effect (failfast / frame timeout). The driver MUST honor it. */
  signal?: AbortSignal;
};

/** Injectable spawn effect (tests: fake; prod: node:child_process.spawn). */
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

/** Single executor contract (DESIGN §C). No semantic if/else in the core. */
export type Driver = {
  run: (step: Step, ctx: DriverCtx) => Promise<StepResult>;
  describe: (step: Step, ctx: DriverCtx) => string;   // for --dry / LogCmd echo
};

export type Builtin = {
  doc: string;
  run: (args: Record<string, unknown>, ctx: DriverCtx) => Promise<StepResult>;
};
export type BuiltinTable = Record<string, Builtin>;

// ── Output ───────────────────────────────────────────────────────────────────

export type Sink = {
  /** one complete, already-formatable line; `task` for prefix/color */
  line: (task: string, stream: 'out' | 'err', text: string) => void;
};
