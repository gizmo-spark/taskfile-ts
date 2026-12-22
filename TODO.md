
## Post-ADR-023 plan: every remaining item as a REGISTRATION (not a core edit)

| # | Feature (conformance 🟡/⛔) | Extension point | Files touched |
|---|---|---|---|
| 1 | ✅ DONE 2026-12-21: status+sources+generates con lib/fingerprint.ts (.task/checksum, content-hash, globs→stale); conformance 94% | — | — |
| 2 | PENDIENTE chiquito: run: when_changed a nivel cmd usa el mismo hasher (fase 2) | fingerprint.ts | — |
| 3 | ✅ DONE 2026-12-21: for split/as/matrix/literal faithful to probed 3.54 oracle (KEY dropped; matrix via {{.ITEM.K}}); conformance 86→90% | — | — |
| 4 | output: prefixed/group (WrapWriter ⚙️) | registry of writers: sink built from ext.writers[style] | extensions.ts (+writers), lib/writers.ts (new) |
| 5 | ✅ DONE 2026-12-21: defer + EXIT_CODE fiel al oraculo (sentinel, LIFO, ec=0 al triunfar); conformance 90→92% | — | — |
| 6 | prompt: / interactive | new driver `prompt` in ext.drivers (drivers ARE the registry) | extensions.ts + builtins |
| 7 | ✅ DONE 2026-12-21: --status (exit informativo 0/1, probe oráculo) y --force sobre el fingerprint | cli 54 casos, 94% | — |
| 8 | e2e plugin (capture:🖥 / outputs⚙️) | FIRST real external consumer of the manifest: http/assert builtins, batches strategy | separate plugin project (ADR-011 rule of three) |
| 9 | dotenv per-task + propagation | var form exists; envChain merge missing | nodes.ts (2 lines) |
| 11 | Port go-task `testdata/` fixtures as conformance seeds (upstream-sync protocol, AGENTS.md) | conformance.mjs | research/REFERENCIA-GO-TASK.md |
| 10 | ts-sh: globs, pipeline streaming, $() | own repo; driver interface unchanged | deps/ts-sh |

Attack order (conformance ROI + dependencies): 3 → 5 → 1+2 → 4 → 7 → 6 → 9 → 8 → 10.
Each lands with: feature + regenerated conformance baseline + one IoC test for its registration point.

# TODO — taskrunner (v4: composite + visitor strategies first)

North star: ESPECIFICACION §K (VM of DSLs). Design of the current milestone: §L (true composite, strategy
visitor, frame loop). Absolute gate: **unit 33 + selfhost 11 + e2e + recipe lint + dogfood
(~/Taskfile.yml 118 tasks) with no observable regression**. Rule of three before freezing the public API of
plugins (the refactor is internal; declarable `plugins:` stays behind the second consumer).

## Milestone 1 — Characterization — ✅ closed with the refactor (2026-12-18)

- [x] repros B1–B6 → today they are the tests of `test/interpreter.test.ts` (partial barriers: they use short
      delays, migrate to pure signals when the suite is touched)
- [x] A/B classic→frames done and classic dead; trace snapshots → `web/sim/traces.json` serves as baseline
- [x] automated golden vs binary `task` 3.54 in isolated /tmp — DONE: tools/golden.mjs 10/10,
      lives in the root check (ADR-018: raw stdout + exit 201)
- [x] REVIEW.md §C admission checklist as fixtures: `test/admission.test.ts` with pure barriers
      (lease N=2 waiter + rejection, join with its own deadline, cycle between owners, batches A/B/C) +
      fixes they exposed: wait-graph DFS in `wouldCycle`, semaphore with FIFO transfer and name
      of the failed dep by original index

## Milestone 2 — Core v4 (§L): composite + strategies + loop — ✅ DONE (dcc7ce9 + kill of the classic)

- [x] `lib/interpreter/nodes.ts`, `strategies.ts`, `loop.ts` (7 nodes, dispatch by lookup, closed Cmds)
- [x] B1–B6 fixed (see commit dcc7ce9) — waiters by ancestors, settled-store, leases only on spawn
- [x] A/B classic→frames: the legacy suite passed over frames WITHOUT touching asserts
- [x] **Classic eliminated**: `lib/scheduler.ts` deleted; `taskRefDriver` and `ctx.call`/`callChain` too
      (no consumers); `RunReport` lives in types.ts; runner calls `runFrames` directly
- [x] Lint: `tr-registry-dispatch` (no switch in interpreter) + `tr-v4-layout` — 0 violations

## Milestone 3 — What the new core enables (immediate, background)

- [x] `taskrun explain [t]` — describePlan ⚙️ in lib (the web sim can reuse it); makes
      the parallel-deps convention explicit
- [x] errors with line (locate.ts heuristic; real AST ranges remain optional)
- [x] hook bus = opts.hooks over the trace emitter (purely observational; ADR-011 fulfilled)
- [x] real failfast: AbortSignal ⚙️ in the driver contract, cascading kill, real cause first
- [x] timeout per task/dep/cmd-task = deadline of the FRAME over its subtree (124); joiner does not kill the owner
- [x] sprint leftovers: snippet with caret in the error (`line N, col C` + source + caret; the path
      of `checkKeys` now includes the key), `builtin:sleep` respects `ctx.signal` (failfast/timeout abort
      it), and injectable real AST locator (`parseDocument` of the yaml via plugin; heuristic fallback)

