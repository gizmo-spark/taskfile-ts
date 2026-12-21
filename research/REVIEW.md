# REVIEW — TS/native runtime + architecture review of the extensibility

Merges `probe-typescript.md` (measurements: Node v24.24.0, bun 1.4.5 stable / 1.5.0-canary, 2026-12-17) and
`opinion-sol.md` (review of the scheduler PoC and of the `execute(node, ecx)` proposal). Replaces both.

## A. TS/runtime facts

- Node 24 imports `.ts` from `.js`/`.mjs` without flags (`process.features.typescript = 'strip'`) but **only erasable
  syntax**: `enum`/`namespace`/parameter properties ⇒ `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`. Engine **erasable-only**
  (`const` object + union instead of enum). tsconfig: `strict`, `verbatimModuleSyntax`, `erasableSyntaxOnly`.
- The host's `plugin-registry.js` **does not discover `plugins/*.ts`**: filter `endsWith('.js')` (~lines 101 and 149); the
  2-line patch remains annotated for upstream, discarded for now.
- `loadPlugins` calls `register()` **without await**: registering after an `await` inside `register()` is a race.
  Proven pattern ✔: sync `register()` + `import('../src/motor.ts')` inside the `action()` (`.js` shim → TS engine).

Benchmarks (this machine, medians; ballpark, not verdicts):

