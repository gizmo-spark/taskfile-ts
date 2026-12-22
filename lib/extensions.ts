/**
 * THE composition root (ADR-023): every dispatch table the core knows about is assembled HERE.
 * Adding a feature to the engine = register an entry in this manifest (or inject overrides via
 * RunOptions.extensions from the caller) — never edit the algorithmic files (compile/validate/
 * strategies/loop). Order matters: registries are first-match-wins.
 */
import { defaultVarForms, type VarForm } from './compile.ts';
import { defaultBuiltins, builtinDriver, shellDriver } from './drivers.ts';
import { WRITERS } from './writers.ts';
import { STRATEGIES } from './interpreter/strategies.ts';
import { createRegistry } from './registry.ts';
import type { BuiltinTable, Driver } from './types.ts';

export type NodeStrategy = (typeof STRATEGIES)[keyof typeof STRATEGIES];

export type Extensions = {
  varForms: () => VarForm[];                       // shapes a `vars:` value can take
  strategies: Record<string, NodeStrategy>;        // node kind → visitor strategy
  drivers: Record<string, Driver>;                 // step.driver → executor
  writers: Record<string, import('./writers.ts').WriterFactory>;  // output: style → sink formatter
  builtins: BuiltinTable;                          // builtin table behind the builtin driver
};

/** the factory the runner calls; `overrides` merge shallowly (last wins per key) */
export function createExtensions(overrides: Partial<Extensions> = {}): Required<Extensions> {
  const base: Extensions = {
    varForms: defaultVarForms,
    strategies: STRATEGIES,
    drivers: { shell: shellDriver, builtin: builtinDriver(defaultBuiltins()) },
    writers: { ...WRITERS },
    builtins: defaultBuiltins(),
  };
  return {
    varForms: () => [...(overrides.varForms ? overrides.varForms() : []), ...base.varForms()],  // custom first-match wins, defaults intact
    strategies: { ...base.strategies, ...overrides.strategies },
    drivers: { ...base.drivers, ...overrides.drivers },
    writers: { ...base.writers, ...overrides.writers },
    builtins: overrides.builtins ?? base.builtins,
  };
}

