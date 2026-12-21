/** dotenv mínimamente fiel (fase 2 del roadmap): KEY=VALUE, export opcional, comillas, comentarios, ~/$HOME. */
import { existsSync, readFileSync } from 'node:fs';

export function expandHome(p: string): string {
  if (p === '~' || p.startsWith('~/')) return `${process.env['HOME'] ?? ''}${p.slice(1)}`;
  if (p.startsWith('$HOME/')) return `${process.env['HOME'] ?? ''}${p.slice(5)}`;
  return p;
}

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

/** devuelve los pares de todos los archivos existentes (los posteriores no pisan a los previos: orden de lista) */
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
