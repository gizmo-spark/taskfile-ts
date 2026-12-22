/**
 * Output writers (ADR-023 manifest): styles for the STDOUT plane of the sink.
 * Oracle probes (3.54, 2026-12-21):
 *   interleaved ⇒ raw lines as they come (ADR-018 default, golden-enforced);
 *   prefixed    ⇒ "[task] line" per stdout line (stderr meta is NEVER prefixed);
 *   group       ⇒ whole blocks per task. Ours flushes at run end in first-seen order —
 *                 go-task flushes per task completion; identical for sequential/dep plans,
 *                 block ORDER may differ under true parallelism (documented in SUPPORT).
 * The meta/stderr channel (cmd echo, colors) belongs to the CLI shell, not to a writer.
 */
import type { Sink } from './types.ts';

export type Writer = {
  write(line: { task: string; text: string }): void;
  flush(): void;
};

/** a writer factory receives the stdout emitter (CLI: process.stdout; tests: a collector) */
export type WriterFactory = (emit: (line: string) => void) => Writer;

export const WRITERS: Record<string, WriterFactory> = {
  interleaved: (emit) => ({ write: (l) => emit(l.text), flush: () => {} }),
  prefixed: (emit) => ({ write: (l) => emit(`[${l.task}] ${l.text}`), flush: () => {} }),
  group: (emit) => {
    const blocks = new Map<string, string[]>();
    return {
      write: (l) => { const b = blocks.get(l.task) ?? []; b.push(l.text); blocks.set(l.task, b); },
      flush: () => { for (const b of blocks.values()) for (const t of b) emit(t); blocks.clear(); },
    };
  },
};

/** wrap a legacy Sink: 'out' lines route through the writer, 'err' stays with the base sink */
export function sinkWithWriter(style: string, base: Sink, emit: (line: string) => void, flushes?: (f: () => void) => void): Sink {
  const w = (WRITERS[style] ?? WRITERS['interleaved']!)(emit);
  flushes?.(() => w.flush());
  return { line: (task, stream, text) => stream === 'out' ? w.write({ task, text }) : base.line(task, stream, text) };
}
