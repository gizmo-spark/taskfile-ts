/**
 * THE composition root (ADR-023): every dispatch table the core knows about is assembled HERE.
 * Adding a feature to the engine = register an entry in this manifest (or inject overrides via
 * RunOptions.extensions from the caller) — never edit the algorithmic files (compile/validate/
 * handlers/loop). Order matters: registries are first-match-wins.
 */
import { defaultVarResolvers, type VarResolver } from './compile.ts';
import { defaultBuiltins, builtinDriver, shellDriver } from './drivers.ts';
import { WRITERS } from './writers.ts';
import { isStale, pendingChecksum, writeStoredChecksum, type FingerprintApi } from './fingerprint.ts';
import { HANDLERS } from './interpreter/handlers.ts';
import { createRegistry } from './registry.ts';
import type { BuiltinTable, Driver } from './types.ts';

export type NodeStrategy = (typeof HANDLERS)[keyof typeof HANDLERS];

export const DEFAULT_FINGERPRINT: FingerprintApi = { isStale, pending: pendingChecksum, persist: writeStoredChecksum };

export type Extensions = {
  varResolvers: () => VarResolver[];                       // shapes a `vars:` value can take
  handlers: Record<string, NodeStrategy>;        // node kind → visitor handler
  drivers: Record<string, Driver>;                 // step.driver → executor
  writers: Record<string, import('./writers.ts').WriterFactory>;  // output: style → sink formatter
  fingerprint: FingerprintApi;                     // .task/ checksum engine (handlers see ONLY this API)
  builtins: BuiltinTable;                          // builtin table behind the builtin driver
};

/** the factory the runner calls; `overrides` merge shallowly (last wins per key) */
export function createExtensions(overrides: Partial<Extensions> = {}): Required<Extensions> {
  const base: Extensions = {
    varResolvers: defaultVarResolvers,
    handlers: HANDLERS,
    drivers: { shell: shellDriver, builtin: builtinDriver(defaultBuiltins()) },
    writers: { ...WRITERS },
    fingerprint: DEFAULT_FINGERPRINT,
    builtins: defaultBuiltins(),
  };
  return {
    varResolvers: () => [...(overrides.varResolvers ? overrides.varResolvers() : []), ...base.varResolvers()],  // custom first-match wins, defaults intact
    handlers: { ...base.handlers, ...overrides.handlers },
    drivers: { ...base.drivers, ...overrides.drivers },
    writers: { ...base.writers, ...overrides.writers },
    fingerprint: { ...base.fingerprint, ...overrides.fingerprint },
    builtins: overrides.builtins ?? base.builtins,
  };
}

