# ADR — taskrunner (architecture decisions)

Format: number · decision · why · consequences. One decision = one entry; no prose.
📄 = YAML/DSL concept (what the user writes) · ⚙️ = engine concept (what the engine does)

- **ADR-001 Port of the go-task core in Node/TS, zero runtime deps.** go-task has no Node SDK and the ecosystem policy is to minimize dependencies. → We are compatible with the Taskfile FORMAT; the `task` binary is only used as an optional golden, never as a dependency.

- **ADR-002 TS erasable-only (no enum/namespace), strict.** Node ≥22.18 erases types on the fly (the addon runs without a build) and `bun compile --aot` uses the types to generate machine code. → same code in Node, bun and tests; non-erasable syntax is forbidden (lint enforces it).

- **ADR-003 Dialect = declarable superset.** 🖥 `builtin:`, `--strict-vars`, `onError: warn`, `default:` at root: they never collide with a standard Taskfile; unported features warn+ignore, unknown ones hard-error (3 tiers against `research/taskfile-schema.json`). → auditable compatibility; the "yet another runner" risk is controlled with golden tests.

- **ADR-004 Driver = single point with effects.** 🖥 `step.driver` ⚙️ + registry; contract `(step, ctx) → {ok|kind: exit|timeout|engine}`. `ignore_error` ⚙️ only silences exit/timeout, never engine (DIF-21). → a new executor (sandbox) does not touch the engine.

- **ADR-005 Failure semantics = Task's, not the intuitive one.** ⚙️ Default without `failfast`: siblings in flight finish; errors are joined in DECLARATION order (not arrival). Ctrl-C 1st/2nd signal does not cancel (defer must be able to run). → counterintuitive but golden-compatible; `--failfast` is the aggressive mode.

- **ADR-006 Dedup ⚙️ according to `run:` 🖥, not according to var identity.** `always` no dedup · `once` by name (it ignores vars!) · `when_changed` hash of the plan. Implemented with owners/joiners ⚙️ (the owner executes, joiners inherit the result). → TaskId with vars serves our own output/state; it does NOT confuse identity with dedup.

- **ADR-007 Core v4: composite IR + strategy visitor + frame loop.** ⚙️ Nodes `task|seq|parallel|expand|guard|call|effect` with Source; one strategy per kind dispatched by LOOKUP (switch forbidden — lint `tr-registry-dispatch`); strategies only return commands from a closed set (spawn/join/schedule/echo/finish). Core invariants: lease only on spawn ⚙️ (B1), wait-graph with cycles (B2), kind intact (B3), dry without effects (B4), `sh:` cache per promise (B5), per-invocation reporting (B6). → +403 lines today; the bet: future features = node+strategy without touching the loop (measured in the plugin e2e).

- **ADR-008 task-ref is control ⚙️, not a driver.** 🖥 `- task: x` lowers to a `call` node and the engine resolves it (correct dedup/cancellation/dry). → the classic `task-ref` driver was deleted along with the v3 scheduler (no consumers).

- **ADR-009 Sequential var layers and vars≠env.** 🖥 CLI `K=V` enters the taskfile layer (below the task's `vars:`); each layer renders over the previous one → the pattern `N: '{{.N | default 20}}'` sees the outer value (discovered dogfooding the real Taskfile). Vars are never exported to the child environment (DIF-10); env merges without overwriting existing keys.

- **ADR-010 Sprig-lite: declared subset.** ⚙️ Template `{{.A.B}}`, `| default`, `{{if}}/{{else}}/{{not}}`; unknown expression = clear error ("not ported"). Undefined → `''` (compat), `--strict-vars` = strict mode of the dialect.

- **ADR-017 Loop hooks = observational.** ⚙️ opts.hooks per event type on the trace's single emitter (frame/spawn/spawnDone/join/joinDone/echo/finish); return value ignored, a throwing handler = warn. What changes results goes through legitimate gates (driver/node), never through a hook. → unblocks recipe telemetry without golden risk.

- **ADR-011 Plugins: declared in the spec, no magic.** 🖥 `plugins: [./x.ts]` (order = load order; `task plugins` lists them with sha256). Deferred until a second real consumer (rule of three): first `createEngine({plugins})` as a library; the new grammar (lowering ⚙️) opens BEFORE public node execution. → "simple and dynamic": dynamic plane = grammar/effects/data; closed plane = scheduling/leases/dedup/cancellation.

- **ADR-012 The legacy e2e is a plugin, not the base.** The backend's e2e runner (2400 lines without IR) enters as: `shell` bridge today → `e2ePlugin` (drivers + lowering of its spec) later. The batches (own semantics: complete batch → publishes in order → blocks only descendants) are modeled as ONE bounded scheduling node if the closed IR cannot express them; no global DAG nor programmable dispatcher. Rejected path: e2e running taskfiles the other way around (it would inherit spaghetti and lose the golden).

- **ADR-013 North star: VM of operation DSLs.** Any operation language of the team (e2e v2, in-house terraformer, runbooks) = frontend + effect package over the same core. Note: the terraformer asks for almost exactly phase 2 of Task compat (`status/sources/dry`). → feature referee: "which real DSL needs it today?" (AGENTS.md).

- **ADR-014 Recipe lint with the host CLI's lint addon (--resources).** The AGENTS rules are versionable data: `lint/{profiles,rules}` (pure lib without console, without cloud SDKs, without switch in interpreter, erasable-only). → the almost-unused linter of the ecosystem gained its use case; the recipe linter is external; this repo only publishes its profiles in `lint/`.

- **ADR-015 State in the repo's `.task/` (phase 2), not `~/.taskfile-ts/state/`.** Compatible with go-task (same checksum algorithm if desired), visible in gitignore, manually deletable. The personal taskstate remains only for the recipe dialect.

- **ADR-016 Bun `--aot` as secondary target of phase 3.** `bun compile` emits machine code using the types; measured ≥ Go in spawns (our workload). Per-platform builds in CI. → the `taskrun` binary is a consequence of the TS design, not a redesign.

- **ADR-018 CLI output = interleaved raw + symbolic band (golden 10/10).** ⚙ The child's stdout goes RAW to stdout (the `[task]` prefix only in stderr logs; colored `prefixed` style = phase 2). Execution failure → exit **201** by default (go-task's symbolic band); `-x` passes the real status. Canonical gate: `tools/golden.mjs` compares stdout+exit against the `task` binary in 10 cases (vars, layers, K=V, for, deps, once, ignore_error, platforms, ref, failure) and lives in `taskrun` (root Taskfile).

