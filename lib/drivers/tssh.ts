/**
 * tssh driver (ADR-022): runs each step's cmd through the ts-sh POSIX interpreter (submodule
 * deps/ts-sh) IN-PROCESS — no bash/unix required (the Windows story). External commands still
 * resolve via PATH (the developer installs git/curl; the interpreter provides POSIX).
 * Loaded lazily by runner.ts only when the taskfile selects `shell: tssh`.
 */
import type { Driver, DriverCtx, Step, StepResult } from '../types.ts';

const stripEol = (s: string): string => (s.endsWith('\n') ? s.slice(0, -1) : s);

/** minimal structural view of an fs module exposing .promises (engine's DI contract) */
type PromisesLike = {
  readFile(p: string, enc: string): Promise<string>;
  writeFile(p: string, d: string): Promise<unknown>;
  appendFile(p: string, d: string): Promise<unknown>;
  mkdir(p: string, o: { recursive?: boolean }): Promise<unknown>;
  readdir(p: string): Promise<string[]>;
  stat(p: string): Promise<{ isFile(): boolean; isDirectory(): boolean }>;
  rename(a: string, b: string): Promise<unknown>;
  copyFile(a: string, b: string): Promise<unknown>;
  rm(p: string, o: { recursive?: boolean; force?: boolean }): Promise<unknown>;
  utimes(p: string, a: unknown, b: unknown): Promise<unknown>;
};

/** createTsshDriver: public seam of this layer (see module header for the why) */

/** createTsshDriver: public seam of this layer (see module header for the why) */
export async function createTsshDriver(): Promise<Driver> {
  const { createShell, nodeFsApi } = await import('../../deps/ts-sh/lib/index.ts');
  return {
    describe: (step) => String((step.args as { cmd?: string }).cmd ?? ''),
    run: async (step: Step, ctx: DriverCtx): Promise<StepResult> => {
      const cmd = String((step.args as { cmd?: string }).cmd ?? '');
      // ctx.fs is the engine's fs module (builtin shape: .promises); ts-sh wants its FsApi.
      const promises = (ctx.fs as unknown as { promises?: PromisesLike } | undefined)?.promises;
      const fsApi = promises
        ? {
            readFile: async (p: string) => promises.readFile(p, 'utf8'),
            writeFile: async (p: string, data: string, o?: { append?: boolean }) => {
              if (o?.append) await promises.appendFile(p, data);
              else await promises.writeFile(p, data);
            },
            mkdir: async (p: string, o?: { recursive?: boolean }) => { await promises.mkdir(p, { recursive: o?.recursive ?? false }); },
            readdir: (p: string) => promises.readdir(p),
            stat: async (p: string) => { try { const st = await promises.stat(p); return { isFile: st.isFile(), isDirectory: st.isDirectory() }; } catch { return undefined; } },
            rename: (a: string, b: string) => promises.rename(a, b),
            copy: async (a: string, b: string) => { await promises.copyFile(a, b); },
            remove: async (p: string, o: { recursive?: boolean; force?: boolean }) => { await promises.rm(p, { recursive: o.recursive, force: o.force }); },
            touch: async (p: string) => {
              const now = new Date();
              try { await promises.utimes(p, now, now); }
              catch (e) { if ((e as { code?: string }).code !== 'ENOENT') throw e; await promises.writeFile(p, ''); }
            },
          }
        : nodeFsApi();
      const shell = createShell({
        cwd: ctx.dir,
        env: { ...process.env, ...(ctx.env ?? {}) } as Record<string, string>,
        fs: fsApi as never,   // structural FsApi; ts-sh types it locally without importing our module shape
        spawn: ctx.spawn as never,   // engine SpawnFn is a structural superset of ts-sh's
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

