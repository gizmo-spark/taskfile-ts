/**
 * Strategy visitor (§L.2): one per node kind, dispatched by LOOKUP from loop.ts
 * (the lint watches it: switch/`kind ===` forbidden in the interpreter). Strategies do NOT execute:
 * they return Cmds from the closed set; the core applies leases, dedup, cancellation and timings.
 */
import { renderStepCompiled } from '../compile.ts';
import type { FingerprintApi } from '../fingerprint.ts';
import type { StepResult } from '../types.ts';
import type { CompiledStep } from '../compiled.ts';
import type { GuardTest, Node } from './nodes.ts';
import { stepNode } from './nodes.ts';

export type NodeStatus = 'done' | 'failed' | 'skipped' | 'aborted';

export type NodeResult = {
  status: NodeStatus;
  kind?: 'exit' | 'timeout' | 'engine' | 'abort';   // B3: travels intact leaf→root
  exitCode: number;
  message?: string;
};

export type Frame = {
  id: number;
  node: Node;
  parent?: Frame;
  taskName: string;          // output prefix (inherited from the ancestor 'task')
  state: Record<string, unknown>;
  childIds: number[];        // live subtree, for deadline/failfast (cascade kill)
  timer?: ReturnType<typeof setTimeout>;
};

export type Ev =
  | { type: 'childDone'; child: Frame; result: NodeResult }
  | { type: 'effectDone'; result: StepResult }
  | { type: 'probeDone'; code: number }
  | { type: 'joinDone'; result: NodeResult };

export type Cmd =
  | { op: 'schedule'; nodes: Node[] }
  | { op: 'spawn'; step: CompiledStep; dir: string; envChain?: Record<string, string> }
  | { op: 'probe'; test: GuardTest }
  | { op: 'join'; target: string; vars: Record<string, unknown>; timeout?: number }
  | { op: 'echo'; text: string; force?: boolean }
  | { op: 'finish'; result: NodeResult };

export type Svc = { dry: boolean; platform: string; failfast: boolean; force: boolean; statusOnly: boolean; fingerprint: FingerprintApi };

const done = (): NodeResult => ({ status: 'done', exitCode: 0 });
const failed = (kind: NodeResult['kind'], exitCode: number, message: string): NodeResult => ({ status: 'failed', kind, exitCode, message });

/** human label for traces/sim: kind-qualified, never throws on partial nodes */
export function nodeLabel(node: Node): string {
  const labels: Record<Node['kind'], () => string> = {
    task: () => node.kind === 'task' ? node.name : '',
    seq: () => 'seq',
    parallel: () => 'parallel',
    expand: () => 'for',
    guard: () => nodeLabel((node as Extract<Node, { kind: 'guard' }>).body),
    call: () => node.kind === 'call' ? `task: ${node.target}` : '',
    effect: () => node.kind === 'effect' ? (node.step.echo ?? String((node.step.args as { cmd?: string }).cmd ?? node.step.driver)) : '',
  };
  return labels[node.kind]();
}

/** ---------------- seq: sequential cmds, short-circuit on definitive failure ---------------- */
const seqStrategy = {
  start(f: Frame, _svc: Svc): Cmd[] {
    if (f.node.kind !== 'seq') return [];
    f.state.i = 0;
    const first = f.node.items[0];
    if (!first) return [{ op: 'finish', result: done() }];
    return [{ op: 'schedule', nodes: [first] }];
  },
  event(f: Frame, ev: Ev, _svc: Svc): Cmd[] {
    if (f.node.kind !== 'seq' || ev.type !== 'childDone') return [];
    const i = Number(f.state.i ?? 0);
    const childLabel = nodeLabel(ev.child.node);
    if (ev.result.status === 'failed') {
      return [{ op: 'finish', result: { ...ev.result, message: `cmds[${i}] (${childLabel}): ${ev.result.message ?? 'failure'}` } }];
    }
    f.state.i = i + 1;
    const next = f.node.items[i + 1];
    return next ? [{ op: 'schedule', nodes: [next] }] : [{ op: 'finish', result: done() }];
  },
};

