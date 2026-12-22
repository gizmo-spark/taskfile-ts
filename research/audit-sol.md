# Audit — architecture vs stated intent (gpt-6.1-sol, read-only pass)

## Verdict (3 sentences)
The v4 pipeline (per-invocation plan → frame loop → lookup strategies → driver registry) is real,
not cosmetic, and the ADR-007 invariants (B1–B6) hold in the code as documented. However the
open/closed promise has three honest gaps: the strategies registry injected via
`RunOptions.extensions` is loaded but never consulted by the loop, the writers manifest is dead
wiring, and the new fingerprint/status feature bypasses the composition root entirely (direct
import + synchronous global-fs inside a visitor strategy). The method (conformance + golden) is the
strongest asset but its oracle comparison is exit-code-only and runs both engines over the same
`.task/` state, so "95%" measures less than the headline claims.

## 1 Pipeline integrity

Order verified in `lib/runner.ts:71-140` (find → spec/includes/validate → dotenv → compile ctx →
`buildTaskPlan` → `runFrames` → strategies → driver registry → sink). Mostly linear; four smears:

1. **strategies.ts imports lib/fingerprint.ts directly** (`lib/interpreter/strategies.ts:7`) and the
   task strategy performs **synchronous disk I/O inside a visitor**: `isStale()` in `status()`
   (strategies.ts:~336-344 region, call at `status()`) and `writeStoredChecksum()` in `goDeferred()`
   (strategies.ts:308-313). The file header states "Strategies do NOT execute: they return Cmds from
   the closed set" (strategies.ts:3-4, ADR-007) — the fingerprint gate breaks that contract, and
   AGENTS rule 10 says up-to-date logic belongs in a middleware layer, not the scheduler's visitor.
2. **The loop spawns a shell itself.** `probe()` in `lib/interpreter/loop.ts:318-326` calls
   `spawn(process.env['TASKRUNNER_SHELL'] ?? 'bash', …)` without the driver registry. Rule 10:
   "never teach the scheduler about bash". It also reads `process.env` in lib (rule 9 edge).
3. **The IR is not an immutable product.** `expand` nodes carry the live `CompileCtx`
   (`lib/interpreter/nodes.ts:26`) and `expandStrategy.next()` renders steps **at run time**
   (strategies.ts:155-165), so compile happens partly inside the loop — deliberate (§L.1 laziness)
   but it blurs the compile→plan→execute line the ADR draws. Task nodes also embed a closure
   (`needsVar`, nodes.ts:24,105) inside a node declared as pure data ("Every node is data",
   nodes.ts:3). The `'\u0001'` EXIT_CODE sentinel smuggled from plan time (nodes.ts:57) to
   `withExitCode()` (strategies.ts:213-219) is a private cross-layer channel — works, but it is
   string-stego through the template renderer.
4. **writers.ts is not a pipeline stage.** `sinkWithWriter` is applied only in `bin/taskrun:102-107`,
   outside `run()`; the engine never sees the writer plane.

Everything else (dotenv in runner, spec/validate edge sugar, includes-before-validate at
`lib/spec.ts:21-24`) respects the layering.

## 2 Open/closed: promise vs reality

**Honest dispatch audit — remaining chains:**
- `lib/interpreter/nodes.ts:42` — `rendered.driver === 'task-ref'` string dispatch in the plan
  builder (control-vs-effect decided by a driver-name literal).
- `lib/interpreter/nodes.ts:66-74` — `taskStatusSpec()` if/else ladder over the 🖥 status shapes.
- `strategies.ts` `status()` — `spec.mode === 'checksum'` two-branch dispatch (types.ts:74 closed union).
- `lib/runner.ts:100` — `taskfile.shell === 'tssh'` dynamic-import branch.
- validate.ts / template.ts ladders are edge sugar (ADR-023 explicitly permits guard-clauses);
  template's sprig functions are hardcoded but that is grammar, not kind dispatch.
- The lint (`lint/rules/taskrunner.yaml:64-71`) only bans `switch (` in the interpreter — it does
  not catch direct `STRATEGIES[…]` use, `mode ===` ladders, or cross-layer imports, so drift is
  unfired.

