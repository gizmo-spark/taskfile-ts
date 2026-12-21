/**
 * tssh driver (ADR-022): runs each step's cmd through the ts-sh POSIX interpreter (submodule
 * deps/ts-sh) IN-PROCESS — no bash/unix required (the Windows story). External commands still
 * resolve via PATH (the developer installs git/curl; the interpreter provides POSIX).
 * Loaded lazily by runner.ts only when the taskfile selects `shell: tssh`.
 */
import type { Driver, DriverCtx, Step, StepResult } from '../types.ts';

const stripEol = (s: string): string => (s.endsWith('\n') ? s.slice(0, -1) : s);

export async function createTsshDriver(): Promise<Driver> {
  const { createShell } = await import('../../deps/ts-sh/lib/index.ts');
  return {
    describe: (step) => String((step.args as { cmd?: string }).cmd ?? ''),
    run: async (step: Step, ctx: DriverCtx): Promise<StepResult> => {
      const cmd = String((step.args as { cmd?: string }).cmd ?? '');
      const shell = createShell({
        cwd: ctx.dir,
        env: { ...process.env, ...(ctx.env ?? {}) } as Record<string, string>,
        fs: ctx.fs as never,
        spawn: ctx.spawn as never,
        signal: ctx.signal,
        stdout: { write: (s: string) => { for (const l of stripEol(s).split('\n')) if (l.length) ctx.out?.('out', l); } },
        stderr: { write: (s: string) => { for (const l of stripEol(s).split('\n')) if (l.length) ctx.out?.('err', l); } },
      });
      try {
        const { code } = await shell.run(cmd);
        return code === 0 ? { ok: true } : { ok: false, kind: 'exit', exitCode: code, message: `exit ${code}` };
      } catch (e) {
        return { ok: false, kind: 'engine', exitCode: 1, message: `tssh: ${(e as Error).message}` }; // parse errors = motor
      }
    },
  };
}
