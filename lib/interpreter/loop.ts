/**
 * Iterative scheduler of the v4 core (§L.3): frames on a heap, zero recursion between tasks. Strategy
 * dispatch is by LOOKUP per kind (STRATEGIES) and command dispatch by a handler table — the lint
 * forbids switch/`kind ===` here. The core owns the invariants:
 *   leases only on spawn (B1) · wait-graph with cycles (B2) · kind intact leaf→root (B3, strategies)
 *   dry without effects (B4) · dedup per run: with owner · report per invocation (B6).
 */
import { buildTaskPlan } from './nodes.ts';
import { defaultSpawn } from '../drivers.ts';
import type { Node } from './nodes.ts';
import { DEFAULT_FINGERPRINT } from '../extensions.ts';
import { STRATEGIES, nodeLabel, type Cmd, type Ev, type Frame, type NodeResult, type Svc } from './strategies.ts';
import type { CompileCtx } from '../compile.ts';
import type { Dep, DriverCtx, RunReport, Sink, SpawnFn, StepResult, Taskfile, TaskOutcome, VarValue } from '../types.ts';

export type FramesOpts = {
  taskfile: Taskfile;
  platform: string;
  sink: Sink;
  rootDir: string;
  registry: { get: (name: string) => import('../types.ts').Driver };
  specialsBase: Record<string, VarValue>;
  dry?: boolean;
  strictVars?: boolean;
  failfast?: boolean;
  force?: boolean; statusOnly?: boolean; fingerprint?: import('../fingerprint.ts').FingerprintApi;
  targetParallel?: boolean;
  concurrency?: number;
  maxCallsPerName?: number;
  silent?: boolean;
  silentTasks?: Set<string>;
  spawn?: SpawnFn;
  fs?: typeof import('node:fs');
  /** ⚙️ structured traces of the loop (web/sim, future hook bus). Synchronous, no I/O. */
  trace?: (ev: TraceEvent) => void;
  hooks?: Record<string, (ev: TraceEvent) => void>;
  varForms?: import('../compile.ts').VarForm[];
  strategies?: Record<string, { start(f: Frame, svc: Svc): Cmd[]; event(f: Frame, ev: Ev, svc: Svc): Cmd[] }>;
};

export type TraceEvent =
  | { ev: 'frame'; ms: number; id: number; kind: string; label: string; parent?: number; task: string }
  | { ev: 'spawn'; ms: number; frame: number; label: string }
  | { ev: 'spawnDone'; ms: number; frame: number; ok: boolean; kind?: string; exitCode?: number }
  | { ev: 'join'; ms: number; frame: number; target: string; mode: 'owner' | 'joiner' | 'settled' | 'cycle' }
  | { ev: 'joinDone'; ms: number; frame: number; ok: boolean }
  | { ev: 'echo'; ms: number; frame: number; text: string }
  | { ev: 'finish'; ms: number; frame: number; status: string; message?: string };

class Semaphore {
  private waiting: Array<() => void> = [];
  private busy = 0;
  private readonly max: number;
  constructor(max: number) { this.max = max; }
  acquire(): Promise<void> {
    if (this.max <= 0 || this.busy < this.max) { this.busy++; return Promise.resolve(); }
    return new Promise<void>((r) => this.waiting.push(r));
  }
  /** direct transfer to the first in the queue: busy does not drop while there are waiters (anti-barging, B1) */
  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.busy--;
  }
}

const doneResult = (): NodeResult => ({ status: 'done', exitCode: 0 });
type StrategyMap = Record<string, { start(f: Frame, svc: Svc): Cmd[]; event(f: Frame, ev: Ev, svc: Svc): Cmd[] }>;

