/**
 * Runner: fachada del motor. Compone spec + objetivos + opciones → scheduler → informe.
 * Un CLI front-end solo construye `RunOptions` y formatea el resultado.
 */
import { builtinDriver, createDriverRegistry, defaultBuiltins, shellDriver } from './drivers.ts';
import { assertNoStaticCycles, buildGraph } from './graph.ts';
import { runFrames } from './interpreter/loop.ts';
import { findTaskfile } from './find.ts';
import { loadDotenv } from './dotenv.ts';
import { loadFromText, type YamlParse } from './spec.ts';
import type { LocateFn } from './locate.ts';
import type { BuiltinTable, Dep, Driver, RunReport, Sink, SpawnFn, Taskfile, VarValue } from './types.ts';

export type TargetSpec = Dep & { raw: string };

/** `task a b K=V -- x y` (forma Task, DIF #20): tokens = targets, K=V = vars globales, post-`--` = CLI_ARGS */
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

/** re-quote estilo bash para CLI_ARGS (single-quote con '' adentro) */
export function quoteArg(a: string): string {
  return `'${a.replace(/'/g, `'\\''`)}'`;
}

export type RunOptions = {
  taskfile?: Taskfile;                    // programación directa (tests)
  file?: string;                          // path explícito
  cwd?: string;                           // raíz de búsqueda
  parseYaml?: YamlParse;                  // inyectado (el addon trae `yaml` del CLI host)
  locate?: LocateFn;                      // rangos AST reales opcionales (fallback: heurístico locateYaml)
  tokens: string[];                       // args post-comando (forma Task)
  sink: Sink;
  platform?: string;
  spawn?: SpawnFn;
  fs?: typeof import('node:fs');
  drivers?: Record<string, Driver>;       // extensión: drivers extra sobre el registro base
  builtins?: BuiltinTable;                // extensión: tabla de builtins propia
  dry?: boolean;
  strictVars?: boolean;
  failfast?: boolean;
  parallel?: boolean;                     // solo targets de CLI (deps siempre son paralelos)
  concurrency?: number;
  maxCallsPerName?: number;          // guard anti-recursión (default 1000)
  silent?: boolean;
  silentTasks?: string[];
  exitCodePassthrough?: boolean;          // -x: status real del hijo vs simbólico
  trace?: (ev: import('./interpreter/loop.ts').TraceEvent) => void;  // ⚙️ trazas del loop (web/sim)
  hooks?: Record<string, (ev: import('./interpreter/loop.ts').TraceEvent) => void>;  // A3 oyentes (ADR-011)
};

export type RunResult = { report: RunReport; exitCode: number; taskfile: Taskfile; usedFile?: string };

export async function run(opts: RunOptions): Promise<RunResult> {
  let taskfile = opts.taskfile;
  let usedFile: string | undefined;
  if (!taskfile) {
    const found = findTaskfile(opts.file, opts.cwd ?? process.cwd());
    if (!found) throw new Error('No se encontró Taskfile.yml/.yaml (probá --file, o creá uno — ver examples/).');
    taskfile = loadFromText(found.text, opts.parseYaml ?? (() => { throw new Error('parseYaml no inyectado: el addon debe traer `yaml` del CLI host'); }), found.path, opts.locate);
    usedFile = found.path;
  }
  assertNoStaticCycles(taskfile);
  buildGraph(taskfile);   // valida que existan los targets de deps/task-refs (SpecError si no)

  const { targets, cliVars, cliArgs } = parseTargets(opts.tokens);
  if (targets.length === 0) {
    // semántica Task: sin target corre "default" si existe
    if (taskfile.tasks.default) targets.push({ task: 'default', vars: {}, raw: 'default' });
    else throw new Error(`no hay target; disponibles: ${Object.keys(taskfile.tasks).slice(0, 8).join(', ') || '(taskfile vacío)'}`);
  }

  // K=V de CLI → vars del TASKFILE (capa 4 — por debajo de vars: de cada task, DIF #6)
  taskfile = { ...taskfile, vars: { ...taskfile.vars, ...cliVars } };

  // dotenv raíz: alimenta el ENV del hijo (el driver ya evita pisar claves existentes)
  if (taskfile.dotenv?.length) {
    taskfile = { ...taskfile, env: { ...loadDotenv(taskfile.dotenv), ...taskfile.env } };
  }

  const registry = createDriverRegistry({
    shell: shellDriver,
    builtin: builtinDriver(opts.builtins ?? defaultBuiltins()),
    ...(opts.drivers ?? {}),
  });

  const rootDir = usedFile ? (usedFile.slice(0, usedFile.lastIndexOf('/')) || '/') : (opts.cwd ?? process.cwd());
  const framesOpts = {
    platform: opts.platform ?? `${process.platform}/${process.arch}`,
    sink: opts.sink,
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

  const report = await runFrames(targets, { ...framesOpts, taskfile, trace: opts.trace, hooks: opts.hooks });
  let exitCode = 0;
  for (const outcome of report.invocations ?? report.outcomes.values()) {   // B6: orden de invocación
    if (outcome.status === 'failed') {
      exitCode = opts.exitCodePassthrough && outcome.error?.kind === 'exit' ? outcome.error.exitCode : 1;
      break;
    }
  }
  return { report, exitCode, taskfile, usedFile };
}
