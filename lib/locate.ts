/**
 * A4 — locator of spec errors over the source text:
 *   - `locateYaml`: indentation heuristic (no deps). Good enough as a fallback.
 *   - `locateDoc`: real ranges from the `yaml` AST (`parseDocument`) injected by the CLI.
 *   - `snippetAt`: the two lines of context + caret that accompany the message.
 */
export type Locate = { line: number; col: number };
export type LocateFn = (text: string, path: string) => Locate;

type Range = [number, number, number];
type AstKey = { value?: unknown; range?: Range };
type AstNode = { items?: AstItem[]; range?: Range };
type AstItem = { key?: AstKey; value?: AstNode; range?: Range; items?: AstItem[] };
type AstDoc = { contents?: AstNode };

type Segment = { key: string; index?: number };

/** `taskfile.tasks.a cmds[1]` → [tasks, a, cmds(index 1)] (ignores path-like prefixes and prose suffixes) */
function pathSegments(path: string): Segment[] {
  const out: Segment[] = [];
  const stripped = /^.*?\.ya?ml\./.exec(path);
  const rawTokens = (stripped ? path.slice(stripped[0].length) : path).split('.');
  for (let i = 0; i < rawTokens.length; i++) {
    const raw = (rawTokens[i] ?? '').trim();
    if (!raw) continue;
    for (const part of raw.split(/\s+/)) {
      if (!part || part.includes('/') || part.startsWith('<') || /[{}]/.test(part)) continue;
      if (i === 0 && part === 'taskfile') continue;   // synthetic root of validate
      const m = /^([^[\]]+)(?:\[(\d+)\])?$/.exec(part);
      if (!m || !m[1]) continue;
      out.push({ key: m[1], index: m[2] !== undefined ? Number(m[2]) : undefined });
    }
  }
  return out;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function offsetToLoc(starts: number[], offset: number): Locate {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, col: offset - (starts[lo] ?? 0) + 1 };
}

/** heuristic line/col locator for YAML errors when no AST locate is injected */
export function locateYaml(text: string, path: string): Locate {
  const segments = pathSegments(path);
  if (!segments.length) return { line: 0, col: 0 };
  const lines = text.split('\n');
  let from = 0;
  let parentIndent = -1;
  let hit: Locate = { line: 0, col: 0 };
  for (const seg of segments) {
    const token = seg.key;
    const re = new RegExp(`^(\\s*)${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`);
    let found = false;
    for (let i = from; i < lines.length; i++) {
      const m = re.exec(lines[i] ?? '');
      if (!m) continue;
      const indent = (m[1] ?? '').length;
      if (i !== 0 && indent <= parentIndent && segments.length > 1) continue;  // descending, not a sibling
      hit = { line: i + 1, col: indent + 1 };
      parentIndent = indent;
      from = i + 1;
      found = true;
      break;
    }
    if (!found) return { line: 0, col: 0 };
  }
  return hit;
}

/** exact ranges from a `yaml` v2 Document (duck-typed nodes: `items`/`key`/`range`) */
export function locateDoc(doc: unknown, text: string, path: string): Locate {
  const segments = pathSegments(path);
  if (!segments.length) return { line: 0, col: 0 };
  const starts = lineStarts(text);
  let node: AstNode | undefined = (doc as AstDoc | null)?.contents;
  let offset = -1;
  for (const seg of segments) {
    const pair = node?.items?.find((it) => String(it.key?.value ?? '') === seg.key);
    if (!pair) return { line: 0, col: 0 };
    offset = pair.key?.range?.[0] ?? -1;
    node = pair.value;
    if (seg.index !== undefined) {
      const item = node?.items?.[seg.index];
      if (!item) return { line: 0, col: 0 };
      offset = item.range?.[0] ?? item.items?.[0]?.key?.range?.[0] ?? -1;
      node = item;
    }
  }
  return offset >= 0 ? offsetToLoc(starts, offset) : { line: 0, col: 0 };
}

/** context snippet (2 lines): source + caret aligned to the column */
export function snippetAt(text: string, at: Locate): string {
  if (!at.line) return '';
  const line = text.split('\n')[at.line - 1] ?? '';
  return `\n  ${line}\n  ${' '.repeat(Math.max(at.col - 1, 0))}^`;
}