class Engine {
  private strategies: StrategyMap;
  private strategy(f: Frame) { return this.strategies[f.node.kind]; }
  private t0 = Date.now();
  private trace(ev: TraceEvent): void {
    try { this.opts.trace?.(ev); } catch { /* a trace never breaks a run */ }
    try { this.opts.hooks?.[ev.ev]?.(ev); } catch (e) { this.opts.sink.line('hooks', 'err', `⚠ hook "${ev.ev}" failed: ${(e as Error).message} (ignored)`); }
  }
  private frames = new Map<number, Frame>();
  private owners = new Map<string, { frameId: number; joiners: Set<number>; settled?: NodeResult }>();
  private waitEdges = new Map<number, Set<number>>();   // waiter → frames it waits for (wait graph, B2)
  private callsPerName = new Map<string, number>();
  private pending = new Map<number, (r: NodeResult) => void>();
  private running = new Map<number, () => void>();      // frameId → kill of the in-flight effect (A1)
  private killedByAbort = new Set<number>();
  private queue: Array<() => Promise<void> | void> = [];
  private pumping = false;
  private nextId = 1;
  private aborted = false;
  private ctx: CompileCtx;
  private sem: Semaphore;
  private invocations: TaskOutcome[] = [];

  private targets: Dep[];
  private opts: FramesOpts;

  constructor(targets: Dep[], opts: FramesOpts) {
    this.targets = targets;
    this.opts = opts;
    this.strategies = opts.strategies ?? STRATEGIES;
    this.sem = new Semaphore(opts.concurrency ?? 0);
    this.ctx = {
      taskfile: opts.taskfile, platform: opts.platform, spawn: opts.spawn,
      shCache: new Map(), dry: opts.dry, strictVars: Boolean(opts.strictVars), secretNames: new Set(), varForms: opts.varForms,
      rootDir: opts.rootDir, specialsBase: opts.specialsBase,
    };
  }

  async run(): Promise<RunReport> {
    const runOne = async (t: Dep): Promise<TaskOutcome> => {
      const plan = await this.planFor(t.task, t.vars);
      if ('error' in plan) return { name: t.task, status: 'failed', error: plan.error };
      const frame = this.createFrame(plan, undefined);
      const result = await this.awaitFrame(frame.id);
      return toOutcome(frame, result);
    };
    const list = this.opts.targetParallel
      ? await Promise.all(this.targets.map(runOne))
      : await (async () => { const acc: TaskOutcome[] = []; for (const t of this.targets) { const o = await runOne(t); acc.push(o); if (this.opts.failfast && o.status === 'failed') break; } return acc; })();
    this.invocations.push(...list);
    const outcomes = new Map<string, TaskOutcome>();
    for (const o of list) outcomes.set(o.name, o);
    return { outcomes, failed: list.some((o) => o.status === 'failed'), invocations: this.invocations };
  }

  // ── frames / pump ──────────────────────────────────────────────────────────

  private createFrame(node: Node, parent: Frame | undefined): Frame {
    const f: Frame = {
      id: this.nextId++, node, parent,
      taskName: node.kind === 'task' ? node.name : parent?.taskName ?? '?',
      state: {},
      childIds: [],
    };
    parent?.childIds.push(f.id);
    this.frames.set(f.id, f);
    this.trace({ ev: 'frame', ms: Date.now() - this.t0, id: f.id, kind: node.kind, label: nodeLabel(node), parent: parent?.id, task: f.taskName });
    if (parent) this.forwardChildDone(f, parent);
    // A2: deadline of the FRAME — task.timeout is armed here; deps arm it in join()
    if (node.kind === 'task' && node.timeout) this.arm(f.id, node.timeout);
    this.push(() => this.applyCmds(f, this.strategies[f.node.kind]!.start(f, this.svc())));
    return f;
  }

  /** A2: clock per frame — it expires over the WHOLE subtree (cascade kill + timeout 124) */
  private arm(frameId: number, ms: number): void {
    const f = this.frames.get(frameId);
    if (!f) return;
    f.timer = setTimeout(() => this.expire(frameId, ms), ms);
  }

