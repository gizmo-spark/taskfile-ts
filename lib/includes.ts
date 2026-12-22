/**
 * Includes (phase 2, ESPECIFICACION G — simplified to one level of depth for now):
 * file DAG with namespacing by REWRITE (`ns:task` in deps/internal cmds, `:abs` escapes),
 * alias `ns` → `ns:default`, `optional: true` tolerates a missing file.
 * Works on the RAW object (pre-validate): the merge produces a flat taskfile that validate normalizes.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expandHome } from './dotenv.ts';
import { SpecError } from './errors.ts';
import type { YamlParse } from './spec.ts';

type RawObj = Record<string, unknown>;

export type IncludeOpts = { parseYaml: YamlParse; seen?: Set<string> };

function rewriteRefs(task: RawObj, ns: string): void {
  const prefixName = (name: string): string => (name.startsWith(':') ? name.slice(1) : `${ns}:${name}`);
  const deps = task.deps;
  if (Array.isArray(deps)) {
    task.deps = deps.map((d) => {
      if (typeof d === 'string') return d.startsWith(':') ? d.slice(1) : `${ns}:${d}`;   // string form: validate normalizes it later
      if (d && typeof d === 'object' && !Array.isArray(d) && typeof (d as RawObj).task === 'string') return { ...(d as RawObj), task: prefixName(String((d as RawObj).task)) };
      return d;
    });
  }
  const cmds = task.cmds;
  if (Array.isArray(cmds)) {
    task.cmds = cmds.map((c) => {
      if (c && typeof c === 'object' && !Array.isArray(c) && typeof (c as RawObj).task === 'string') {
        return { ...(c as RawObj), task: prefixName(String((c as RawObj).task)) };
      }
      return c;
    });
  }
}

/** expandIncludes: public seam of this layer (see module header for the why) */

/** expandIncludes: public seam of this layer (see module header for the why) */
export function expandIncludes(raw: RawObj, opts: IncludeOpts, baseDir: string): RawObj {
  const seen = opts.seen ?? new Set<string>();
  const out = { ...raw, tasks: { ...((raw.tasks as RawObj | undefined) ?? {}) } } as RawObj & { tasks: RawObj };
  delete out.includes;   // already expanded: the merged output must not carry the key
  const includes = raw.includes as Record<string, unknown> | undefined;
  if (!includes || typeof includes !== 'object') return out;

  for (const [ns, entryRaw] of Object.entries(includes)) {
    const entry: RawObj = typeof entryRaw === 'string' ? { taskfile: entryRaw } : (entryRaw as RawObj);
    const fileRel = String(entry.taskfile ?? entry.file ?? '');
    if (!fileRel) throw new SpecError(`include "${ns}" without taskfile:`, `includes.${ns}`);
    const expanded = expandHome(fileRel);
    const full = path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
    if (!existsSync(full)) {
      if (entry.optional) continue;
      throw new SpecError(`taskfile of include "${ns}" does not exist: ${full}`, `includes.${ns}`);
    }
    if (seen.has(full)) throw new SpecError(`recursive include of ${full}`, `includes.${ns}`);
    seen.add(full);

    const childRaw = opts.parseYaml(readFileSync(full, 'utf8')) as RawObj;
    if (String(childRaw.version ?? '') !== String(raw.version ?? '')) {
      throw new SpecError(`version of the included file (${String(childRaw.version)}) must match exactly the parent's (${String(raw.version)})`, `includes.${ns}`);
    }
    const child = expandIncludes(childRaw, { ...opts, seen }, path.dirname(full));
    const childTasks = (child.tasks as RawObj | undefined) ?? {};

    // include dir: (go-task parity) — base for EVERY included task; a task's own dir:
    // composes on top of it (resolveDir passes absolute paths through)
    const includeDir = entry.dir ? (path.isAbsolute(String(entry.dir)) ? String(entry.dir) : path.resolve(baseDir, String(entry.dir))) : undefined;
    for (const [name, taskRaw] of Object.entries(childTasks)) {
      const flat = name.includes(':') ? name : `${ns}:${name}`;   // nested includes: parent ns already rewritten
      const task = (taskRaw && typeof taskRaw === 'object' && !Array.isArray(taskRaw)) ? structuredClone(taskRaw) as RawObj : taskRaw;
      if (includeDir && task && typeof task === 'object' && !Array.isArray(task)) {
        const own = (task as RawObj).dir ? String((task as RawObj).dir) : undefined;
        (task as RawObj).dir = own ? (own.startsWith('/') ? own : `${includeDir}/${own}`) : includeDir;
      }
      if (task && typeof task === 'object' && !Array.isArray(task)) rewriteRefs(task as RawObj, ns);
      if (out.tasks[flat]) throw new SpecError(`task "${flat}" collision between includes`, `includes.${ns}`);
      out.tasks[flat] = task;
    }
    // alias: ns and each aliases[] → task that delegates to ns:default
    const defaultName = `${ns}:default`;
    const aliasNames = [ns, ...(Array.isArray(entry.aliases) ? entry.aliases.map(String) : [])];
    // alias como namespace alternativo: `alias:task` delega en `ns:task` (go-task)
    for (const alias of aliasNames) {
      for (const name of Object.keys(childTasks)) {
        const flat = `${alias}:${name}`;
        if (!out.tasks[flat]) out.tasks[flat] = { desc: `alias → ${ns}:${name}`, cmds: [{ task: `${ns}:${name}` }] };
      }
    }
    if (out.tasks[defaultName]) {
      for (const alias of aliasNames) {
        if (!out.tasks[alias]) out.tasks[alias] = { desc: (entry.desc as string | undefined) ?? `alias → ${defaultName}`, cmds: [{ task: defaultName }] };
      }
    }
  }
  return out;
}

