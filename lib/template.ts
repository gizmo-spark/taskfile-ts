/**
 * Template subset de {{...}} (ESPECIFICACION F + sprig-lite):
 *   - {{.A.B}} dot-paths (mapas/arrays); inexistente → '' (compat Task) salvo strict.
 *   - {{X | default Y | default "z"}} — primer valor definido/no-vacío gana (semántica sprig `default`).
 *   - {{if .V}}texto{{end}} / {{if not .V}}texto{{end}} — sin anidar.
 * Función/expresión desconocida → error claro ("no portada"), nunca silencio. Pura y sync.
 */
import type { VarValue } from './types.ts';

const EXPR = /\{\{([^{}]+)\}\}/g;
const IF_BLOCK = /\{\{-?\s*if\s+(.+?)\s*-?\}\}([\s\S]*?)\{\{-?\s*end\s*-?\}\}/g;
const ELSE_SPLIT = /\{\{-?\s*else\s*-?\}\}/;

function lookup(path: string, vars: Record<string, VarValue>): unknown {
  let cur: unknown = vars;
  for (const key of path.split('.')) {
    if (!key) continue;
    if (Array.isArray(cur)) {
      const idx = Number(key);
      if (Number.isNaN(idx)) return undefined;
      cur = cur[idx];
    } else if (cur !== null && typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
    if (cur === undefined) return undefined;
  }
  return cur;
}

const isFilled = (v: unknown): boolean => v !== undefined && v !== null && v !== '' && v !== false && v !== 0;
const str = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : String(v));

interface Ctx { vars: Record<string, VarValue>; strict: boolean; where: string; missing: string[] }

/** un segmento: literal "x"/'x', número, o dot-path .A.B */
function evalSegment(raw: string, c: Ctx): unknown {
  const s = raw.trim();
  const lit = /^"([^"]*)"$/.exec(s) ?? /^'([^']*)'$/.exec(s);
  if (lit) return lit[1];
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('.')) {
    const path = s.slice(1);
    const v = lookup(path, c.vars);
    if (v === undefined) c.missing.push(path);
    return v;
  }
  throw new Error(`expresión no portada: "${s}"${c.where ? ` (en ${c.where})` : ''} — sprig-lite soporta dot-paths, default e if`);
}

/** cadena de pipes: primer tramo "lleno" gana; si no, literal final (default ""); si no, '' */
function evalChain(expr: string, c: Ctx): string {
  const parts = expr.split('|').map((p) => p.trim()).filter((p) => p !== '');
  const candidates = parts.map((p) => p.replace(/^default\s+/, ''));
  for (const cand of candidates) {
    const v = evalSegment(cand, c);
    if (isFilled(v)) return str(v);
  }
  const last = candidates[candidates.length - 1];
  const lit = last !== undefined ? (/^"([^"]*)"$/.exec(last) ?? /^'([^']*)'$/.exec(last)) : null;
  if (lit) return lit[1] ?? '';
  return parts.length <= 1 ? '' : str(evalSegment(last ?? '', c));
}

export function render(template: string, vars: Record<string, VarValue>, opts: { strict?: boolean; where?: string } = {}): string {
  const ctx: Ctx = { vars, strict: Boolean(opts.strict), where: opts.where ?? '', missing: [] };
  // 1) bloques {{if}} / {{if}}…{{else}}…{{end}} (un nivel; el cuerpo se recursion para {{expresiones}})
  let out = template.replace(IF_BLOCK, (_m, condRaw: string, bodyAll: string) => {
    const [bodyThen, bodyElse] = (() => {
      const idx = bodyAll.search(ELSE_SPLIT);
      return idx === -1 ? [bodyAll, ''] : [bodyAll.slice(0, idx), bodyAll.slice(idx).replace(ELSE_SPLIT, '')];
    })();
    const cond = condRaw.trim();
    const negated = cond.startsWith('not ');
    const rest = negated ? cond.slice(4).trim() : cond;
    const cmp = /^\.?([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)\s+(eq|ne)\s+(.+)$/.exec(rest);
    let truthy: boolean;
    if (cmp) {
      const v = lookup(cmp[1] ?? '', vars);
      const otherV = evalSegment((cmp[3] ?? '').trim(), ctx);
      truthy = cmp[2] === 'eq' ? str(v) === str(otherV) : str(v) !== str(otherV);
    } else {
      const path = rest.replace(/^\./, '');
      truthy = isFilled(lookup(path, vars));
    }
    if (negated) truthy = !truthy;
    return render(truthy ? bodyThen : bodyElse, vars, opts);
  });
  // 2) expresiones sueltas
  out = out.replace(EXPR, (_m, expr: string) => evalChain(expr, ctx));
  if (ctx.strict && ctx.missing.length) {
    throw new Error(`var inexistente: {{${ctx.missing.join('}}, {{')}}}${ctx.where ? ` (en ${ctx.where})` : ''}`);
  }
  return out;
}

export function needsRender(s: string): boolean {
  EXPR.lastIndex = 0;
  return EXPR.test(s);
}
