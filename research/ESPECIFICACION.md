# DETAILED SPECIFICATION (v3) — for agents / reference reading

This is the dense design, cross-checked against the real go-task code (`go-task-src` @ `09bcbc3`, 40 DIFs in
`REFERENCIA-GO-TASK.md`). The human read is `../DESIGN.md`; here is the detail per atomic part with its diagrams.
In case of discrepancy, this file wins.

## A. Atomic model

| Unit | Role | Identity | Reference |
|---|---|---|---|
| **Step** | minimal executable unit (one atomic effect) | ordinal within its task | not referenced; only composed |
| **Task** | minimal configurable/referenceable/cacheable unit | `TaskId` + `dedupKey` | `name`, `ns:name`, `task: name, vars:` |
| **Taskfile (recipe)** | distribution unit: tasks + provider + params | provider URI (`file:`, phase 3 `hub:`/`url:`) | `includes: {ns: ./f.yml}` → namespace |

```mermaid
erDiagram
    TASKFILE ||--o{ TASK : "contains (namespace per include)"
    TASKFILE {
        string version "mandatory, exact equality across includes"
        map vars "globals (ordered)"
        map env "globals (ordered)"
        string run "default of run: of the tasks"
        list includes "ns → spec (phase 2)"
    }
    TASK ||--o{ STEP : "deps (parallel) + cmds (sequential)"
    TASK {
        TaskId id "provider/ns/name + varsFingerprint"
        string desc
        list deps "→ TaskRef"
        map config "dir, env, silent, run, status*, preconditions*…"
        map guard "if, platforms (silent skip)"
    }
    STEP {
        string driver "shell | builtin | task-ref | sandbox…"
        map args "opaque to the core: interpreted ONLY by the driver"
        map env "resolved in context"
        string dir "resolved cwd"
        map guard "if, platforms, timeout"
        string onError "fail | ignore (warn = dialect)"
        bool silent
    }
    TASKREF }o--|| TASK : "resolves to"
    TASK ||--o{ TASKREF : "exposes"
```

`TaskId = (provider, namespace, name, varsFingerprint)` → recipe/state/output identity.
`dedupKey(task, call)` → what Task uses to deduplicate executions, according to `run:`:
`always` = no dedup (the same dep runs 2 times) · `once` = key `taskfile:name` (it ignores vars!) ·
`when_changed` = hash(compile-AST: cmds+deps+resolved vars). The joiner inherits the owner's result and frees its
concurrency slot. "Sub-recipe" = namespace task with vars + `run:`; there is no fourth unit.

## B. Full pipeline

```mermaid
flowchart LR
    subgraph entrada
        A["CLI / plugin"] -->|"targets (a b K=V -- args)"| B["spec/loader"]
    end
    subgraph estatico ["static compilation: pure, without running sh"]
        B --> C["spec/parse<br/>YAML → AST (line/column)"]
        C --> D["spec/validate<br/>sugar → canonical IR<br/>rejects unknown keys"]
        D --> E["includes/merge (phase 2)<br/>reverse topological order<br/>namespacing by rewriting"]
        E --> F["graph/index<br/>names→tasks, STATIC cycles<br/>of includes/literal refs"]
    end
    subgraph invocacion ["compile per invocation (lazy, like Task)"]
        F --> G["compile(task, call)<br/>8 var layers → ctx<br/>resolves sh:/ref:, expands for:<br/>→ immutable CompiledTask"]
    end
    subgraph ejecucion ["execution: isolated effects, concurrent recursion"]
        G --> H["scheduler<br/>deps: parallel | cmds: sequential<br/>dedup by run: | semaphore --concurrency<br/>guard MaximumTaskCall"]
        H -->|"dispatch step"| I["exec/registry<br/>driver := getDriver(step.driver)"]
        I --> J["driver shell<br/>bash -e -c"]
        I --> K["driver builtin<br/>portable JS table"]
        I --> L["driver task-ref → H"]
        I --> M["driver sandbox — phase 3"]
        H --> N["middleware<br/>platforms/if → skip<br/>status/sources (phase 2)<br/>hook bus (phase 2)"]
        J & K --> O["output<br/>WrapWriter: interleaved (1)<br/>prefixed/group (2)"]
        H --> P["result<br/>exitCode + AggregateError<br/>in declarative order"]
    end
    Q["template/context"] -.->|"render {{.VAR}}<br/>undefined → ''"| G
```

Invariant: the compiled IR is **immutable** (post-merge `Object.freeze`; every per-invocation change is a copy).
Cycles are cut **at runtime** (counter per name, cap 1000 — `MaximumTaskCall`) because names can
come from templates; the static check only covers includes/literal refs.