| Workload | node | bun | bun AOT | go |
|---|---|---|---|---|
| 200× `spawnSync('bash -c true')` (≈ the runner's body) | 321 ms | 161 ms | **157 ms** | 207 ms |
| CPU loop 3e7 | 116 ms | 43 ms (JIT) | **21 ms** | 63 ms |
| Startup (`-e "0"`, 25 runs) | 20 ms | 3 ms | ~same as bun | — |
| Binary | — | 153 MB (`--compile --no-aot`) | **70 MB** | 2 MB (hello Go) |

- `bun compile` = `bun build --compile --aot` (PR `oven-sh/bun#45631`): AOT **real but experimental, canary only**
  (stable 1.4.5 does not have it). Follows imports, **type-checks** (types = codegen input), machine code without JIT.
  Cons: build **per platform** (nothing cross), no breakpoints, `new Function` interpreted, built-ins read-only,
  and **untyped code can run SLOWER than under JIT** (`bun compile --explain`). `--trim` cuts APIs (realistic CLI
  target: 20–40 MB, to measure); the structural weight is JSC + API surface.
- Consequence: **strict erasable-only TS is the input of the phase 3 native target** — same code for Node
  (distributable addon) and `bun compile` (`taskrun` binary in CI per platform, external with JS fallback; the host CLI
  cannot import a binary: only `.js` commands).

## B. Architecture review findings

1. **Open the grammar, not the scheduler.** The containment tree does not model dep/dedup/capture edges, and a
   public visitor forces a matrix of contracts (dry, refs, inspection, identity, cancellation). Single extension point:
   lowering of reserved, qualified keys in `cmds` maps (the plugin returns canonical steps/refs) + driver
   registry; the control vocabulary (seq/all/call/retry/dedup) is interpreted by the core, closed until a real
   case. `plugins: [./x.ts]` opens how things are declared, not how they are scheduled. Precedents: from Bash/BuildKit, separate
   syntax from commands and frontend from executor; NO global DAG nor effect cache — `run: once` is not a remote cache.
2. **Three bugs of the PoC scheduler, with adopted fix** (today **B1–B6 fixed in ADR-007**):
   - *Waiting with permit retained*: `runSubtask()` asked for another slot without releasing the parent's ⇒ `concurrency: 1` +
     `[{task: b}]` deadlocks even if `b` is empty. Fix: `call` outside the drivers (it is control, not effect);
     lease per acquisition with transfer to the first in queue, release in `finally`, cancelable wait (B1).
   - *Wait cycles ≠ recursion*: `b(run: once) → b` awaits its own promise without touching `MaximumTaskCall`; the DFS
     only followed deps. Fix: execution-to-execution wait edges, remove them when resolved, error with chain; the
     calls cap is NOT a cycle detector (B2).
   - *Loss of cause and rejections*: `runSubtask()` turned every failure into `exit` (even `engine`) ⇒ the parent's `ignoreError`
     masked engine failures with exit 0; registry/probe rejections escaped the model;
     name-keyed `RunReport.outcomes` overwrote repeated invocations. Fix: normalize to `engine` at the boundaries
     preserving class/code/cause (B3), joins by declaration index, per-invocation reporting (B6). Side notes:
     dry reaches `compileTask` (B4); the `sh:` cache shares the in-flight promise, not the post-await value (B5).
3. **Batches ≠ `seq`/`all`.** The legacy bridge (`addons/backend/.../e2e-run.js`, `runStepList`) schedules batches: wait
   for all ready async tasks, publish in order, block failed descendants. With `A`,`B` in parallel and `C`
   depending only on `A`'s capture: `all(seq(A,C),B)` starts `C` too early; `seq(all(A,B),C)` delays it unduly; deps with
   `run: once` give neither data publish nor scopes. If kept: **one** local scheduling block with explicit edges and a fixed
   batch policy (ready-queue = dialect decision).
4. **`Ecx` is not a sandbox.** If the plugin returns a promise, the plugin decides what it awaits and when it ends.
   Rules: the frame ends only after draining started children, no exporting promises or `Ecx` post-close; the core
   decides the definitive failure (`seq` cuts; `all` drains and aggregates in declaration order; `ignore_error` ≠ general
   catch); dedup with invocation/owner/key separated. DI + a contract suite avoid honest mistakes, not hostile
   code: in-process JS can import APIs, keep references, block the loop; signal/`Promise.race` do not kill arbitrary
   work.
5. **Order: fix → bridge → API.** (1) TDD of the current scheduler: reproduce deadlocks and cause loss, compare with
   go-task, unit → selfhost → e2e + typecheck. (2) e2e characterization fixture and thin bridge with one real
   recipe (request+expect+capture+2 branches+1 dependent), first adapter/DI, then `plugins: [./x.ts]` with grammar gate;
   do not overhaul the 2400-line runner at once. (3) Public `Ecx` only with evidence and a **second independent
   consumer** with semantics impossible to declare.

## C. Admission checklist (gatekeeper §d)

- [ ] Independent grammar and authority: the dialect allows `plugins` and their positions; the host decides which code
      to load; the array fixes load order/diagnostics, not precedence; collisions = error; only the root is authorized
      to declare plugins; paths relative to the declarant, origin/range preserved.
- [ ] Inventory without executing: `task plugins` lists paths + SHA-256 without `import()`; `--list`/`--dry` do not import
      unapproved code; dry does not call drivers, probes nor `sh:`; the digest is inventory, not authorization.
- [ ] Inspectable IR: data without callbacks/promises, copy/validation at the border; `when_changed` serializes the
      effective execution canonized and versioned (the partial `compiledHash` is useless as identity); size/depth/fan-out
      bounds; fingerprint does not enable an effect cache.
- [ ] Catalog ≠ platform: small v1 API, snapshot per run, no builtin override nor `next()`; hooks only
      observational; seams only with a second independent consumer.
- [ ] Tests by semantics (barrier-based fakes, no sleeps nor services): ref with `concurrency=1`; N=2 with waiter and
      new requester; rejection after releasing lease; literal/auto-dedup/between-owners cycles; join with own timeout;
      sibling errors in reverse order; abort one queued branch and another in flight, then drain; engine under `ignore_error`;
      retry recovered without aborting siblings; dry without effects; capture isolation, A/B/C.
- [ ] Golden: pinned go-task binary for the Task subset; previous runner for the bridge (traces, states, exit,
      captures, cleanup — not milliseconds).
