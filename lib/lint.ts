/**
 * Self-hosted recipe linter (⚙️) — the same YAML recipe shape used across the ecosystem
 * ({profiles,rules}/*.yaml), reimplemented here so this repo lints itself without any host CLI.
 * Rule types: required_paths (project-level), text_forbidden, import_forbidden.
 * Design notes (research/REVIEW.md): scopes need BOTH one-level and deep glob variants
 * (lib/x.ts and lib/deep/x.ts patterns) — the deep glob means "any nesting level",
 */
import fs from 'node:fs';
import path from 'node:path';
import type { YamlParse } from './spec.ts';

export type LintRule = {
  id: string;
  type: 'required_paths' | 'text_forbidden' | 'import_forbidden';
  severity?: string;
  message?: string;
  paths?: string[];
  any_of?: string[][];
  scope?: string | string[];
  exclude?: string | string[];
  pattern?: string;
  flags?: string;
  imports?: string[];
};

export type LintProfile = { id: string; language?: string; kind?: string; rules?: string[]; extensions?: string[] };
export type Violation = { code: string; severity: string; file: string; line: number; column: number; message: string };
export type LintResult = { status: 'ok' | 'fail'; violations: Violation[]; summary: { errors: number; warnings: number; total: number }; profile: string };

const IGNORED = new Set(['node_modules', '.git', 'dist', '.task', 'out']);

function globRegex(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] ?? '';
    if (ch === '*' && glob[i + 1] === '*') { out += '(?:.*/)?'; i++; }
    else if (ch === '*') out += '[^/]*';
    else out += /[\\^$+?.()|[\]{}]/.test(ch) ? `\\${ch}` : ch;
  }
  return new RegExp(`^${out}$`);
}

function matches(file: string, scope?: string | string[], exclude?: string | string[]): boolean {
  const exc = ([] as string[]).concat(exclude ?? []);
  if (exc.some((g) => globRegex(g).test(file))) return false;
  const inc = ([] as string[]).concat(scope ?? ['**']);
  return inc.some((g) => globRegex(g).test(file));
}

function walk(root: string, exts: Set<string>, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IGNORED.has(entry.name)) out.push(...walk(root, exts, path.join(prefix, entry.name)));
    } else if (exts.has(path.extname(entry.name))) {
      out.push(path.join(prefix, entry.name).replaceAll('\\', '/'));
    }
  }
  return out;
}

function lineCol(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  return { line: before.split('\n').length, column: before.length - (before.lastIndexOf('\n') + 1) + 1 };
}

function loadRecipes(dir: string, parse: YamlParse): { profiles: Map<string, LintProfile>; rules: Map<string, LintRule> } {
  const profiles = new Map<string, LintProfile>();
  const rules = new Map<string, LintRule>();
  const read = (sub: string): Array<Record<string, unknown>> => {
    const full = path.join(dir, sub);
    if (!fs.existsSync(full)) return [];
    return fs.readdirSync(full).filter((f) => /\.ya?ml$/.test(f)).map((f) => parse(fs.readFileSync(path.join(full, f), 'utf8')) as Record<string, unknown>);
  };
  for (const doc of read('profiles')) {
    const p = doc as unknown as LintProfile;
    if (p?.id) profiles.set(p.id, p);
  }
  for (const doc of read('rules')) for (const r of (doc as { rules?: LintRule[] }).rules ?? []) if (r?.id) rules.set(r.id, r);
  return { profiles, rules };
}

export function lintProject(root: string, { profileId, recipesDir, parse }: { profileId: string; recipesDir: string; parse: YamlParse }): LintResult {
  const { profiles, rules } = loadRecipes(recipesDir, parse);
  const profile = profiles.get(profileId);
  if (!profile) throw new Error(`lint: profile not found: ${profileId} (available: ${[...profiles.keys()].join(', ') || 'none'})`);
  const exts = new Set((profile.extensions ?? ['.ts', '.js', '.mjs', '.yml', '.yaml']).map((e) => String(e).startsWith('.') ? String(e) : `.${e}`));
  const violations: Violation[] = [];
  const add = (rule: LintRule, file: string, offsetOrLine: number, message: string, column = 1): void => {
    violations.push({ code: rule.id, severity: (rule.severity ?? 'error').toLowerCase(), file, line: offsetOrLine, column, message });
  };
  const files = walk(root, new Set([...exts, '.yml', '.yaml', '.md']));

  for (const ruleId of profile.rules ?? []) {
    const rule = rules.get(ruleId);
    if (!rule) continue;
    if (rule.type === 'required_paths') {
      const exists = (p: string): boolean => p.includes('*') ? files.length > 0 && fs.existsSync(path.join(root, String(p.split('/')[0] ?? ''))) : fs.existsSync(path.join(root, p));
      for (const p of rule.paths ?? []) {
        if (!exists(p)) add(rule, p, 1, String(rule.message ?? rule.id).replace('{path}', p));
      }
      continue;
    }
    const relevant = files.filter((f) => matches(f, rule.scope, rule.exclude));
    for (const file of relevant) {
      const content = fs.readFileSync(path.join(root, file), 'utf8');
      if (rule.type === 'text_forbidden' && rule.pattern) {
        for (const m of content.matchAll(new RegExp(rule.pattern, rule.flags ?? 'gm'))) {
          const { line, column } = lineCol(content, m.index ?? 0);
          add(rule, file, line, rule.message ?? rule.id, column);
        }
      } else if (rule.type === 'import_forbidden' && rule.imports?.length) {
        for (const m of content.matchAll(/^\s*import\s+(?:static\s+)?([^;\n]+);?/gm)) {
          const imported = (m[1] ?? '').trim();
          if (rule.imports.some((p) => { const pat = String(p ?? ''); try { return new RegExp(pat).test(imported); } catch { return imported.includes(pat); } })) {
            const { line } = lineCol(content, m.index ?? 0);
            add(rule, file, line, String(rule.message ?? rule.id).replace('{import}', imported));
          }
        }
      }
    }
  }
  const errors = violations.filter((v) => v.severity === 'error').length;
  const warnings = violations.length - errors;
  return { status: errors ? 'fail' : 'ok', violations, summary: { errors, warnings, total: violations.length }, profile: profileId };
}
