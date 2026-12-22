/**
 * Platform layer (ADR-019): the engine must run on Node ≥22.18 AND on Bun without runtime ifs.
 * Everything else is structurally portable: `node:child_process|fs|path` are implemented by Bun,
 * setTimeout/AbortController/promises are standard, and TS is erased before execution. This module
 * concentrates the ONLY things that could diverge: the environment type and runtime detection.
 * (If Bun ever exposes a real spawn gap, it gets isolated here — never inside drivers/loop.)
 */

/** process environment agnostic (equivalent to NodeJS.ProcessEnv without the global namespace) */
export type ProcEnv = Record<string, string | undefined>;

export type Runtime = 'node' | 'bun' | 'unknown';

/** detectRuntime: public seam of this layer (see module header for the why) */

/** detectRuntime: public seam of this layer (see module header for the why) */
export function detectRuntime(): Runtime {
  const v = globalThis as { Bun?: unknown; process?: { versions?: { node?: string } } };
  if (v.Bun) return 'bun';
  return v.process?.versions?.node ? 'node' : 'unknown';
}

/** runtime version for the startup error (Node strip / bun native TS) */
export function runtimeVersion(): string {
  const p = (globalThis as { process?: { version?: string } }).process;
  return `${detectRuntime()} ${p?.version ?? '?'}`;
}

