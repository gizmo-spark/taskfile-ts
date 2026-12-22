/**
 * Spec loading: YAML (INJECTED parser — the addon brings it from the host CLI via importPackage) → validate.
 * Without an injected parser, the engine cannot read files: it is passed the already-parsed object (tests).
 */
import { validate } from './validate.ts';
import { SpecError } from './errors.ts';
import { locateYaml, snippetAt, type LocateFn } from './locate.ts';
import { expandIncludes } from './includes.ts';
import type { Taskfile } from './types.ts';
import path from 'node:path';

export type YamlParse = (text: string) => unknown;

/** parse+validate a Taskfile text with an injected yaml parser (host brings yaml) */
export function loadFromText(text: string, parseYaml: YamlParse, pathHint = '<inline>', locate?: LocateFn): Taskfile {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new Error(`invalid YAML in ${pathHint}: ${(e as Error).message}`);
  }
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && (raw as Record<string, unknown>).includes !== undefined) {
    raw = expandIncludes(raw as Record<string, unknown>, { parseYaml }, path.dirname(pathHint));
  }
  try {
    return validate(raw, { path: pathHint });
  } catch (e) {
    if (e instanceof SpecError && e.path) {
      const ast = locate?.(text, e.path);
      const at = ast && ast.line ? ast : locateYaml(text, e.path);
      if (at.line) {
        const base = e.message.replace(/ \(in .*\)$/, '');
        throw new SpecError(`${base} — line ${at.line}, col ${at.col}${snippetAt(text, at)}`, e.path, true);
      }
    }
    throw e;
  }
}

