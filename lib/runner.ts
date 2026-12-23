/**
 * Runner: engine facade. Composes spec + targets + options → scheduler → report.
 * A CLI front-end only builds `RunOptions` and formats the result.
 */
import { createDriverRegistry } from './drivers.ts';
import { createExtensions } from './extensions.ts';
import { sinkWithWriter } from './writers.ts';
import { assertNoStaticCycles, buildGraph } from './graph.ts';
import { runFrames } from './interpreter/loop.ts';
import { findTaskfile } from './find.ts';
import { loadDotenv } from './dotenv.ts';
import { loadFromText, type YamlParse } from './spec.ts';
import type { LocateFn } from './locate.ts';
import type { BuiltinTable, Dep, Driver, RunReport, Sink, SpawnFn, Taskfile, VarValue } from './types.ts';

export type TargetSpec = Dep & { raw: string };

/** `task a b K=V -- x y` (Task shape, DIF #20): tokens = targets, K=V = global vars, post-`--` = CLI_ARGS */
export function parseTargets(tokens: string[]): { targets: TargetSpec[]; cliVars: Record<string, string>; cliArgs: string[] } {
  const dash = tokens.indexOf('--');
  const head = dash === -1 ? tokens : tokens.slice(0, dash);
  const cliArgs = dash === -1 ? [] : tokens.slice(dash + 1);
  const targets: TargetSpec[] = [];
  const cliVars: Record<string, string> = {};
  for (const tok of head) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      const eq = tok.indexOf('=');
      cliVars[tok.slice(0, eq)] = tok.slice(eq + 1);
    } else {
      targets.push({ task: tok, vars: {}, raw: tok });
    }
  }
  return { targets, cliVars, cliArgs };
}