  private expire(frameId: number, ms: number): void {
    const order: Frame[] = [];
    const collect = (id: number) => {
      const f = this.frames.get(id);
      if (!f) return;
      for (const c of f.childIds) collect(c);
      order.push(f);
    };
    collect(frameId);
    for (const f of order) {
      const kill = this.running.get(f.id);
      if (kill) { this.killedByAbort.add(f.id); kill(); }
      this.finish(f, { op: 'finish', result: { status: 'failed', kind: 'timeout', exitCode: 124, message: `timeout after ${ms}ms` } });
    }
  }

  private forwardChildDone(child: Frame, parent: Frame): void {
    void this.awaitFrame(child.id).then((r) => this.event(parent, { type: 'childDone', child, result: r }));
    this.linkWait(parent.id, child.id);   // parent becomes a waiter of the child
  }

  private svc(): Svc { return { dry: Boolean(this.opts.dry), platform: this.opts.platform, failfast: Boolean(this.opts.failfast), force: Boolean(this.opts.force), statusOnly: Boolean(this.opts.statusOnly), fingerprint: this.opts.fingerprint ?? DEFAULT_FINGERPRINT }; }

  private push(job: () => Promise<void> | void): void {
    this.queue.push(job);
    if (!this.pumping) void this.pump();
  }

