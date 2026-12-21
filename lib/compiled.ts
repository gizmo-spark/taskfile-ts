/** Producto de la etapa compile: IR por-invocación, inmutable durante la corrida (ESPECIFICACION B). */
import type { Dep, RunMode, Step, VarValue } from './types.ts';

export type CompiledStep = Step & {
  /** scope de vars para drivers que renderizan (builtin) */
  vars?: Record<string, VarValue>;
  /** presente solo hasta la expansión; después siempre undefined */
  for?: { var: string };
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