/** ------------- parallel: all in flight; join in DECLARATION order (not arrival) ------------- */
const parallelStrategy = {
  start(f: Frame, _svc: Svc): Cmd[] {
    if (f.node.kind !== 'parallel') return [];
    const items = f.node.items;
    f.state.expect = items.length;
    f.state.results = new Map<number, NodeResult>();
    if (!items.length) return [{ op: 'finish', result: done() }];
    return [{ op: 'schedule', nodes: items }];
  },
  event(f: Frame, ev: Ev, svc: Svc): Cmd[] {
    if (f.node.kind !== 'parallel' || ev.type !== 'childDone') return [];
    if (f.node.items.indexOf(ev.child.node) === -1) return [];
    (f.state.results as Map<number, NodeResult>).set(f.node.items.indexOf(ev.child.node), ev.result);
    f.state.expect = Number(f.state.expect ?? 1) - 1;
    if (Number(f.state.expect) > 0) return [];
    const results = f.state.results as Map<number, NodeResult>;
    const failures = [...results.entries()].filter(([, r]) => r.status === 'failed').sort((a, b) => a[0] - b[0]);
    if (!failures.length) return [{ op: 'finish', result: done() }];
    // failfast: the real causes win; secondary aborts (B A1) do not displace the diagnosis
    const rep = svc.failfast ? failures.filter(([, r]) => r.message !== 'canceled (failfast)') : failures;
    const chosen = rep.length ? rep : failures;
    // the name is resolved by the ORIGINAL index of the item (not by the position among failures)
    const msgs = chosen.map(([idx, r]) => {
      const item = f.node.kind === 'parallel' ? f.node.items[idx] : undefined;
      const name = item && item.kind === 'call' ? item.target : nodeLabel(item ?? { kind: 'seq', items: [] } as Node);
      return `${name}: ${r.message ?? 'failure'}`;
    });
    return [{ op: 'finish', result: failed('engine', 1, `deps failed (${chosen.length}): ${msgs.join(' | ')}`) }];
  },
};

/** ---------------- guard: platforms/if → silent skip (= success) ---------------- */
const guardStrategy = {
  start(f: Frame, svc: Svc): Cmd[] {
    if (f.node.kind !== 'guard') return [];
    const t = f.node.test;
    if (t.type === 'platforms') {
      return t.accepts.includes(svc.platform) ? [{ op: 'schedule', nodes: [f.node.body] }] : [{ op: 'finish', result: { status: 'skipped', exitCode: 0 } }];
    }
    if (svc.dry) return [{ op: 'schedule', nodes: [f.node.body] }];   // dry: does not spawn probes (B4)
    return [{ op: 'probe', test: t }];
  },
  event(f: Frame, ev: Ev, _svc: Svc): Cmd[] {
    if (f.node.kind !== 'guard') return [];
    if (ev.type === 'probeDone') {
      return ev.code === 0 ? [{ op: 'schedule', nodes: [(f.node as Extract<Node, { kind: 'guard' }>).body] }]
                           : [{ op: 'finish', result: { status: 'skipped', exitCode: 0 } }];
    }
    if (ev.type === 'childDone') return [{ op: 'finish', result: ev.result }];
    return [];
  },
};

