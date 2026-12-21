/**
 * Includes (fase 2, ESPECIFICACION G — simplified a un nivel de profundidad por ahora):
 * DAG de archivos con namespacing por REESCRITURA (`ns:task` en deps/cmds internos, `:abs` escapa),
 * alias `ns` → `ns:default`, `optional: true` tolera ausencia del archivo.
 * Trabaja sobre el objeto RAW (pre-validate): el merge produce un taskfile plano que validate normaliza.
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
      if (typeof d === 'string') return d.startsWith(':') ? d.slice(1) : `${ns}:${d}`;   // forma string: validate la normaliza después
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

export function expandIncludes(raw: RawObj, opts: IncludeOpts, baseDir: string): RawObj {
  const seen = opts.seen ?? new Set<string>();
  const out = { ...raw, tasks: { ...((raw.tasks as RawObj | undefined) ?? {}) } } as RawObj & { tasks: RawObj };
  delete out.includes;   // ya expandido: el merged no debe traer la clave
  const includes = raw.includes as Record<string, unknown> | undefined;
  if (!includes || typeof includes !== 'object') return out;

  for (const [ns, entryRaw] of Object.entries(includes)) {
    const entry: RawObj = typeof entryRaw === 'string' ? { taskfile: entryRaw } : (entryRaw as RawObj);
    const fileRel = String(entry.taskfile ?? entry.file ?? '');
    if (!fileRel) throw new SpecError(`include "${ns}" sin taskfile:`, `includes.${ns}`);
    const expanded = expandHome(fileRel);
    const full = path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
    if (!existsSync(full)) {
      if (entry.optional) continue;
      throw new SpecError(`taskfile del include "${ns}" no existe: ${full}`, `includes.${ns}`);
    }
    if (seen.has(full)) throw new SpecError(`include recursivo de ${full}`, `includes.${ns}`);
    seen.add(full);

    const childRaw = opts.parseYaml(readFileSync(full, 'utf8')) as RawObj;
    if (String(childRaw.version ?? '') !== String(raw.version ?? '')) {
      throw new SpecError(`version del incluido (${String(childRaw.version)}) debe coincidir exactamente con la del padre (${String(raw.version)})`, `includes.${ns}`);
    }
    const child = expandIncludes(childRaw, { ...opts, seen }, path.dirname(full));
    const childTasks = (child.tasks as RawObj | undefined) ?? {};

    for (const [name, taskRaw] of Object.entries(childTasks)) {
      const flat = name.includes(':') ? name : `${ns}:${name}`;   // includes anidados: ns padre ya reescrito
      const task = (taskRaw && typeof taskRaw === 'object' && !Array.isArray(taskRaw)) ? structuredClone(taskRaw) as RawObj : taskRaw;
      if (task && typeof task === 'object' && !Array.isArray(task)) rewriteRefs(task as RawObj, ns);
      if (out.tasks[flat]) throw new SpecError(`colisión de task "${flat}" entre includes`, `includes.${ns}`);
      out.tasks[flat] = task;
    }
    // alias: ns y cada aliases[] → task que delega a ns:default
    const defaultName = `${ns}:default`;
    const aliasNames = [ns, ...(Array.isArray(entry.aliases) ? entry.aliases.map(String) : [])];
    if (out.tasks[defaultName]) {
      for (const alias of aliasNames) {
        if (!out.tasks[alias]) out.tasks[alias] = { desc: (entry.desc as string | undefined) ?? `alias → ${defaultName}`, cmds: [{ task: defaultName }] };
      }
    }
  }
  return out;
}
