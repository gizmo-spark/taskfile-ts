/** Public API of the engine (what `plugins/` consumes). Every effect enters through injected options. */
export type * from './types.ts';
export { WRITERS, sinkWithWriter, type Writer, type WriterFactory } from './writers.ts';
export { validate, takeWarnings } from './validate.ts';
export { loadFromText, type YamlParse } from './spec.ts';
export { locateYaml, locateDoc, snippetAt, type Locate, type LocateFn } from './locate.ts';
export { findTaskfile } from './find.ts';
export { buildGraph, assertNoStaticCycles } from './graph.ts';
export { compileScope, taskBaseDir, renderStepCompiled, type CompileCtx } from './compile.ts';
export { runFrames, type FramesOpts } from './interpreter/loop.ts';
export { buildTaskPlan, describePlan, type Node } from './interpreter/nodes.ts';
export { STRATEGIES } from './interpreter/strategies.ts';
export { run, parseTargets, quoteArg, type RunOptions, type RunResult } from './runner.ts';
export { createDriverRegistry, shellDriver, builtinDriver, defaultBuiltins, defaultSpawn } from './drivers.ts';
export { render } from './template.ts';
export { SpecError, CycleError, TaskRunError } from './errors.ts';
export { version, UPSTREAM_GO_TASK } from './meta.ts';
