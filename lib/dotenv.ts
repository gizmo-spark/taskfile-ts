/** minimally faithful dotenv (phase 2 of the roadmap): KEY=VALUE, optional export, quotes, comments, ~/$HOME. */
import { existsSync, readFileSync } from 'node:fs';

/** expandHome: public seam of this layer (see module header for the why) */

/** expandHome: public seam of this layer (see module header for the why) */
export function expandHome(p: string): string {
  if (p === '~' || p.startsWith('~/')) return `${process.env['HOME'] ?? ''}${p.slice(1)}`;
  if (p.startsWith('$HOME/')) return `${process.env['HOME'] ?? ''}${p.slice(5)}`;
  return p;
}

/** minimal .env reader: export prefix, quotes, # comments (feeds the child ENV) */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let value = (m[2] ?? '').trim();
    const q = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
    if (q) value = q[1] ?? '';
    out[m[1] ?? ''] = value;
  }
  return out;
}

/** returns the pairs of all existing files (later ones do not overwrite earlier ones: list order) */
export function loadDotenv(paths: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    const full = expandHome(p);
    if (!existsSync(full)) continue;
    const parsed = parseDotenv(readFileSync(full, 'utf8'));
    for (const [k, v] of Object.entries(parsed)) if (!(k in out)) out[k] = v;
  }
  return out;
}

