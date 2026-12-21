/**
 * Capa de plataforma (ADR-019): el motor debe correr en Node ≥22.18 Y en Bun sin if de runtime.
 * Todo lo demás es estructuralmente portable: `node:child_process|fs|path` los implementa Bun,
 * setTimeout/AbortController/promises son estándar, y TS se borra antes de ejecutar. Este módulo
 * concentra las UNICAS cosas que podrían divergir: el tipo de entorno y la detección del runtime.
 * (Si Bun expone alguna vez gap real de spawn, se aísla acá — nunca dentro de drivers/loop.)
 */

/** entorno de proceso agnóstico (equivale a NodeJS.ProcessEnv sin el namespace global) */
export type ProcEnv = Record<string, string | undefined>;

export type Runtime = 'node' | 'bun' | 'unknown';

export function detectRuntime(): Runtime {
  const v = globalThis as { Bun?: unknown; process?: { versions?: { node?: string } } };
  if (v.Bun) return 'bun';
  return v.process?.versions?.node ? 'node' : 'unknown';
}

/** versión de runtime para el error de arranque (Node strip / bun nativo TS) */
export function runtimeVersion(): string {
  const p = (globalThis as { process?: { version?: string } }).process;
  return `${detectRuntime()} ${p?.version ?? '?'}`;
}