/** ---------------- expand: for: lazy (var|split|as|matrix|literal), one item per iteration ---------------- */
const expandStrategy = {
  start(f: Frame, _svc: Svc): Cmd[] {
    if (f.node.kind !== 'expand') return [];
    f.state.items = expandItems(f.node.for, f.node.scope);
    f.state.i = 0;
    return this.next(f);
  },
  next(f: Frame): Cmd[] {
    if (f.node.kind !== 'expand') return [];
    const items = f.state.items as unknown[];
    const i = Number(f.state.i ?? 0);
    if (i >= items.length) return [{ op: 'finish', result: done() }];
    // 3.54 oracle: as: renames the item slot (ITEM is then EMPTY); no KEY is ever injected.
    const item = items[i] as import('../types.ts').VarValue;
    const fs = f.node.for;
    const named = !Array.isArray(fs) && typeof fs.as === 'string' && fs.as ? fs.as : 'ITEM';
    const rendered = renderStepCompiled({ ...f.node.raw, for: undefined }, { ...f.node.scope, [named]: item }, f.node.ctx, f.node.baseDir, `${f.node.where} (${named}=${label(item)})`);
    return [{ op: 'schedule', nodes: [stepNode(rendered, `${f.node.where}[${i}]`, f.node.baseDir, f.node.envChain, f.node.fallbackIgnore)] }];
  },
  event(f: Frame, ev: Ev, svc: Svc): Cmd[] {
    if (f.node.kind !== 'expand' || ev.type !== 'childDone') return [];
    if (ev.result.status === 'failed') return [{ op: 'finish', result: ev.result }];
    f.state.i = Number(f.state.i ?? 0) + 1;
    return this.next(f);
  },
};

/** for: sources — var list, string+split, literal list (3.54: literal strings, not names), matrix cartesian */
function expandItems(fs: import('../types.ts').ForSpec, scope: Record<string, import('../types.ts').VarValue>): unknown[] {
  if (Array.isArray(fs)) return fs;
  if (fs.matrix) return matrixCombos(fs.matrix);
  const v = scope[fs.var ?? ''];
  if (typeof v === 'string' && fs.split !== undefined) return v.split(fs.split);
  return Array.isArray(v) ? v : [v ?? ''];
}

function matrixCombos(m: Record<string, unknown[]>): Record<string, unknown>[] {
  const keys = Object.keys(m);
  let acc: Record<string, unknown>[] = [{}];
  for (const k of keys) {
    const nextAcc: Record<string, unknown>[] = [];
    for (const combo of acc) for (const v of m[k] ?? []) nextAcc.push({ ...combo, [k]: v });
    acc = nextAcc;
  }
  return acc;
}

function label(item: unknown): string {
  return typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item);
}

/** patch the EXIT_CODE sentinel (see nodes.ts) into the deferred effect right before it runs */
function withExitCode(n: Node, ec: number): Node {
  if (n.kind !== 'effect') return n;
  const cmd = String(n.step.args.cmd ?? '').replaceAll('\u0001', String(ec));
  const echo = n.step.echo ? String(n.step.echo).replaceAll('\u0001', String(ec)) : n.step.echo;
  return { ...n, step: { ...n.step, args: { ...n.step.args, cmd }, echo } };
}

/** ---------------- call: join into the core (dedup/cycles are decided by loop.ts) ---------------- */
const callStrategy = {
  start(f: Frame): Cmd[] {
    if (f.node.kind !== 'call') return [];
    return [{ op: 'join', target: f.node.target, vars: f.node.vars, timeout: f.node.timeout }];
  },
  event(f: Frame, ev: Ev): Cmd[] {
    if (f.node.kind !== 'call') return [];
    if (ev.type === 'joinDone') return [{ op: 'finish', result: ev.result }];
    return [];
  },
};

/** ---------------- effect: echo + spawn (dry cuts before) + local ignoreError ---------------- */
const effectStrategy = {
  start(f: Frame, svc: Svc): Cmd[] {
    if (f.node.kind !== 'effect') return [];
    const step = f.node.step;
    const label = step.echo ?? String((step.args as { cmd?: string }).cmd ?? step.driver);
    const cmds: Cmd[] = step.silent ? [] : [{ op: 'echo', text: `$ ${label}` }];
    if (svc.dry) { cmds.push({ op: 'finish', result: done() }); return cmds; }
    const node = f.node as Extract<Node, { kind: 'effect' }>;
    cmds.push({ op: 'spawn', step, dir: step.dir ?? node.baseDir, envChain: node.envChain });
    return cmds;
  },
  event(f: Frame, ev: Ev, _svc: Svc): Cmd[] {
    if (f.node.kind !== 'effect' || ev.type !== 'effectDone') return [];
    const step = f.node.step;
    const label = step.echo ?? String((step.args as { cmd?: string }).cmd ?? step.driver);
    if (ev.result.ok) return [{ op: 'finish', result: done() }];
    if (step.ignoreError && (ev.result.kind === 'exit' || ev.result.kind === 'timeout')) {
      return [
        { op: 'echo', text: `⚠ cmds ignored (${ev.result.kind}): ${ev.result.message}`, force: true },
        { op: 'finish', result: done() },
      ];
    }
    // B3: the original kind (exit|timeout|engine) travels intact toward the parent
    return [{ op: 'finish', result: failed(ev.result.kind, ev.result.exitCode, ev.result.message) }];
  },
};

