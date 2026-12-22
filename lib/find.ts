/** Taskfile search upward, Task style: exact `--file`, or Taskfile.{yml,yaml} from cwd. */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export type Found = { path: string; text: string };

/** upward search for Taskfile.yml/.yaml, go-task precedence order */
export function findTaskfile(explicit?: string, cwd: string = process.cwd()): Found | null {
  if (explicit) {
    const full = path.resolve(cwd, explicit);
    if (!existsSync(full)) throw new Error(`requested taskfile does not exist: ${full}`);
    return { path: full, text: readFileSync(full, 'utf8') };
  }
  let dir = path.resolve(cwd);
  for (;;) {
    for (const name of ['Taskfile.yml', 'Taskfile.yaml', 'taskfile.yml', 'taskfile.yaml']) {
      const full = path.join(dir, name);
      if (existsSync(full)) return { path: full, text: readFileSync(full, 'utf8') };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