  private async pump(): Promise<void> {
    this.pumping = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        try { await job?.(); } catch (e) { this.opts.sink.line('engine', 'err', `loop: ${(e as Error).message}`); }
      }
    } finally { this.pumping = false; }
  }

  /** command dispatcher: table per op (no switch), closed handlers */
  private async applyCmds(f: Frame, cmds: Cmd[]): Promise<void> {
    const handlers: Record<Cmd['op'], (c: Cmd) => void | Promise<void>> = {
      schedule: (c) => { for (const n of (c as Extract<Cmd, { op: 'schedule' }>).nodes) this.createFrame(n, f); },
      spawn: (c) => void this.spawn(f, c as Extract<Cmd, { op: 'spawn' }>),
      probe: (c) => void this.probe(f, c as Extract<Cmd, { op: 'probe' }>),
      join: (c) => void this.join(f, c as Extract<Cmd, { op: 'join' }>),
      echo: (c) => this.echo(f, c as Extract<Cmd, { op: 'echo' }>),
      finish: (c) => this.finish(f, c as Extract<Cmd, { op: 'finish' }>),
    };
    for (const c of cmds) await handlers[c.op](c);
  }

  private event(f: Frame, ev: Ev): void {
    if (!this.frames.has(f.id)) return;
    this.push(() => this.applyCmds(f, this.strategies[f.node.kind]!.event(f, ev, this.svc())));
  }

  // ── core primitives ────────────────────────────────────────────────────────

  private async planFor(name: string, vars: Record<string, unknown> | undefined) {
    const count = (this.callsPerName.get(name) ?? 0) + 1;
    this.callsPerName.set(name, count);
    if (count > (this.opts.maxCallsPerName ?? 1000)) {
      return { error: { ok: false as const, kind: 'engine' as const, exitCode: 1, message: `MaximumTaskCall exceeded for "${name}" (infinite recursion?)` } };
    }
    try { return await buildTaskPlan(name, vars, this.ctx); }
    catch (e) { return { error: { ok: false as const, kind: 'engine' as const, exitCode: 1, message: (e as Error).message } }; }
  }

  /** join: dedup per run: (owner + joiners inherit) · no key = new frame · cycle = clear error */
  private async join(f: Frame, c: Extract<Cmd, { op: 'join' }>): Promise<void> {
    const plan = await this.planFor(c.target, c.vars);
    if ('error' in plan) return this.event(f, { type: 'joinDone', result: { status: 'failed', kind: 'engine', exitCode: 1, message: plan.error.message } });
    const node = plan;
    const key = node.kind === 'task' && node.runMode !== 'always'
      ? (node.runMode === 'once' ? node.name : `wc:${node.hashKey}`)
      : null;
    const deliver = (r: NodeResult) => { this.trace({ ev: 'joinDone', ms: Date.now() - this.t0, frame: f.id, ok: r.status === 'done' }); this.event(f, { type: 'joinDone', result: r }); };
    if (key) {
      const existing = this.owners.get(key);
      if (existing?.settled) { this.trace({ ev: 'join', ms: Date.now() - this.t0, frame: f.id, target: c.target, mode: 'settled' }); return deliver(existing.settled); }
      if (existing) {
        if (this.wouldCycle(f.id, existing.frameId)) {
          this.trace({ ev: 'join', ms: Date.now() - this.t0, frame: f.id, target: c.target, mode: 'cycle' });
          return deliver({ status: 'failed', kind: 'engine', exitCode: 1, message: `wait cycle in "${c.target}" (run: ${node.kind === 'task' ? node.runMode : ''})` });
        }
        this.trace({ ev: 'join', ms: Date.now() - this.t0, frame: f.id, target: c.target, mode: 'joiner' });
        if (c.timeout) this.arm(f.id, c.timeout);          // joiner: its wait dies; the owner continues (go-task-like)
        existing.joiners.add(f.id);
        this.linkWait(f.id, existing.frameId);
        return;
      }
      this.trace({ ev: 'join', ms: Date.now() - this.t0, frame: f.id, target: c.target, mode: 'owner' });
      this.owners.set(key, { frameId: 0, joiners: new Set([f.id]) });
    }
    const child = this.createFrame(node, undefined);
    if (c.timeout) this.arm(child.id, c.timeout);          // owner: deadline over its WHOLE subtree
    if (key) {
      const owner = this.owners.get(key);
      if (owner) owner.frameId = child.id;
      void this.awaitFrame(child.id).then((r) => {
        const ow = this.owners.get(key);
        if (ow) { ow.settled = r; for (const j of ow.joiners) { const jf = this.frames.get(j); if (jf) this.event(jf, { type: 'joinDone', result: r }); } ow.joiners.clear(); }
      });
    } else {
      void this.awaitFrame(child.id).then(deliver);
    }
    this.linkWait(f.id, child.id);
  }

  private linkWait(waiterId: number, ownerId: number): void {
    const set = this.waitEdges.get(waiterId) ?? new Set<number>();
    set.add(ownerId);
    this.waitEdges.set(waiterId, set);
  }

  /** would adding the waiter→owner edge close a cycle? (DFS of the wait graph: ancestors + joins) */
  private wouldCycle(waiterId: number, ownerId: number): boolean {
    if (waiterId === ownerId) return true;
    const seen = new Set<number>();
    const stack: number[] = [ownerId];
    while (stack.length) {
      const cur = stack.pop() as number;
      if (cur === waiterId) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const next of this.waitEdges.get(cur) ?? []) stack.push(next);
    }
    return false;
  }

  private settled = new Map<number, NodeResult>();      // frames that finish before being awaited (root sync)
  private awaitFrame(id: number): Promise<NodeResult> {
    const early = this.settled.get(id);
    if (early !== undefined) return Promise.resolve(early);
    return new Promise<NodeResult>((resolve) => { this.pending.set(id, resolve); });
  }

  private async spawn(f: Frame, c: Extract<Cmd, { op: 'spawn' }>): Promise<void> {
    if (this.aborted) return this.event(f, { type: 'effectDone', result: { ok: false, kind: 'engine', exitCode: 130, message: 'canceled (failfast)' } });
    this.trace({ ev: 'spawn', ms: Date.now() - this.t0, frame: f.id, label: c.step.echo ?? String((c.step.args as { cmd?: string }).cmd ?? c.step.driver) });
    await this.sem.acquire();                       // lease of the EFFECT; join/schedule do not retain it (B1)
    let result: StepResult;
    try {
      const driver = this.opts.registry.get(c.step.driver);
      const controller = new AbortController();
      this.running.set(f.id, () => { this.killedByAbort.add(f.id); controller.abort(); });
      const dctx: DriverCtx = {
        vars: c.step.vars ?? {},
        dir: c.dir,
        platform: this.opts.platform,
        fs: this.opts.fs,
        spawn: this.opts.spawn,
        env: c.envChain,
        signal: controller.signal,
        out: (stream, chunk) => { for (const l of chunk.split('\n')) if (l.length) this.opts.sink.line(f.taskName, stream, l); },
      };
      result = await driver.run(c.step, dctx);
    } catch (e) {
      result = { ok: false, kind: 'engine', exitCode: 1, message: (e as Error).message };  // never escapes the model
    } finally {
      this.running.delete(f.id);
      this.sem.release();
    }
    if (this.killedByAbort.has(f.id)) result = { ok: false, kind: 'engine', exitCode: 130, message: 'canceled (failfast)' };
    this.trace({ ev: 'spawnDone', ms: Date.now() - this.t0, frame: f.id, ok: result.ok, kind: result.ok ? undefined : result.kind, exitCode: result.ok ? undefined : result.exitCode });
    this.event(f, { type: 'effectDone', result });
  }

  private async probe(f: Frame, c: Extract<Cmd, { op: 'probe' }>): Promise<void> {
    if (c.test.type === 'platforms') return this.event(f, { type: 'probeDone', code: 0 });
    await this.sem.acquire();
    try {
      const sp = this.opts.spawn ?? defaultSpawn;
      const child = sp(process.env['TASKRUNNER_SHELL'] ?? 'bash', ['-e', '-c', c.test.script], { cwd: c.test.dir });
      const res = await child.done;
      this.event(f, { type: 'probeDone', code: res.error ? 1 : (res.code ?? 1) });
    } finally { this.sem.release(); }
  }

  private echo(f: Frame, c: Extract<Cmd, { op: 'echo' }>): void {    const task = this.nearestTask(f);
    const taskSilent = task?.node.kind === 'task' ? task.node.silent : false;
    if (!c.force && (this.opts.silent || this.opts.taskfile.silent || taskSilent || this.opts.silentTasks?.has(f.taskName))) return;
    this.opts.sink.line(f.taskName, 'err', c.text);
  }

  private nearestTask(f: Frame): Frame | undefined {
    let cur: Frame | undefined = f;
    while (cur && cur.node.kind !== 'task') cur = cur.parent;
    return cur;
  }

  private finish(f: Frame, c: Extract<Cmd, { op: 'finish' }>): void {
    this.trace({ ev: 'finish', ms: Date.now() - this.t0, frame: f.id, status: c.result.status, message: c.result.message });
    if (f.timer) clearTimeout(f.timer);
    this.frames.delete(f.id);
    this.waitEdges.delete(f.id);
    for (const set of this.waitEdges.values()) set.delete(f.id);
    const tfNode = f.node.kind === 'task' ? f.node : this.nearestTask(f)?.node;
    const wantFF = this.opts.failfast || (tfNode && tfNode.kind === 'task' ? tfNode.failfast === true : false);
    if (c.result.status === 'failed' && wantFF && !this.aborted) {
      // A1: the first definitive failure aborts — kills ALL in-flight effects (killedByAbort marks them)
      this.aborted = true;
      for (const kill of this.running.values()) kill();
    }
    this.resolveFrame(f.id, c.result);
  }

  private resolveFrame(id: number, result: NodeResult): void {
    const cb = this.pending.get(id);
    if (cb) { this.pending.delete(id); this.push(async () => cb(result)); }
    else this.settled.set(id, result);
  }
}

function toOutcome(frame: Frame, r: NodeResult): TaskOutcome {
  const name = frame.node.kind === 'task' ? frame.node.name : frame.taskName;
  const map = { skipped: 'skipped-platform' as const, aborted: 'failed' as const };
  const status = r.status === 'done' ? 'done' : r.status === 'skipped' ? map.skipped : 'failed';
  return {
    name,
    status,
    error: status === 'failed' && r.kind ? { ok: false, kind: r.kind === 'abort' ? 'engine' : r.kind, exitCode: r.exitCode, message: r.message ?? 'failure' } : undefined,
  };
}

/** drive the frame loop over target plans until settle/abort (the scheduler core) */
export function runFrames(targets: Dep[], opts: FramesOpts): Promise<RunReport> {
  return new Engine(targets, opts).run();
}