- **ADR-023 Composition root: `extensions.ts` es el único manifiesto de despacho.** ⚙️ Registros (var forms, strategies, drivers, builtins) viven AHÍ como datos compuestos por `createExtensions(overrides)`; los módulos algorítmicos consumen registros (`ctx.varForms`, `Engine.strategies`) y nunca encadenan conocimientos hardcodeados. Nuevas capacidades: (a) feature del core → una entrada en el manifiesto, o (b) consumidor externo → `RunOptions.extensions` (IoC puro, probado con un `upper:` de juguete que ningún archivo del core conoce). Las guard-clauses de validación (una condición, early return) quedan permitidas: el veto es a las cadenas de dispatch.

- **ADR-021 Un solo linter: `recipe-lint` (dev-dep) en lugar del motor interno.** El mini-lint embebido (lib/lint.ts) fue borrado: las recetas YAML de `lint/` son idénticas en formato, así que `taskfile-ts` pasó a ser CONSUMIDOR del linter (`npx recipe-lint run . --profile taskrunner --resources lint`, devDependency vía GitHub, solo en CI/dev — el runtime del runner sigue con cero deps). Justificación: evitar un tercer linter; el upgrade ast_capture ya existe en su hogar. Regla: las recetas viven AQUIT (son de este repo), el motor allà.

- **ADR-022 POSIX como intérprete propio (ts-sh), no como shell externo.** `shell: tssh` 🖥 (dialecto) cambia el driver shell por el intérprete POSIX del submodule `deps/ts-sh` (in-process, cero deps, mismo rigor DI que el motor): recetas que corren en Windows sin bash/unix; los binarios reales (git, curl) siguen por PATH — división: POSIX lo damos nosotros, herramientas las instala el dev. Antecedentes verificados (shelljs/zx = wrappers sobre el shell del sistema; jsh/nshell/ShellShockedJS = abandonados o no-intérprete): nadie mantiene hoy un ts-sh serio → vale construirlo. Limitaciones v0.1 declaradas (pipelines por buffer, sin globs/heredoc/subshell/functions). bash default intacto → golden unaffected.

- **ADR-019 Node+Bun runtime portability without ifs.** ⚙️ The engine only uses APIs that Bun implements (node:child_process/fs/path, AbortSignal, timers) and the ONLY type anchor (`NodeJS.ProcessEnv`) was moved to `lib/platform.ts` (`ProcEnv`, `detectRuntime()`). Verified: `bun bin/taskrun`, `bun tools/selfhost.mjs` and `bun test` 58/58. If a runtime diverges, the gap is isolated in platform.ts, forbidden in drivers/loop. → Bun additionally leaves the AOT door open (ADR-016) without code changes.

## Open questions (with a name for the chat)

- Q1 Does `once` ⚙️ dedup by name (like Task) or by name+vars in RECIPES? (possible dialect flag)
- Q2 Should `strict-vars` 🖥 default to on when the file declares `dialect: local`?
- Q3 Name of the final command: `task` (clashes with go-task if they coexist) vs `taskrun`.