/** bash-style re-quote for CLI_ARGS (single-quote with '' inside) */
export function quoteArg(a: string): string {
  return `'${a.replace(/'/g, `'\\''`)}'`;
}

export type RunOptions = {
  taskfile?: Taskfile;                    // direct programming (tests)
  file?: string;                          // explicit path
  cwd?: string;                           // search root
  parseYaml?: YamlParse;                  // injected (the addon brings `yaml` from the host CLI)
  locate?: LocateFn;                      // optional real AST ranges (fallback: heuristic locateYaml)
  tokens: string[];                       // post-command args (Task shape)
  sink: Sink;
  platform?: string;
  spawn?: SpawnFn;
  fs?: typeof import('node:fs');
  drivers?: Record<string, Driver>;       // extension: extra drivers over the base registry
  builtins?: BuiltinTable;                // alias of extensions.builtins
  extensions?: Partial<import('./extensions.ts').Extensions>;  // ADR-023: register without editing core                // extension: own builtins table
  dry?: boolean;
  output?: string;                    // --output: beats taskfile output:; resolved against ext.writers
  force?: boolean;                      // --force/--force-all: corre aunque el fingerprint diga fresh
  statusOnly?: boolean;                 // --status: informa frescura sin ejecutar (exit 0 fresh / 1 stale)
  strictVars?: boolean;
  failfast?: boolean;
  parallel?: boolean;                     // only CLI targets (deps are always parallel)
  concurrency?: number;
  maxCallsPerName?: number;          // anti-recursion guard (default 1000)
  silent?: boolean;
  silentTasks?: string[];
  exitCodePassthrough?: boolean;          // -x: real child status vs symbolic
  trace?: (ev: import('./interpreter/loop.ts').TraceEvent) => void;  // ⚙️ loop traces (web/sim)
  hooks?: Record<string, (ev: import('./interpreter/loop.ts').TraceEvent) => void>;  // A3 listeners (ADR-011)
};

export type RunResult = { report: RunReport; exitCode: number; taskfile: Taskfile; usedFile?: string };

/** engine entrypoint: load→validate→compile→loop→report; every effect enters via opts (DI) */
export async function run(opts: RunOptions): Promise<RunResult> {
  let taskfile = opts.taskfile;
  let usedFile: string | undefined;
  if (!taskfile) {
    const found = findTaskfile(opts.file, opts.cwd ?? process.cwd());
    if (!found) throw new Error('No Taskfile.yml/.yaml found (try --file, or create one — see examples/).');
    taskfile = loadFromText(found.text, opts.parseYaml ?? (() => { throw new Error('parseYaml not injected: the addon must bring `yaml` from the host CLI'); }), found.path, opts.locate);
    usedFile = found.path;
  }
  assertNoStaticCycles(taskfile);
  buildGraph(taskfile);   // validates that the deps/task-ref targets exist (SpecError if not)

  const { targets, cliVars, cliArgs } = parseTargets(opts.tokens);
  if (targets.length === 0) {
    // Task semantics: without a target it runs "default" if it exists
    if (taskfile.tasks.default) targets.push({ task: 'default', vars: {}, raw: 'default' });
    else throw new Error(`no target; available: ${Object.keys(taskfile.tasks).slice(0, 8).join(', ') || '(empty taskfile)'}`);
  }

  // K=V from CLI → TASKFILE vars (layer 4 — below each task's vars:, DIF #6)
  taskfile = { ...taskfile, vars: { ...taskfile.vars, ...cliVars } };

  // root dotenv: feeds the child ENV (the driver already avoids overwriting existing keys)
  if (taskfile.dotenv?.length) {
    taskfile = { ...taskfile, env: { ...loadDotenv(taskfile.dotenv), ...taskfile.env } };
  }

  const ext = createExtensions(opts.extensions);
  // ADR-023 pipeline stage: the OUTPUT style lives in the engine now (ext.writers registry),
  // applied to whatever sink the caller provided; 'interleaved' (ADR-018 default) is a no-op.
  const style = String(opts.output ?? taskfile.output ?? 'interleaved');
  let flushSink = () => {};
  const sink = ext.writers[style] && style !== 'interleaved'
    ? sinkWithWriter(style, opts.sink, ext.writers, (fn) => { flushSink = fn; })
    : opts.sink;
  let shell = ext.drivers.shell;
  if (taskfile.shell === 'tssh') {
    const { createTsshDriver } = await import('./drivers/tssh.ts');
    shell = await createTsshDriver();
  }
  const registry = createDriverRegistry({
    ...ext.drivers,
    shell: shell ?? ext.drivers.shell!,
    builtin: ext.drivers.builtin!,
    ...(opts.drivers ?? {}),
  });

  const rootDir = usedFile ? (usedFile.slice(0, usedFile.lastIndexOf('/')) || '/') : (opts.cwd ?? process.cwd());
  const framesOpts = {
    platform: opts.platform ?? `${process.platform}/${process.arch}`,
    sink,
    rootDir,
    registry,
    specialsBase: {
      TASK: targets[0]?.task ?? '',
      TASKFILE: usedFile ?? '<inline>',
      TASKFILE_DIR: rootDir,
      ROOT_DIR: rootDir,
      USER_WORKING_DIR: opts.cwd ?? process.cwd(),
      CLI_ARGS: cliArgs.map(quoteArg).join(' '),
      CLI_ARGS_LIST: cliArgs,
      VERSION: '3',
    } as Record<string, VarValue>,
    dry: opts.dry,
    force: opts.force,
    statusOnly: opts.statusOnly,
    strictVars: opts.strictVars,
    failfast: opts.failfast,
    targetParallel: opts.parallel,
    concurrency: opts.concurrency,
    maxCallsPerName: opts.maxCallsPerName,
    silent: opts.silent,
    silentTasks: new Set(opts.silentTasks ?? []),
    spawn: opts.spawn,
    fs: opts.fs,
  };

  const report = await runFrames(targets, { ...framesOpts, taskfile, trace: opts.trace, hooks: opts.hooks, handlers: ext.handlers, varResolvers: ext.varResolvers(), fingerprint: ext.fingerprint });
  flushSink();
  let exitCode = 0;
  for (const outcome of report.invocations ?? report.outcomes.values()) {   // B6: invocation order
    if (outcome.status === 'failed') {
      exitCode = opts.exitCodePassthrough && outcome.error?.kind === 'exit' ? outcome.error.exitCode : 1;
      break;
    }
  }
  return { report, exitCode, taskfile, usedFile };
}