## C. Step

```mermaid
stateDiagram-v2
    [*] --> Compiled: compile produces a resolved step
    Compiled --> Skipped: guard false (platforms / if) → silent SUCCESS
    Compiled --> Rendered: guards ok — template applies dot-vars
    Rendered --> Echo: LogCmd → stderr (silent cascade)
    Echo --> Dispatch: unless --dry (dry stops here, without touching state)
    Dispatch --> Executing: driver.run(args, ctx, io, signal, timeout)
    Executing --> Ok: exit 0
    Executing --> Failed: COMMAND error (exit≠0 / timeout 124)
    Executing --> EngineError: ENGINE error (template, parse, missing driver)
    Failed --> Ignored: onError == ignore (command errors only)
    EngineError --> [*]: ignore_error does NOT silence it
    Ok --> [*]
    Ignored --> [*]
    Skipped --> [*]
    Failed --> [*]: propagates (Failed to run task wrapper per level)
    EngineError --> [*]: always aborts the chain
```

```js
// exec/registry.js — registry by name; no semantic if/else in the core
export function createDriverRegistry(drivers) { /* getDriver(name) → Driver */ }
/**
 * @typedef {Object} Driver
 * @property {(step, ctx, io: Sink, signal: AbortSignal, opts:{timeoutMs}) => Promise<Result>} run
 * @property {(step, ctx) => string} describe            // for --dry / echo
 * Result = {ok:true} | {ok:false, kind:'exit'|'timeout'|'engine', exitCode?, cause?}
 */
```

## D. TaskId and dedup

```mermaid
flowchart TB
    subgraph refs ["reference forms — all resolve to TaskId"]
        R1["task: lint"] --> RES
        R2["task: qa:lint"] --> RES
        R3["task: lint, vars: {MODE: fast}"] --> RES
        R4["CLI: taskrun lint MODE=fast"] --> RES
        RES["resolver (provider+ns+name + varsFingerprint)"] --> ID[TaskId]
    end
    ID --> RK["dedupKey(task, call) according to run:"]
    RK --> D1["always: no key → always runs"]
    RK --> D2["once: taskfile:name → Map<key,Promise>, the joiner inherits the owner's result"]
    RK --> D3["when_changed: hash(canonical-AST compiled) → same"]
    ID --> CACHE["state (phase 2): .task/checksum/<name> = hash(basename+content of sources)<br/>⚠ vars do NOT enter the sources checksum"]
```

In Node the check+set of the `Map<key,Promise>` is atomic between `await`s — no mutex.

## E. Scheduler

```mermaid
sequenceDiagram
    participant CLI
    participant SCH as scheduler
    participant DR as driver
    participant IO as output
    CLI->>SCH: run(sequential targets unless --parallel)
    SCH->>SCH: dedupKey according to run: (always=no dedup)
    par deps ALWAYS in parallel (semaphore --concurrency)
        SCH->>DR: dep A steps (sequential)
        DR-->>SCH: {ok:false, kind:'exit', exitCode}
        SCH->>IO: echo LogCmd + stream (interleaved)
    and
        SCH->>DR: dep B steps
        DR-->>SCH: ok
    end
    alt default (no failfast)
        SCH->>SCH: wait for ALL, AggregateError in declarative order
        SCH->>CLI: cascading failure (wrapping per TaskId)
    else failfast
        SCH->>SCH: cooperative abort: dispatch no more + cancel in flight
        SCH->>CLI: first error + cancelled
    end
```

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Running: scheduled (concurrency slot + dedup lost)
    Running --> Done
    Running --> Done: up-to-date (phase 2, status middleware)
    Running --> Failed: step failed (kind exit/timeout, no ignore_error)
    Queued --> Aborted: ONLY with failfast
    Running --> Aborted: failfast + signal → drivers in flight
    Done --> [*]
    Failed --> [*]
    Aborted --> [*]
