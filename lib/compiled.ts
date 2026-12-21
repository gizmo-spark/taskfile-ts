/** Product of the compile stage: IR per-invocation, immutable during the run (ESPECIFICACION B). */
import type { Dep, ForSpec, RunMode, Step, VarValue } from './types.ts';

export type CompiledStep = Step & {
  /** vars scope for drivers that render (builtin) */
  vars?: Record<string, VarValue>;
  /** present only until expansion; afterwards always undefined */
  for?: ForSpec;
};

export type CompiledTask = {
  name: string;
  deps: Dep[];
  steps: CompiledStep[];
  vars: Record<string, VarValue>;
  dir: string;
  env?: Record<string, string>;
  silent?: boolean;
  platforms?: string[];
  run?: RunMode;
  if?: string;
  ignoreError?: boolean;
};
