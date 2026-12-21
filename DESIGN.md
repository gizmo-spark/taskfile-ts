# taskrunner — the plan, kept simple

> A `taskrun` that runs Taskfiles the way `task` (go-task) does, written in Node by us.
> Final goal: the `e2e/run.sh` scripts become **recipes** that run the same here or in a sandbox.

---

## 1. The idea in 4 sentences

1. We write our own engine for the Taskfile format, because go-task only has a core for Go.
2. Phase 1 = clone the basic behavior: deps in parallel, cmds sequential, vars.
3. Everything that is "ours" (JS builtins, sandbox) is **extra**: it never breaks a standard Taskfile.
4. Each part of the engine does **one single thing**. Adding something = plugging in a piece, not touching the rest.

---

## 2. The three pieces of the universe

```mermaid
flowchart TB
    R["RECIPE (a Taskfile)<br/>shared, versioned"] --> T["TASK (e.g. test:auth)<br/>referenced, cached"]
    T --> S["STEP (one effect: a command, a builtin)<br/>executed"]
```

| Piece | What it is | Its golden rule |
|---|---|---|
| **Step** | the smallest thing that can be executed | knows nothing about YAML or other tasks |
| **Task** | the smallest thing that can be named/referenced | its identity has two keys (see §5) |
| **Taskfile** | the smallest thing that can be shared | a sub-file is just a namespace of tasks |

**The "sub-recipes" you want are tasks**: `qa:lint` with its vars. We do not invent a fourth thing.

---

## 3. How a Taskfile enters and an execution comes out

```mermaid
flowchart LR
    A[read YAML] --> B[validate<br/>sugar → canonical form]
    B --> C[compile per invocation<br/>vars, sh:, for:]
    C --> D[scheduler<br/>parallel/serial]
    D --> E[drivers<br/>shell · builtin · task-ref · sandbox]
    E --> F[output + exit code]
```

Two important ideas from that diagram:

- **Validate vs compile.** "Parsing the YAML" (string → object) goes in validate. Resolving `{{.VARS}}`, running `sh:`
  and expanding `for:` goes in **compile**, because a list or a value may only be known at the moment the task is
  called.
- **The scheduler does not know what it executes.** It only orders steps and consults the driver registry. A new
  driver (sandbox) does not touch the scheduler.

---

## 4. Drivers: how new stuff gets plugged in

```mermaid
flowchart LR
    SCH[scheduler] --> REG{"registry<br/>getDriver(name)"}
    REG --> SH["shell → bash -e -c<br/>(default)"]
    REG --> BU["builtin → JS functions<br/>echo · write · sleep (+assert, http, wait-for phase 2)"]
    REG --> TR["task-ref → back to the scheduler"]
    REG --> SB["sandbox → phase 3"]
```

- A step's `args` are **opaque to the core**: each driver interprets its own.
- Errors from any driver carry `kind: exit | timeout | engine`.
  That exists for one fine-grained rule: **`ignore_error` only silences command failures, never engine failures**.
- The `builtin:` are our invention (Task does not have them). In phase 1 only 3 come in, to prove the architecture.

---

## 5. Task: identity, dedup, parallelism

**Identity (two keys, not one):**
- `TaskId` = (from which file, namespace, name, vars) → for us: output, recipe cache.
- `dedupKey` = depends on `run:` → **this is what Task uses to decide whether something already ran**:

| `run:` | actual behavior of Task |
|---|---|
| `always` (default) | **no dedup**: the same dep with the same vars runs 2 times |
| `once` | dedup **by name** (it ignores the vars!) |
| `when_changed` | dedup by hash of the compiled task (name + vars) — phase 2 |

**Parallelism:**
- deps → **always** in parallel.
- tasks on the command line → sequential, `--parallel` releases them.
- global cap: `--concurrency N` (default no cap). Known trap: releasing the slot before waiting for
  a sub-task, or deadlock.

