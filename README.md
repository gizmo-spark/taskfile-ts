# taskfile-ts

[![ci](https://github.com/gizmo-spark/taskfile-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/gizmo-spark/taskfile-ts/actions/workflows/ci.yml)

Port of the **Taskfile** (go-task) core to TypeScript/Node, plus our own superset for replicable
recipes:

```bash
taskrun build K=V -- extra           # go-task shape: targets, vars, CLI_ARGS
taskrun list                         # tasks with desc
taskrun explain deploy               # the ⚙️ plan (IR nodes) without executing anything
taskrun builtins                     # builtin JS primitives of the driver

# face 2 — addon of the host CLI (same engine, same folder)
taskrun deploy               # plugins/ is a thin shim over lib/
```

## What it is and what it is not

- **Yes**: Taskfile v3 format (3-tier validation against the official schema), deps 🖥 always parallel,
  cmds sequential, var layers with cached `sh:`, `for:` 🖥, includes 🖥 with namespaces/aliases,
  `dotenv` 🖥, dedup by `run:` 🖥, error join without failfast 🖥, per-frame timeout 🖥, `--dry`
  with no effects, symbolic exit 201 with real `-x`. Parity verified against the `task` 3.54
  binary (`tools/golden.mjs`, 10/10).
- **Yes (superset/dialect)**: pluggable drivers (bash replicated in JS), `echo/sleep/write` builtins,
  `--strict-vars`, structured traces of the loop (`taskrun sim` reproduces them on the web).
- **No**: orchestrator with server/DB (Kestra category), Turing-complete scripts, plugin autoload.
- Documentation: `ADR.md` (decisions) → `DESIGN.md` (vision) → `research/` (evidence and detail).

## Architecture in three lines

`lib/` is the pure engine (only `node:child_process|fs|path` as external imports; `yaml` comes
injected): YAML 🖥 → validate → compile per invocation → **composite IR of nodes** →
**frame loop with visitor-strategies** (dispatch via registry, no switch) → drivers (effects)
→ sink. Adding an executor = registering a driver; adding syntax = one strategy. Every effect
is injectable (`spawn`, `fs`, `parseYaml`), which is why the tests run without real processes.

## Tests

Runs the same on **Node ≥22.18** and **Bun** (suite, engine and CLI tested on both; platform layer in `lib/platform.ts`, ADR-019).

```bash
npm test                          # node --test (engine unit tests)
node tools/selfhost.mjs           # semantic regression using lib/ as a library
bash e2e/run.sh                   # self-hosted suite (this runner running itself)
node tools/golden.mjs             # parity vs the `task` binary (skips if absent)
node bin/taskrun --file examples/Taskfile.golden.yml all   # manual demo
```

## Status

Phase 1 + first stretch of phase 2 (single-level includes, dotenv, sprig-lite, timeouts, real failfast).
Backlog and north star (VM of operation DSLs): `TODO.md` / `ADR.md` §K-L. MIT license; Taskfile format
© go-task — this repo reimplements the behavior, it does not reuse its code.

## Feature support vs go-task (measured against taskfile.dev/schema.json)

Legend: ✅ implemented · 🟡 accepted with warning (planned) · ⛔ rejected with clear error · ➕ our dialect (not in Taskfile)

| Area | ✅ | 🟡 | Example coverage |
|---|---|---|---|
| Taskfile root (15 keys) | version, vars, env, tasks, run, dotenv, silent, includes¹ | output, method, set, shopt, use_gitignore, interval | 9/15 ≈ **60%** |
| Task (29 keys) | cmds/cmd, deps, vars, env, dir, silent, run, platforms, if, aliases, ignore_error, timeout², summary, desc | status, sources, generates, preconditions, requires, prompt, interactive, label, prefix, set, shopt, dotenv, method, use_gitignore, watch, failfast | 14/29 ≈ **48%** |
| Cmd/dep fields (14) | cmd, task, vars, env, dir, silent, ignore_error, platforms, if, timeout, for(var) | defer, set, shopt, prompt | 11/14 ≈ **79%** |
| Var forms | value, sh (cache+trim), literal maps | ref, secret, JSON | 3/5 = **60%** |
| CLI flags | file, dry, parallel, concurrency, silent(-task), exit-code, list, K=V, `--` args, failfast | force/force-all, status/no-status, watch, init, completion, sort/summary flags, taskrc/-g | 11/20+ ≈ **55%** |
| Semantics (the hard part) | deps always-parallel, declaration-order error join, run: dedup (always/once), layered vars, ignore_error scope, 124/201/130 codes, platforms/if skip, sh: cache, includes 1-level with ns/aliases/optional, dotenv, sprig-lite (default/if/else/not) | when_changed hash fidelity, defer+EXIT_CODE, prefixed/group output | ≈ **85%** |

¹ one level of includes (nested/DAG + include var layers are phase-2). ² frame-level deadlines (task/dep/cmd-task).
**Weighted by real usage on the repo dogfood (118-task global Taskfile + examples): everything runs.** The long tail (status/sources/watch) is tracked in TODO.md; parity is enforced per-case by `tools/golden.mjs` in CI.