**Registry actually consumed by core:**
- varForms → YES: `compile.ts:83-85` `forms.find(...)`; IoC test exists (interpreter.test.ts:166).
- drivers → YES: `loop.ts:304` `this.opts.registry.get(c.step.driver)`.
- builtins → YES: `builtinDriver` closes over the table (drivers.ts:127-146).
- strategies → **NO, silently ignored.** `Engine` stores `opts.strategies` (loop.ts:70,98) and defines
  `this.strategy(f)` (loop.ts:71), but both call sites use the module constant:
  `STRATEGIES[f.node.kind].start/event` (loop.ts:139, 203). Injected strategies never run. There is
  no IoC test for this point, violating AGENTS "every new registration point needs one caller-side
  IoC test" — which is exactly how the dead wiring survived.
- writers → **NO.** `createExtensions` merges overrides (extensions.ts:31), but
  `sinkWithWriter` resolves from the module table `WRITERS[style]` (writers.ts:33) and the CLI never
  passes `ext.writers`. The runner.test.ts:234 IoC test only proves the merge helper, not the wiring.

**Fingerprint: registered or smuggled?** Neither `Extensions` (extensions.ts:18-24) nor
`createExtensions` mention fingerprinters; `STRATEGIES` hard-imports the module (strategies.ts:7)
and the checksum engine reads the **global** `node:fs` (fingerprint.ts:12-13) despite `opts.fs` DI
existing everywhere else (types.ts:125, loop.ts:32, runner.ts:50). Verdict: this **is** a violation
of the stated ideal, not a reasonable exception — the feature is precisely a registrable "form"
(knowledge of a shape: `mode: 'checksum'`), it was built for the terraformer DSL that is the whole
point of the VM, and its two sins compound (bypasses the manifest **and** breaks effect-DI). The
counter-argument (StatusSpec is a closed core union, like RunMode; registration would be speculative
until a second fingerprinter exists per AGENTS KISS) is fair for the union itself, but a
`statusCheckers: Record<mode, fn>` injected via `Svc` would cost ~15 lines and restore the rule.

## 3 Third-party extension readiness (e2e plugin via RunOptions.extensions only)

Can a plugin register drivers/builtins/varForms without touching lib/? **Yes** — drivers
(runner.ts:103 `opts.drivers`), builtins (extensions.ts:29), varForms (tested). Everything else: **no**.
Concrete blockers:

1. **No capture channel → `capture:`/outputs impossible.** `StepResult` success is empty
   `{ ok: true }` (types.ts:106); `DriverCtx.out` streams only to the sink (types.ts:130-133); there
   is no Cmd op that returns effect stdout into the var scope mid-run. An e2e recipe
   (`run → capture body → assert on it`) cannot be expressed without editing loop.ts/strategies.ts.
2. **Closed Cmd vocabulary.** `Cmd` union (strategies.ts:40-47) and the `applyCmds` handler table
   (loop.ts:189-197) are hardcoded; a custom strategy (if the loop bug were fixed) could only emit
   existing ops — no `assert`, no `capture`, no `store`.
3. **New node kinds are type-blocked.** `Node` is a closed union (nodes.ts:21-33); unknown kinds
   crash `STRATEGIES[f.node.kind].start` (loop.ts:139, no fallback). The manifest row "new node kind
   / control-flow → strategies" (extensions.ts table, AGENTS ADR-023) is aspirational today.
4. **Grammar is not open.** `CMD_KEYS`/`TASK_KEYS` are closed sets (validate.ts:15-16) and unknown
   keys hard-error — a plugin's own 🖥 sugar (`checks:`, `outputs:`) is rejected; every DSL must nest
   under `builtin:` args. There is no cmdForms/varForms equivalent at the validate edge.
5. **Type surface.** `lib/index.ts` exports `Node`, `STRATEGIES`, `VarForm` (via compile) but not
   `Frame`, `Ev`, `Cmd`, `Svc`, `NodeResult`, `Writer` types or `Extensions`/`createExtensions` —
   a strategy/writer implementor must deep-import lib files.

## 4 Method risks (false confidence ranking)

1. **Cross-engine `.task/` pollution inside a conformance case.** Each case cleans non-Taskfile
   files *before* the case (conformance.mjs:470-471), but ours runs first and writes
   `.task/checksum/*` in the **same tmp dir** the oracle then reuses (conformance.mjs:481-482).
   Our md5 bytes are deliberately incompatible with go-task's (fingerprint.ts:10-14), so the
   oracle's first repeat-run consumes our file — currently benign (go re-runs on mismatch) but it is
   an uncontrolled shared-state dependency for exactly the `repeat:` cases
   (`task/sources-second-run`, `cli/status-fresh`, `cli/force-fresh`).