```

Rules: without `failfast`, siblings in flight **finish** (there is no `Aborted` state for them); `Promise.allSettled`
+ reconstruction of the declaration order (`Promise.all` does not work); semaphore with **release/reacquire** around
nested waits; Ctrl-C with a counter (1st/2nd log only, 3rd hard exit), children never `detached` nor re-signaled
(they die by process group, exit 130).

## F. Template / context

```mermaid
flowchart LR
    L1["1 process environment"] --> CTX
    L2["2 specials: TASK, TASKFILE, TASK_DIR, ROOT_DIR,<br/>CLI_ARGS, CLI_ARGS_LIST, EXIT_CODE (phase 2)…"] --> CTX
    L3["3 taskfile env:"] --> CTX
    L4["4 taskfile vars: ← CLI K=V merges HERE"] --> CTX
    L5["5 IncludeVars (phase 2)"] --> CTX
    L6["6 IncludedTaskfileVars (phase 2)"] --> CTX
    L7["7 vars of the call (task: foo, vars: {})"] --> CTX
    L8["8 vars of the task itself (ALWAYS wins)"] --> CTX
    CTX["ordered-map + sequential set<br/>Merge: overwrites value keeps position<br/>ReverseMerge: reorders to the front (CLI/specials)"] --> T
    T["render(str,ctx) — subset dot-vars + minimal funcs<br/>nonexistent → '' (compat) | --strict-vars → error (dialect)"] --> STEP["step/dep compiled<br/>Cmd (executes) + LogCmd (masks secrets, phase 2)"]
    SH["sh: vars → spawn bash -e -c in the task's dir<br/>cache PER STRING (2 vars same sh = 1 spawn)<br/>trim of exactly one trailing newline<br/>--list/--dry use fast-compile: they do NOT run sh:"] -.-> CTX
    REF["ref: vars → object without serializing"] -.-> CTX
```

**Child environment** (separate from templating): `os.Environ()` + `env:` taskfile→task→dotenv(phase 2), without
overwriting existing keys, scalars only. Vars ≠ env always.

## G. Includes / recipes

```mermaid
flowchart TB
    subgraph providers ["spec providers (registry, extensible like drivers)"]
        P1["file: ./Taskfile.yml"]
        P2["hub: note from the hub — phase 3"]
        P3["url:/git — phase 3 (pinned checksum + TOFU or NO GO)"]
    end
    P1 & P2 & P3 --> LOAD["loader → same parse/validate"]
    RECETA["recipe = taskfile + required params (requires:, phase 2) + prereqs + meta"] --> PUBLISH["versioned, referenceable"]
    PUBLISH --> SB["driver sandbox: tmp dir, env allowlist,<br/>identical recipe local/container"]
```

Includes mechanics (phase 2, already specified): DAG of files with vertices per URI (read dedup, one same
file under 2 namespaces = 2 edges), merge in **reverse topological order** (children before the parent),
namespacing **by rewriting** of internal deps/cmds (`ns:task`; `:abs` escapes; `ns` → alias of `ns:default`;
`excludes` with `ns:*`; `flatten` opt-out with conflict ⇒ error), `version` with exact semver equality, result:
a single flat spec, immutable, `Get` O(1).

## H. Feature → layer map

| Feature | Layer touched |
|---|---|
| new executor (sandbox, container, ssh) | `exec/registry` + driver |
| new bash-in-JS primitive (`assert`, `http`, `wait-for`) | `builtin` driver + table (auto-doc `task builtins`) |
| `for` / YAML sugar | validate (static) + **compile** (dynamic) — scheduler unaware |
| `run:`/dedup | scheduler's `dedupKey` — ignores drivers |
| `status`/`sources`/`preconditions` | runner middleware over `TaskId` — ignores drivers |
| hooks (`onTaskStart`…) | scheduler event bus; middleware/telemetry are consumers |
| new spec provider | `spec/loader` registry — rest unchanged |
| output/visual | `output` sink (text today; TUI kit tomorrow) — rest unchanged |

```mermaid
flowchart TB
    CORE["core: IR + scheduler + registry"] --- DR["drivers"]
    CORE --- MW["middleware: status, hooks"]
    CORE --- OUT["output sink"]
    VAL["validate: sugar → IR"] --> CMP["compile per invocation<br/>(vars, sh:/ref:, for:)"] --> CORE
    PRV["spec providers"] --> VAL
    DR --> B1["shell"] & B2["builtin"] & B3["task-ref"] & B4["sandbox"]
    MW --> H1["state .task/ (phase 2)"] & H2["hook bus (phase 2)"]
