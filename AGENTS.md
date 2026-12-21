# AGENTS.md — code guidelines (taskrunner)

Read before coding: `ADR.md` (why — single source of decisions) → `DESIGN.md` (what, human) →
`research/ESPECIFICACION.md` (how, long-form) → `TODO.md` (next).

**Labeling convention (use it in chat and docs):** 🖥 = YAML/DSL concept (what the user writes),
⚙️ = engine concept (what the motor does). Never mix them without a tag; e.g. "`once` 🖥 habilita
dedup ⚙️". This came from the user's feedback about taskfile-vs-engine vocabulary.
Semántica de referencia: `research/REFERENCIA-GO-TASK.md` (40 DIF contra go-task real) y `research/taskfile-schema.json`.

## Idioma y estilo

1. **Code in English.** Identifiers, function names, inline comments and commit messages in English.
   User-facing output (CLI messages, warnings) may stay Spanish — it is a personal tool.
2. **KISS first.** Prefer the boring, obvious implementation. A feature earns its abstraction only
   when a second consumer exists; until then write the flat version. No helpers used once, no
   speculative options, no generic frameworks.
3. **Breakline formatting.** Keep lines ≤ ~110 chars. Separate *logical blocks* with blank lines:
   initialization block → blank → semantic comment + logic block → blank → next block. Never
   a wall of consecutive statements; if you scroll inside one function without a break, split blocks.
4. **Semantic comments** in long functions only (≈ >30 lines): name the *phase* you are entering
   (`// resolve sh: vars with per-run cache`, `// release slot while waiting deps`), not the syntax.
5. **TypeScript linter always.** `npm run typecheck` (tsc strict, erasableSyntaxOnly) must pass
   before any commit — same status as tests. If a cast `as never`/`as any` appears, justify it in
   the comment or fix the type.

## Testing

6. **TDD.** Design the tests first: write the failing unit (and the selfhost regression line if it
   is a semantics issue) before the implementation. Order: test → red → implement → green → commit.
7. **AAA comments in unit tests.** Every test body is annotated and separated:
   ```ts
   test('deps run in parallel', async () => {
     // arrange
     const { spawn, state } = makeSpawn(sleepish);

     // act
     const r = await run({ taskfile: tf({ all: { deps: ['a', 'b'] } , ... }), tokens: ['all'], sink, spawn });

     // assert
     assert.equal(state.maxActive, 2);
   });
   ```
8. **Always run the suites**, in this order, before declaring done:
   `node --test "test/**/*.test.ts"` → `node tools/selfhost.mjs` → `bash e2e/run.sh`.
   Shortcut: from the addon root, `taskrun` (root Taskfile) runs unit → selfhost → lint →
   typecheck → e2e in one shot. `taskrun quick` = unit + selfhost while iterating.
   New Task semantics land as *both* a unit test and a `selfhost.mjs` regression check.

## Architecture rules (non-negotiable)

9. **`lib/` stays pure.** No imports from any host CLI or ecosystem package, no network, no env reads beyond documented
   injection points; every effect enters through DI (`spawn`, `fs`, `parseYaml`, `sink`).
10. **One layer per feature** (DESIGN §6 "test de atomicidad"): a new executor is a *driver*, a new
    primitive is a *builtin*, `for`-like sugar lives in *validate/compile*, up-to-date logic in
    *middleware*. Never teach the scheduler about bash, YAML or recipes.
11. **Erasable-only TS** (no `enum`, `namespace`, parameter properties) so Node strip and
    `bun compile --aot` both eat it. Use const-objects + unions.
12. **Zero new runtime dependencies.** Node builtins + the CLI's `yaml` only. Dev deps need a reason.
13. **Compatibility is observable.** When behavior differs from go-task, either match it or declare
    it as *dialecto* with an explicit flag and a test; unknown-key handling follows the 3-tier rule
    (ported / known-unported warn+ignore / unrecognized hard error) sourced from the JSON schema.

## Housekeeping

- Conventional-ish commits: `scope: what + why`, one logical change each.
- `TODO.md` is the single backlog: add what you defer, tick what you land.
- Never run cloud/k8s commands or read env files as part of tests; fixtures use tmp dirs and fakes.

## The DSL-platform referee

Before adding a feature, answer: *which real DSL (e2e, e2e-v2, terraformer, runbook) needs this today?*
If the answer is "future flexibility", it goes to TODO.md, not to the core. The core stays a boring
host: scheduling, leases, dedup, cancellation and typed results are closed vocabulary; grammars,
drivers, captures and reports are the dynamic plane (see research/ESPECIFICACION.md §K).