**When something fails (Task's default, counterintuitive):**
- Siblings already running **finish peacefully**. Nothing gets killed.
- **All** errors are collected and reported in the order they were declared.
- `--failfast` is what cancels in flight.
- Ctrl-C: 1st and 2nd signal do not kill the process (the `defer:` must be able to run); the 3rd does.

---

## 6. Vars: the rules you must have nailed down

- **They are 8 layers, not 4.** The important things to know by heart:
  - CLI `K=V` enters at the **taskfile** level, not on top of everything;
  - the task's own `vars:` **always win** (they read above the caller and above the CLI).
- **Nonexistent `{{.X}}` → empty string**, silently (that's how Task is). We add `--strict-vars` (dialect)
  for new recipes.
- **Vars are NOT environment.** The child only receives `env:` (and without overwriting what already exists in the environment).
  `{{.X}}` ≠ `$X`, always.
- **`sh:`**: runs in the task's dir, is **cached per string** (two vars with the same command = 1 spawn),
  and exactly one trailing newline is stripped. `task list` and `--dry` do **not** run them.

---

## 7. What runs and what does not (subset)

> **Current milestone (2026-12-18)**: core refactor into a **true composite + strategy visitor
> without ifs/switches + frame loop** (see `research/ESPECIFICACION.md` §L and TODO). Gate: zero observable
> regression in the current suite and in the dogfood. Everything below is reordered around that milestone.

**Phase 1 (the basic clone):** `version` · `vars` · `env` · `tasks` with `desc/deps/cmds/vars/dir/silent/
ignore_error/platforms/if/run(always|once)/preconditions-lite` · `sh:` with cache · simple `for:` ·
special vars · CLI §9 · validation errors with line/column.

**Phase 2 (full correctness):** `includes` (reverse topological merge + namespaces) · `status`/`sources`/`generates`
(with state in the repo's `.task/`, like go-task) · `defer` + `{{.EXIT_CODE}}` · `preconditions` · `requires` ·
`when_changed` · timeout · output `prefixed`/`group` · real builtins (`assert`, `wait-for`, `http`).

**Phase 3 (recipes):** remote providers (`hub:`) with checksum + TOFU · recipe format (params, prereqs) ·
`sandbox` driver · `task recipe run` · `taskrun` binary with `bun compile --aot` (per-platform builds in CI;
the engine's strict types are the compiler's input — see `research/REVIEW.md`).

**Never (clear error, not silence):** `watch` · `taskrc` · wildcards · `Taskfile.override.yml`.

---

## 8. Our differences with Task (the dialect)

| Our extra | What for |
|---|---|
| `builtin:` | bash replicated in portable JS → sandbox requirement |
| `--strict-vars` | new recipes fail on undefined (opt-in strict mode) |
| `onError: warn` | Task only has ignore; `warn` remains useful |
| `hub:` providers | versioned recipes via hub provider (phase 3) |
| `~/.taskfile-ts/state/` | dialect state; the compatible part goes to the repo's `.task/` |

---

## 9. How it is invoked

```bash
taskrun test FOO=bar -- extra args    # Task shape (K=V = taskfile-layer vars)
taskrun list                          # without running sh:
taskrun --dry / --json / --failfast / --concurrency 4 / --parallel / --force / -x
taskrun builtins                      # catalog of JS primitives
```

- The echo of each command goes to **stderr** (`[task] command…`); the child's output, to stdout.
- Discovery: `--file` → `Taskfile.yml` upwards → error with hint.

---

## 10. Tests

- `node --test`, engine without network or kubectl, fake spawn.
- Golden: the 8 cases that catch Task's surprises (dedup by `run:`, order of the error join,
  CLI `K=V` vs task `vars:`, undefined→empty, `sh:` cache, errexit mid-script, `for:` of the call,
  platform mismatch→silence, timeout→124).
  They are compared against the `task` binary if installed — but it is never a dependency.

---

## 11. Index for when precision is needed

- TypeScript / native binary (bun): `research/REVIEW.md` — the engine is written in **strict erasable-only TS**; the `taskrun` binary is a secondary target for the phase 3 sandbox.
- Complete diagrams per atomic part (IR, step, scheduler, template, includes) + justified decisions: `research/ESPECIFICACION.md`.
- Dense detail of each decision + the 40 DIFs verified against go-task's code: `research/REFERENCIA-GO-TASK.md`.
- How go-task is built inside: `research/REFERENCIA-GO-TASK.md`.
- Driver contract and full pipeline: §3–§4 of this doc; `file:line` references in the studies.
- Pinned reference clone: `research/go-task-src` @ `09bcbc3`.