```

## I. Output spec (output)

Contract `wrap(stdout, stderr, prefix, cache) → { out, err, close(err) }`:
- `interleaved` (default, phase 1): raw; the echo `[task] LogCmd` goes to stderr **outside** the wrapper.
- `prefixed` (phase 2): a single writer, **full line** (buffer until newline/close), cyclic 12-color per
  task *seen*, `prefix:` templatable.
- `group` (phase 2): full buffer, templatable `begin`/`end`, `error_only:` decided in `close(err)`.
- Silent cascade: `call ‖ cmd ‖ task ‖ taskfile ‖ CLI(--silent/--silent-task)`.
- `--dry`: echo already printed and return **before** wrappers/fingerprinters (no state touched, no `sh:` run).

## J. Closed decisions

| # | Decision | Resolution |
|---|---|---|
| 1 | Name | addon `taskrunner`, command `taskrun` |
| 2 | Shell driver | `bash -e -c` with `sh -e -c` fallback (forced errexit = Task's failure semantics) |
| 3 | Concurrency | deps always parallel; CLI sequential except `--parallel`; `--concurrency N` default no cap |
| 4 | Undefined vars | compat default `""`; `--strict-vars` = dialect |
| 5 | Abort | default no cancellation (ordered join); `--failfast` cancels |
| 6 | State | phase 2: `.task/` next to the root Taskfile (go-task compatible); `~/.taskfile-ts/state/` only for the dialect |
| 7 | Builtins | phase 1: `echo`/`write`/`sleep` (validate the architecture); phase 2: `assert`/`http`/`wait-for`/`copy` |
| 8 | Sub-recipes | = referenceable task (namespace+vars+`run:`) |
| 9 | Not ported | `watch`, `taskrc`, wildcards, Task's remote nodes, `Taskfile.override.yml` — clear error if they appear |
| 10 | Boundary | `lib/` without CLI imports; logger/output bridge in `plugins/`; CLI's `yaml` via `importPackage` |

## K. North star: VM of operation DSLs (addendum 2026-12-18)

The final goal is not "a runner with extras" but a boring host over which each operation language of
the team (legacy e2e, e2e v2, in-house terraformer, runbooks) is **frontend (lowering) +
effect package (drivers) + data policy (captures/outputs)**.

Separate planes:
- **Dynamic per domain**: YAML grammar (lowering registry), drivers, capture shapes, reports.
- **Closed per core**: scheduling (frame loop), semaphore leases, dedup by run:, cancellation,
  typed result (exit|timeout|engine). The "bytecode" is not pluggable.

Capacity proof (planned consumers):
| consumer | required primitives | status |
|---|---|---|
| e2e batches/captures | bounded scheduling node, capture-scopes, http/rsocket drivers, redaction | P0 priors (B1-B6) |
| e2e v2 | hooks, recipes requires: | phase 2/3 |
| terraformer | status/sources (drift), honest --dry (=plan), outputs, apply/destroy as tasks | = phase 2 of Task compatibility |

Rule of three: the DSL API is designed against e2e (1st consumer), refactored against the 2nd,
frozen with the 3rd. No frontend without a real consumer.

## L. Core v4 — true composite + strategy visitor (DECIDED 2026-12-18)

Replaces the ad-hoc interpretation of §E/§F where they conflict. The IR becomes a recursive
tree of uniform data; execution is a frame loop that dispatches strategies by registry.
**Hard invariant: zero `switch`/`if (kind ===…)` in the interpreter; dispatch is always lookup.**
Non-negotiable gate: the full suite (unit 33 + selfhost 11 + e2e + recipe lint) must stay green
without changing any observable result of the Taskfile subset.

### L.1 Node taxonomy (pure data, no callbacks)

```ts
type Node =
  | { kind:'task',     id:TaskId, deps:Node[], body:Node }          // root container per invocation
  | { kind:'seq',      items:Node[] }                              // cmds in order
  | { kind:'parallel', items:Node[] }                              // deps (always parallel, like Task)
  | { kind:'expand',   source:string, as:{item:'ITEM',key:'KEY'}, body:Node }  // for: → N LAZY expansions (no cloning N times)
  | { kind:'guard',    test:GuardTest, onFalse:'skip', body:Node } // platforms/if: → silent skip = success
  | { kind:'call',     resolve:RefExpr, vars:VarMap }              // task-ref/dep → core's Join command
  | { kind:'effect',   driver:string, args:unknown, env:EnvMap,
                      dir?:Path, timeout?:Ms, ignoreError?:boolean,
                      silent?:boolean, logCmd?:string }             // leaf → driver registry
type GuardTest = { kind:'platforms', accepts:string[] } | { kind:'shellProbe', script:string }
```

Each node carries `src: Source { file, line, col }` (from the `yaml` AST) — enables errors with snippet
and `task explain` without a second pass. Phase 1 compilation (var layers, `sh:` with cache, `for:`)
is re-expressed as: vars/`sh:` resolve in *lower-to-plan* per invocation; `expand` keeps the
body without copying and the frame iterates the source in the loop (lazier than the current clone).

### L.2 Dynamic dispatch: strategies by registry (open visitor, closed commands)

```ts
type Strategy = {
  init(frame, node, svc) → Cmd[]                 // when entering the node
  step(frame, node, svc, event) → Cmd[]          // on each event of its children/effects
  // no side effects of its own: it ONLY returns commands; the core executes them
}
type Cmd =
  | { op:'spawn',    effect:EffectSpec, lease:true }      // leaf effect (the core acquires/releases the lease)
  | { op:'join',     target:TaskId, mode:DedupMode }      // enters the core's dedup/wait-graph
  | { op:'finish',   result:NodeResult }                  // success/fail/skip with kind PRESERVED
  | { op:'fail',     cause:FailCause }
  | { op:'schedule', childFrames:Frame[] }                // parallel/seq ask to dispatch children
  | { op:'skip' }