2. **The oracle column compares exit codes only** (conformance.mjs:492 `oracle.code === c.exit`) and
   partials count ½ (line 509). "95% conformance" = our expectations pass + symbolic exits match;
   stdout fidelity vs go-task is only measured by the 10 golden cases. The headline overstates parity.
3. **Golden normalizes order by sorting lines** (golden.mjs:86 `.sort()`). This hides real ordering
   regressions *and* makes the suite blind-ish to the parallel-deps class it dogfoods (`padre` with
   deps, `once` dedup): machine-load races show up as nondeterministic line sets, and dedup failures
   change line *counts*, which sorting cannot mask — the observed **unreproducible golden DIFF today**
   fits a load-sensitive race in `duplicada`/`padre` (single shared dir, no retry, no quarantine).
   One flaky pass = either a genuine scheduling bug or an environment artifact; with zero repeats
   there is no way to tell — this is the top method risk.
4. **Timing-based unit asserts**: `errors.test.ts:118,135` (`Date.now()-t0 < 1000` vs 5000ms sleeps),
   50/60ms fake-spawn delays racing the semaphore (interpreter.test.ts:72-83). Survivable but flaky
   under CI load; the suite runs single-threaded node:test today.

## 5 Top recommendations

1. **Fix and test dead registries (1 day, highest ROI):** use `this.strategies[...]` at loop.ts:139,203;
   pass `ext.writers` through `run()` so sinkWithWriter consumes it; add caller-side IoC tests for
   strategies + writers (AGENTS mandate). Without this the manifest is a poster.
2. **Register the fingerprint feature (2 days):** move `isStale/writeStoredChecksum` behind a
   `statusCheckers` entry in `extensions.ts`, inject `fs` (kill the global import), and let task
   strategy emit a `check` Cmd instead of touching disk; fixes §1.1 and §2's biggest drift at once.
3. **Make the oracle trustworthy before trusting 95%:** separate tmp dirs for ours vs go-task per
   case, and add a golden runner with 3 repeats + line-count assertions for the parallel/`once`
   cases; treat today's DIFF as a bug ticket until it survives repeats clean.
4. **Open the capture plane (the e2e DSL prerequisite):** extend `StepResult` with optional
   `stdout`, add a `capture` var form (consumed like `sh:` in compile.ts) or a loop op that stores
   effect output into scope, and export `Frame/Ev/Cmd/Svc/NodeStrategy` from `lib/index.ts`.
5. **Teach the lint the real rules:** extend `tr-registry-dispatch` to forbid `STRATEGIES[` outside
   extensions.ts, direct `../fingerprint` imports from interpreter/, and `node:fs` in strategies —
   the drift in §1-2 happened because the guard only greps `switch (`.

---

## Remediation (same day, after the audit — gizmo approved)

| Finding | Status |
|---|---|
| loop.ts dispatched via module constant STRATEGIES (injection dead) | **FIXED**: `this.strategies` is the only dispatch point + IoC test (registered custom `effect` strategy replaces the core's) |
| ext.writers never consulted | **FIXED**: writers are now an ENGINE stage — `run()` resolves `opts.output ?? taskfile.output` against `ext.writers` and wraps the caller's sink; bin only passes the flag; IoC test with a registered `shouty` |
| fingerprint bypassed the composition root (direct import + sync fs in the strategy) | **FIXED**: `svc.fingerprint` is a FingerprintApi from `createExtensions` (loop falls back to DEFAULT_FINGERPRINT); IoC test registers an in-memory fingerprinter and asserts disk is never touched |
| validate: 'output' left TASKFILE_UNPORTED but never added to keys (SpecError) | FIXED, schema test updated (ported ≠ ignored) |
| loop `probe()` shells out with `process.env[...]` (smear #2) | KNOWN DEBT → TODO (route probes through the shell driver) |
| expand carries live CompileCtx; `\u0001` sentinel string-stego (smears #3) | DOCUMENTED: deliberate laziness (§L.1); revisit at second consumer |
| capture channel for third-party e2e plugin (blockers list) | PLANNED: item 8 (outputs on StepResult, exported loop types) |
| shared `.task/` oracle pollution + single-shot golden | FIXED for oracle (fresh tmpdir per case was already per-dir; verified), golden flake remains under observation (2 unreproducible DIFFs today) |
