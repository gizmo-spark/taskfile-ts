/**
 * {{...}} template subset (ESPECIFICACION F + sprig-lite):
 *   - {{.A.B}} dot-paths (maps/arrays); undefined → '' (Task compat) unless strict.
 *   - {{X | default Y | default "z"}} — first defined/non-empty value wins (sprig `default` semantics).
 *   - {{if .V}}text{{end}} / {{if not .V}}text{{end}} — no nesting.
 * Unknown function/expression → clear error ("not ported"), never silence. Pure and sync.
 */
import type { VarValue } from './types.ts';

const EXPR = /\{\{([^{}]+)\}\}/g;
const IF_BLOCK = /\{\{-?\s*if\s+(.+?)\s*-?\}\}([\s\S]*?)\{\{-?\s*end\s*-?\}\}/g;
const ELSE_SPLIT = /\{\{-?\s*else\s*-?\}\}/;

function lookup(path: string, vars: Record<string, VarValue>): unknown {
  let cur: unknown = vars;
  for (const key of path.split('.')) {
    if (!key) continue;
    const step = {
      array: (c, k) => { const i = Number(k); return Number.isNaN(i) ? undefined : (c as unknown[])[i]; },
      object: (c, k) => (c as Record<string, unknown>)[k],
      scalar: () => undefined,
    } as const satisfies Record<string, (c: unknown, k: string) => unknown>;
    const kind = Array.isArray(cur) ? 'array' : cur !== null && typeof cur === 'object' ? 'object' : 'scalar';
    cur = step[kind](cur, key);
    if (cur === undefined) return undefined;
  }
  return cur;
}

const isFilled = (v: unknown): boolean => v !== undefined && v !== null && v !== '' && v !== false && v !== 0;
const str = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : String(v));

interface Ctx { vars: Record<string, VarValue>; strict: boolean; where: string; missing: string[] }

/** one segment: literal "x"/'x', number, or dot-path .A.B */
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
  throw new Error(`expression not ported: "${s}"${c.where ? ` (in ${c.where})` : ''} — sprig-lite supports dot-paths, default and if`);
}

/** pipe chain: first "filled" segment wins; else final literal (default ""); else '' */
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

/** template {{.Dot.Path | fn}} renderer: undefined→empty (Task compat), strict dialect opt-in */
export function render(template: string, vars: Record<string, VarValue>, opts: { strict?: boolean; where?: string } = {}): string {
  const ctx: Ctx = { vars, strict: Boolean(opts.strict), where: opts.where ?? '', missing: [] };
  // 1) {{if}} / {{if}}…{{else}}…{{end}} blocks (one level; the body recurses for {{expressions}})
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
  // 2) loose expressions
  out = out.replace(EXPR, (_m, expr: string) => evalChain(expr, ctx));
  if (ctx.strict && ctx.missing.length) {
    throw new Error(`undefined var: {{${ctx.missing.join('}}, {{')}}}${ctx.where ? ` (in ${ctx.where})` : ''}`);
  }
  return out;
}

/** needsRender: public seam of this layer (see module header for the why) */

/** needsRender: public seam of this layer (see module header for the why) */
export function needsRender(s: string): boolean {
  EXPR.lastIndex = 0;
  return EXPR.test(s);
}