strategies: Record<Node['kind'], Strategy>   // single lookup; registering a new 'kind' = registering a strategy
```

- **Real open/closed**: `retry`, e2e batches or `until` will be registered strategies without touching the loop;
  the loop only knows the closed set of `Cmd` (which is where the invariants live: leases, cancellation,
  dedup, dry, timings).
- The strategy CANNOT: take leases directly, await its own promises, mutate `svc.state`, or produce
  effects without `spawn`. Unknown commands = engine error (never silence).

### L.3 Iterative scheduler (frame loop, zero call-frame recursion)

```mermaid
flowchart TB
    Q["queue of ready frames"] --> D["dispatch frame: strategies[node.kind].step(event)"]
    D --> C["commands Cmd[]"]
    C -->|spawn| E["core: lease.acquire → driver.run → event done/timeout/abort"]
    C -->|join| W["core: dedup(run:) + wait-edge in the WAIT-GRAPH"]
    C -->|schedule| Q
    C -->|finish/fail/skip| R["core: result to the parent frame (kind intact)"]
    E --> Q
    R --> Q
    W -->|parent resolved| Q
    W -.->|"edge closes a cycle"| ERR["WaitCycleError with chain (B2 by construction)"]
```

`Frame = { node, ip, children, state }` lives in heap; execution state stops living in stack
closures. Direct consequences: **B1** (lease per `spawn`, never nested: `join` does not retain a slot)
and **B2** (explicit wait-graph detects self-join and cycles between owners in flight) become
structurally impossible; **B3** (`kind` travels intact through `finish`→parent); **B4** (`dry` makes
the core answer `spawn` with `describe-only` and `guard` probes with skip-evaluable, and `sh:`
uses the resolver's fast branch: no effects).

### L.4 Error-model rules (fixed by design)

1. `NodeResult.kind ∈ {exit, timeout, engine, aborted}`; the strategies rewrap with their TaskId
   but NEVER reclassify (B3).
2. `ignoreError` only applies in the frame of the `effect` owning the flag, and only to `exit|timeout`.
3. `parallel` without failfast: drains all children and aggregates by node index order (not arrival);
   `Promise.all` forbidden in the core — manual join by index.
4. Cancellation: the loop is the only one that may emit `abort`; strategies receive `aborted` as
   an event and respond `fail(130)` — they never cancel directly.
5. Reporting: ordered list of invocations (identity = TaskId+invoke#, not name) — B6.

### L.5 Migration plan (strangler, with regression gate) — ✅ COMPLETE 2026-12-18

```
1. Characterization:   freeze current behavior in barrier fixtures (acceptance list from
                       research/REVIEW.md §d) + repros B1..B6 as tests (B1/B2/B4 fail on purpose:
                       they document the bug)
2. interpreter/:       nodes.ts + strategies.ts + loop.ts (core v4) BEHIND the same runTargets() signature
3. Internal A/B flag:  TASKRUNNER_ENGINE=classic|frames → run the suite against both, diff of traces/exit/states
4. Parity ≥118 dogfood: the real ~/Taskfile.yml (list/dry/stats) identical on both engines
5. [x] Switchover: frames default and CLASSIC ELIMINATED (scheduler.ts, taskRefDriver, ctx.call — no consumers)
```

Untouched during the refactor: validate/compile public surface, drivers contract, sinks, CLI shim,
lint recipes. Fixes B5 (cache with in-flight promise) and B6 (per-invocation reporting) enter as
part of the new core, not as a patch to the old one.

### L.6 Self-imposed lint (architecture made recipe)

New rules in `lint/rules/taskrunner.yaml` so that "no ifs/switches" is machine-checkable:
- `text_forbidden`: `switch\s*\(` and `\.kind\s*===` in `lib/interpreter/*.ts` (exceptions listed with a comment).
- `required_paths`: `lib/interpreter/{nodes,strategies,loop}.ts`

> **Nota (2026-12-21):** el mini-motor `lib/lint.ts` fue eliminado del repo; las recetas `lint/` las ejecuta `recipe-lint` (github.com/gizmo-spark/linter) como dev-dependency. Ver ADR-021.