/** ---------------- task: guard → deps (parallel) → body (seq) ---------------- */
const taskStrategy = {
  start(f: Frame, svc: Svc): Cmd[] {
    if (f.node.kind !== 'task') return [];
    const node = f.node;
    if (node.guard?.type === 'platforms') {
      return node.guard.accepts.includes(svc.platform) ? this.deps(f, svc) : [{ op: 'finish', result: { status: 'skipped', exitCode: 0 } }];
    }
    if (node.guard?.type === 'shellProbe' && !svc.dry) return [{ op: 'probe', test: node.guard }];
    return this.deps(f, svc);
  },
  deps(f: Frame, svc: Svc): Cmd[] {
    if (f.node.kind !== 'task') return [];
    f.state.phase = 'deps';
    if (!f.node.deps.length) return this.pre(f, svc);
    return [{ op: 'schedule', nodes: [{ kind: 'parallel', items: f.node.deps }] }];
  },
  pre(f: Frame, svc: Svc): Cmd[] {
    if (f.node.kind !== 'task') return [];
    const node = f.node;
    // requires: presence of declared vars (values already resolved in compile)
    for (const req of node.requires ?? []) {
      for (const v of req.vars ?? []) {
        if (node.needsVar?.(v) === false) {
          return [{ op: 'finish', result: { status: 'failed', kind: 'engine', exitCode: 1, message: `requires: missing required variable "${v}"` } }];
        }
      }
    }
    const pre = node.preconditions ?? [];
    if (!pre.length) return this.status(f, svc);
    f.state.phase = 'pre';
    f.state.preIdx = 0;
    return [{ op: 'probe', test: { type: 'shellProbe', script: pre[0]?.sh ?? 'true', dir: '.' } }];
  },
  /** 🖥 status:/sources: gate (3.54): scripts — any exit 0 = up to date; checksum — .task/ fingerprint */
  status(f: Frame, svc: Svc): Cmd[] {
    const node = f.node;
    if (node.kind !== 'task') return [];
    const outOfDate = (): Cmd[] => [
      { op: 'echo', text: `Task "${node.name}" is out of date` },
      { op: 'finish', result: { status: 'failed', kind: 'exit', exitCode: 1 } },
    ];
    const spec = node.status;
    if (!spec) return svc.statusOnly ? outOfDate() : this.body(f);
    if (svc.force) return this.body(f);
    if (spec.mode === 'checksum') {
      const stale = svc.fingerprint.isStale({ sources: spec.sources, baseDir: spec.baseDir, task: node.name });
      return svc.statusOnly ? (stale ? outOfDate() : this.upToDate(f)) : (stale ? this.body(f) : this.upToDate(f));
    }
    f.state.phase = 'status';
    f.state.stIdx = 0;
    return [{ op: 'probe', test: { type: 'shellProbe', script: spec.sh[0] ?? 'true', dir: node.baseDir } }];
  },
  upToDate(f: Frame): Cmd[] {
    if (f.node.kind !== 'task') return [];
    return [{ op: 'echo', text: `Task "${f.node.name}" is up to date` }, { op: 'finish', result: { status: 'done', exitCode: 0 } }];
  },
  body(f: Frame): Cmd[] {
    if (f.node.kind !== 'task') return [];
    f.state.phase = 'body';
    return [{ op: 'schedule', nodes: [f.node.body] }];
  },
  /** defer: LIFO, errors ignored, result of the task is whatever body/deps produced */
  goDeferred(f: Frame, final: NodeResult, _svc: Svc): Cmd[] {
    if (f.node.kind !== 'task') return [{ op: 'finish', result: final }];
    f.state.final = final;
    // fingerprint engine: persist the checksum only after a clean close (never in dry)
    const sp = f.node.kind === 'task' ? f.node.status : undefined;
    if (sp?.mode === 'checksum' && final.status === 'done' && f.node.kind === 'task' && !_svc.dry) {
      const fp = _svc.fingerprint; const key = { sources: sp.sources, baseDir: sp.baseDir, task: f.node.name };
      const cur = fp.pending(key);
      if (cur) fp.persist(key, cur);
    }
    // 3.54 oracle: EXIT_CODE = the code the task is closing with (0 when it succeeded)
    f.state.ec = final.status === 'failed' ? final.exitCode : 0;
    const q = [...f.node.deferred].reverse();
    f.state.deferredQueue = q;
    if (!q.length) return [{ op: 'finish', result: final }];
    f.state.phase = 'deferred';
    return [{ op: 'schedule', nodes: [withExitCode(q[0] as Node, Number(f.state.ec))] }];
  },
  event(f: Frame, ev: Ev, svc: Svc): Cmd[] {
    if (f.node.kind !== 'task') return [];
    if (ev.type === 'probeDone') {
      if (f.state.phase === 'pre') {
        const pre = f.node.preconditions ?? [];
        const idx = Number(f.state.preIdx ?? 0);
        if (ev.code !== 0) return [{ op: 'finish', result: { status: 'failed', kind: 'engine', exitCode: 1, message: pre[idx]?.msg ?? `precondition failed: ${pre[idx]?.sh ?? ''}` } }];
        f.state.preIdx = idx + 1;
        if ((f.state.preIdx as number) < pre.length) return [{ op: 'probe', test: { type: 'shellProbe', script: pre[f.state.preIdx as number]?.sh ?? 'true', dir: '.' } }];
        return this.status(f, svc);
      }
      if (f.state.phase === 'status') {
        if (ev.code === 0) return this.upToDate(f);   // oracle: exit 0 in ANY status script = up to date
        const spec = f.node.kind === 'task' ? f.node.status : undefined;
        const next = Number(f.state.stIdx ?? 0) + 1;
        if (spec?.mode === 'scripts' && next < spec.sh.length) {
          f.state.stIdx = next;
          return [{ op: 'probe', test: { type: 'shellProbe', script: spec.sh[next] ?? 'true', dir: f.node.kind === 'task' ? f.node.baseDir : '.' } }];
        }
        return this.body(f);
      }
      return this.deps(f, svc);   // root guard if
    }
    if (ev.type !== 'childDone') return [];
    const handlers: Record<string, () => Cmd[]> = {
      deps: () => ev.result.status === 'failed' ? this.goDeferred(f, ev.result, svc) : this.pre(f, svc),
      body: () => this.goDeferred(f, ev.result, svc),
      deferred: () => {
        const q = (f.state.deferredQueue ?? []) as Node[];
        q.shift();
        return q.length ? [{ op: 'schedule', nodes: [withExitCode(q[0] as Node, Number(f.state.ec ?? 0))] }] : [{ op: 'finish', result: (f.state.final ?? ev.result) as NodeResult }];
      },
    };
    return (handlers[String(f.state.phase)] ?? (() => [{ op: 'finish', result: ev.result } as Cmd]))();
  },
};

/** dispatch: the only strategy-selection mechanism (§L.2) */
export const STRATEGIES: Record<Node['kind'], { start(f: Frame, svc: Svc): Cmd[]; event(f: Frame, ev: Ev, svc: Svc): Cmd[] }> = {
  seq: seqStrategy,
  parallel: parallelStrategy,
  guard: guardStrategy,
  expand: expandStrategy,
  call: callStrategy,
  effect: effectStrategy,
  task: taskStrategy,
};

export type { GuardTest };