## Milestone 4 — Architecture guards (same PR as milestone 2)

- [ ] New recipe lints (lint/rules/taskrunner.yaml): `switch(`/`.kind ===` forbidden in
      lib/interpreter/*.ts; `required_paths` of the three §L.6 modules
- [ ] `task explain` must show any registered strategy (admission criterion for new nodes)
- [ ] AGENTS.md: add the invariant "dispatch by registry, closed commands, strategies without effects"

## Explicitly deferred (rule of three — DO NOT touch until the second consumer)

- Plugins declared `plugins: []` with `syntax:` (open lowering) — the design waits for e2e-as-plugin
- PUBLIC node strategies (retry, e2e batches) — first as core strategies, promote them
  to plugin API only with a real external consumer (see REVIEW.md §B: closed IR vs public execute())
- createEngine() factory, sandbox driver, hub: providers, bun-AOT binary (original phase 3 plan)
- `for: split:/as:`, `matrix:` (modeled over `expand`, but after the switchover)

## Original backlog preserved (phase 2 Task-compat, lives AFTER core v4)

- multi-level includes (diamond DAGs, IncludeVars, AdvancedImport relative dir, excludes/flatten)
- status/sources/generates + `.task/checksum` go-task compatible + statusOnError + --force/--force-all
- preconditions {sh,msg} + requires + dotenv propagation + prompt/interactive
- output prefixed (full-line carry-over) + group + error_only + template prefix
- timeout per dep/cmd with its own cause (today only per step) — the loop makes it nearly trivial
- ignore_error at include level; secret + LogCmd; wildcards ns:* (or declare unported); per-task failfast
- `--strict-vars`, `onError: warn` as declared dialect; e2e v2/terraformer per §K

## Watch: go-task is moving (verified 2026-12-21)

- **"Taskfile next" is not a product**: it is the docs channel of **v4** (`website/src/next`) —
  the public page shows the docs of what is coming. V4 roadmap (issue #3055, under consideration):
  * vanity domain; **scoped variables**; **deprecate `preconditions` in favor of `if` with halt mode**;
  **finally separate `env` from `vars`** (they admit the confusion we port faithfully);
  **rename `ignore_error` → `continue-on-error`**.
  → Our impact: when v4 ships, `validate` must gate `version: '4'` with a clear error BEFORE
    promising compat; and several of our dialect decisions (strict-vars, onError warn)
    suddenly end up *more* aligned with the future of the standard than with its past.
- **v3.55 (Dec 2026) ships its own embedded POSIX coreutils** (blog "an-update-on-the-coreutils") —
  TOTAL convergence with our `builtin:` thesis (ADR-004/012): upstream ended up inventing the same
  thing as our JS-primitives driver. Annotate names/semantics when we define
  assert/http/wait-for; Note: the local reference clone is 3.54, re-download to compare.
- v3.55 also fixed "report ALL failed deps in declaration order" — our
  golden verifies against 3.54... if the CI runner installs latest, the case matches anyway.

## IDEAS stolen from go-task's workflows (productive curiosity)

- [ ] `actions.lock` + verify job (supply chain: pin each action by SHA and validate it) — candidate
      once the repo has real users
- [ ] `release-nightly` cron: nightly tag with binaries for testers (cheap: same binaries job,
      daily cron + prerelease)
- [ ] job that tests the shell completions (we don't even have completions — future CLI feature)
- [ ] `lint-jsonschema`: validate data against its schema in CI — applies directly to our lint
      recipes and to examples/ fixtures

## CI as a Taskfile (the portability bet)

- [ ] make each step of the workflow a `taskrun --file Taskfile.yml ci-*` → the same CI definition
      runs locally, in Actions and in any future runner (see decision in proposed ADR-020)

## Session notes

- bridge in place until the e2e-plugin arrives: invoke the legacy e2e runner as a shell step
  with its exit codes; the batches of the legacy e2e remain specified in REVIEW.md §B
  (do not lose: complete batch → publishes in order → blocks only descendants)
- decisions of the day: the IR was not composite (accepted); no recursion → frame loop; dynamic
  visitor strategies without ifs/switches; e2e is a plugin of the runner, not the other way around
- docs: ADR.md (decisions) · DESIGN.md (human) · ESPECIFICACION §L/§K · REFERENCIA-GO-TASK (go-task behavior + DIFs) · REVIEW (TS/AOT + sol review)

## Dialect candidates distilled from Kestra (see research/REFERENCIA-KESTRA.md — category: orchestrator, not competition)

- [ ] `capture:` 🖥 → evolve it into **outputs per step-id with lazy resolution** (render on consumption, Kestra's `{{ outputs.step.key }}` style) — decides the e2e plugin design
- [ ] **typed inputs** per recipe (`type/required/default`) — feeds Q1/Q2 of the ADR and the "recipe format" phase 3
- [ ] declarative `retry:` per step (constant/exponential; only silences exit/timeout, never engine ⚙️)
- [ ] args schema per driver **as data** → the recipe lint can validate `builtin:`/`driver:` against its own schema
- [ ] NEVER bring: server/DB/queue, remote plugin auto-install, Turing-complete templating, global QUEUE concurrency (clashes with ADR-006)
