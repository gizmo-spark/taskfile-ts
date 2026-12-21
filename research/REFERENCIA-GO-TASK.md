# go-task — canonical behavior the port must respect

Source: clone `research/go-task-src` (nightly, commit `09bcbc3`); citations relative to it. Distilled from studies
A/B/C. The DIF index keeps the numbering of `SINTESIS.md` ("DIF #NN" in ESPECIFICACION.md).

## 1. Variable layers (8, the last one wins)

`Compiler.getVariables` (`compiler.go:52-148`) applies layers over ordered maps; `Set` overwrites (`taskfile/ast/vars.go:62-72`). Doc: `website/src/latest/docs/guide/variables.md:184-197`.

| Order (low→high) | Layer | Citation |
|---|---|---|
| 1 | process `os.Environ()` | `compiler.go:53` |
| 2 | Specials: `TASK`, `ALIAS`, `TASKFILE`, `TASK_DIR`, `ROOT_DIR`, `CLI_ARGS`, `TASK_EXE`… (paths always ToSlash) | `compiler.go:54-58, 206-209, 224-275` |
| 3 | taskfile `env:` | `compiler.go:112-116` |
| 4 | taskfile global `vars:` — **CLI `K=V` merges here**, not on top of everything | `cmd/task/task.go:183` |
| 5 | `IncludeVars` (vars of the parent's `includes:` block) | `compiler.go:123` |
| 6 | `IncludedTaskfileVars` (included file's vars, resolved in its `Var.Dir`) | `compiler.go:128`; `vars.go:125-137` |
| 7 | Vars of the call (dep/cmd `task:` `vars:`) | `compiler.go:139` |
| 8 | the task's own `vars:` | `compiler.go:144` |

Consequence: the task's `vars:` overwrite the caller **and** the CLI `K=V`. CLI specials enter with
`ReverseMerge` (front of the order, without overwriting Taskfile vars): `cmd/task/task.go:186-199`.

## 2. Dedup by `run:` (`startExecution`, `task.go:498-546`)

Identity = `GetHash` (`hash.go:12-24`) according to `run:` (taskfile default, `setup.go:284-286`):

| `run:` | Key | Semantics |
|---|---|---|
| `always` (default) | `hash.Empty` → `""` | **never dedup** (`task.go:504`): the same dep with the same vars, called twice, runs twice |
| `once` | `"<taskfile>:<localName>"` | dedup **by name only, IGNORING VARS**: two calls with different vars share execution and result (documented surprise) |
| `when_changed` | hashstructure FormatV2 of the full compiled AST (cmds+deps+resolved vars) | dedup by name+content; different vars ⇒ separate executions |

The joiner inherits the owner's result — success **or error** ("Its outcome is ours", `task.go:529-533`) —, frees its slot while waiting (`task.go:515`) and if its ctx dies first it returns `context.Cause(ctx)` (`task.go:534-536`). `varsFingerprint` serves state/cache, not dedup (DIF #3).

## 3. Deps and failures

- CLI calls are **sequential by default** (`--parallel` only affects them, `task.go:80-96`); deps are **always
  parallel** (`runDeps`, `task.go:312-355`). There is no topological sort: concurrent recursion. Trap: the
  `--concurrency` semaphore requires **release/reacquire** before waiting for deps/subtasks (`task.go:319, 411, 515`)
  or it deadlocks with nesting (`setup.go:290-302`, `concurrency.go`).
- Without `failfast`: everyone is waited for and ALL errors go into `errs[i]`, joined with `errors.Join` **preserving
  declaration order** (`task.go:322-324, 352`). With `failfast` (global or `t.Failfast`): `errgroup.WithContext`
  cancels siblings in flight (`task.go:314-317`); `RunTask` checks `ctx.Err()` before the fingerprint (`task.go:215-217`).
- Ctrl-C (`signals.go:15-32`): Task **does not cancel the root ctx** (`cmd/task/task.go:202`); survives the 1st and 2nd
  signal (SIGINT/SIGTERM/SIGHUP), on the **3rd → `os.Exit(1)`**. Children die by the tty's process group
  (exit 130 = 128+SIGINT), Task does not kill them; the child receives a single signal (`signals_test.go:24-93`, `cmd/sleepit`).
- Anti-cycle at runtime: `MaximumTaskCall = 1000`, atomic counter per name → `TaskCalledTooManyTimesError`
  (`task.go:30, 197-202`); names can come from templates, not statically detectable.
- Cmd failure: aborts the rest of that task's cmds and goes up wrapped in `TaskRunError` per level (`task.go:289-291`);
  a failed dep prevents the parent's cmds (`task.go:209-211`); does NOT abort siblings in flight except with failfast.

## 4. `defer` + `EXIT_CODE`

They **always run at the end** of the task, whatever happens (`task.go:257-286`); with a fresh ctx
`context.WithCancel(context.Background())` — **they do not inherit the parent's cancellation** (`task.go:357-360`); they get
`EXIT_CODE` with the status of the cmd that aborted (`task.go:257, 365-367`); their errors are ignored (verbose warn,
`task.go:376`). Map form `{defer|task, vars, silent, timeout}`; `timeout` inside the block is rejected ("must be set next to defer", `cmd.go:86-90`).

## 5. Includes: reverse topological merge + namespacing by rewriting

DAG with a vertex per URI (read dedup) and multiple edges (same file, several ns) (`reader.go:151, 225-250`);
cycle ⇒ `TaskfileCycleError` (`reader.go:258`). `graph.Merge` traverses in **reverse topological order** — children
before the parent (`ast/graph.go:48-133`) — and leaves ONE single flat, namespaced, immutable AST (`DeepCopy` when merging,
"no data can be changed elsewhere once merged", `tasks.go:126-128`). `Taskfile.Merge` (`taskfile.go:41-82`):
**semver version exactly equal** across files (`taskfile.go:42-44`); `dotenv:` forbidden in included files
(`taskfile.go:45-47`); the included file's `output` overwrites the parent's; `silent`/`use_gitignore` propagate downward
(`taskfile.go:63-78`). `Tasks.Merge` (`tasks.go:121-209`): namespacing **by rewriting** (no runtime lookup): `ns:task`
and all internal `dep.Task`/`cmd.Task`/aliases rewritten (`taskNameWithNamespace`, `tasks.go:247-252`); `:abs` escapes
(name starting with `:` without prefix); `include.Aliases` generate `alias:task` and `ns` remains as alias of
`ns:default` if it exists without collision (`tasks.go:196-204`); `excludes` filters with wildcard `ns:*` (`include.go:37-55`;
`tasks.go:135-138`); `flatten` + conflict ⇒ `TaskNameFlattenConflictError` (`tasks.go:182-187`); map form =
`AdvancedImport` (`include.go:205`) → separate layers `IncludeVars`/`IncludedTaskfileVars` with `Var.Dir`.

## 6. `vars` ≠ `env`, and no-overwriting

To the child's environment go `os.Environ()` + `env:` (taskfile ← dotenv ← task, `variables.go:206-209`); the task's **vars** are **not exported** — they only live in the templating `{{.X}}` (`internal/env/env.go:31-52`). `env:` does not overwrite keys already present in the real environment (except experiment `EnvPrecedence`, `env.go:44-48`) and filters non-scalar values (`env.go:55+`). Task's most documented surprise (DIF #10).

## 7. Dynamic vars `sh:` (and `ref:`)

Resolved at compile (`HandleDynamicVar`, `compiler.go:153-199`): they run in the **task's dir**, **cached per command
string** in `dynamicCache` — two vars with the same `sh:` = 1 execution per run (`compiler.go:165, 192`) —, with
**trim of exactly one trailing newline** (`compiler.go:189-190`, observable: scripts assume it); stderr to the
logger (`compiler.go:179`); error as `Command "…" failed: …`. `--list`/`--dry` use `FastCompiledTask` /
`FastGetVariables`, which do **not run** `sh:` (`variables.go:41`; `compiler.go:43-45`). `ref:` returns the object without
serializing (`ResolveRef`, `templater.go:39-58`).

## 8. status / sources / checksum (`.task/`)

State in `<repo>/.task` (`setup.go:143-186`). Default method `checksum:`: xxh3-128 over **basename + full content**
of each globbed source (`sources_checksum.go:112-140`) → `.task/checksum/<sanitized-name>`
(`sources_checksum.go:142-145`; name = label > fullName, `[^[:alnum:]]`→`-`). **Vars/commands do NOT enter** the
sources checksum (that belongs to the `run: when_changed` hash, §2, a different thing). `IsUpToDate` writes the new hash if
it differs and it is not dry (`sources_checksum.go:32-51`); `generates` must exist (`sources_checksum.go:53-69`).
Composition: `status:`+`sources:` ⇒ AND; only one, that one rules; neither ⇒ **never** up-to-date
(`fingerprinter.go:107-156, 150`; `status.go:28-46`). **statusOnError**: a cmd error **deletes the checksum**
(`task.go:266-268`; `status.go:29-31`; `sources_checksum.go:87-92`). `--force` only direct calls, `--force-all` the whole tree (`task.go:214`). Alternatives: `timestamp:` (`sources_timestamp.go:26-80`), `none:`.

## 9. Output and echo

Contract `WrapWriter(stdOut, stdErr, prefix, cache) → (out, err, close(err))` (`output/output.go:12-15`). Styles
(`output.go:18-38`): `interleaved` (default; `--interactive` forces it, `task.go:440-443`); `prefixed` (single
writer, emits **by full line** — partial content stays in the buffer until close —, cyclic color from a 12-color palette per
task *seen*); `group` (buffer + templatable `begin`/`end` + `error_only:` at `close(err)`). Echo
`task: [name] <LogCmd>` to **stderr, before executing**, with secrets masked as `*****` (`LogCmd` ≠ `Cmd`,
`variables.go:275-276, 291-295`); Task's log does not go through the wrapper. Silent cascade: `call ‖ cmd ‖ task ‖ taskfile ‖ CLI` (`task.go:429-431`). `--dry`: echo already printed and `return nil` before the wrapper/fingerprinters — no state touched (`task.go:433-435`).

## 10. timeout ⇒ 124

`timeout:` per cmd and per dep with `context.WithTimeoutCause` (`task.go:387-391, 331-335`); `timedOut()` compares
`context.Cause` to distinguish own timeout from inherited deadline (`task.go:490-494`). Timeout ⇒ exit **124**
(`timeout(1)` convention; `errors/errors_task.go:68-70`). Symbolic exit by default; with `-x/--exit-code`
passthrough of the real status (`TaskExitCode`, `errors_task.go:53-62`; `cmd/task/task.go:32-36`).

## 11. platforms ⇒ silent skip

`runtime.GOOS`/`GOARCH` mismatch ⇒ **`return nil`, not an error** (warning only verbose), at task level
(`task.go:142-148, 682-692`) and per cmd (`task.go:424-427`). Forms `os`, `arch`, `os/arch`, validated against a known
list at parse time (`platforms.go:36-65`).

## 12. `ignore_error` command-failures only

`ignore_error` (task and cmd) does `continue` only if `isCommandFailure` = `interp.ExitStatus` or
`TaskTimeoutError` (`task.go:481-488`; use in `task.go:270-275, 466-469`). Engine errors (template, parse, missing
task) are **never** ignored ⇒ the port's driver must type `{kind: 'exit'|'timeout'|'engine'}` (study C §6).

## 13. CLI Task shape

`task build FOO=bar extra -- a b`: loose tokens before `--` = **several sequential tasks**; `K=V` = **global** vars
plain string with `SplitN(s,"=",2)` (the value may contain `=`) (`args/args.go:16-24, 27-41, 56-59`; pre/post by
`ArgsLenAtDash`). After `--` re-arms **bash-style quoting** (`syntax.Quote`) → `CLI_ARGS`, plus `CLI_ARGS_LIST` as array (`args.go:44-54`; `cmd/task/task.go:191-192`). The globals are `Merge`d into `Taskfile.Vars` (layer 4) and the specials are `ReverseMerge`d (`task.go:183, 198`). `task.Call = {Task, Vars, Silent, Indirect}` (`call.go:5-11`).

## 14. In-process shell mvdan/sh with forced errexit

This version **does not spawn shells**: it embeds `mvdan.cc/sh/v3` and runs each cmd in-process (only fork/exec of
non-builtin binaries); the old `shell:` block (bash/pwsh/zsh) no longer exists. `-e` (errexit) **always forced**
(`internal/execext/exec.go:42-43`); `set:`/`shopt:` merged taskfile→task→cmd via `UniqueJoin` (`task.go:448-459`;
`exec.go:46-74`); a new runner per command ⇒ `cd`/exports do **not persist** between cmds (`exec.go:73-83`); parsing
validates syntax before executing (`exec.go:86-93`). Adopted Node equivalent: `spawn(bash, ['-e','-c',script])`
with fallback `sh -e -c` — `child_process shell:true` uses `sh` **without `-e`**, not equivalent (DIF #14).

## DIF index (40 entries, exact numbering from SINTESIS.md)

`#01` — Abort/failfast: default does NOT cancel, all errors are joined in declarative order; cancellation is opt-in (FIX)
`#02` — Ctrl-C: counter up to 3 signals, do not cancel root ctx, children without `detached`, single signal (MISSING)
`#03` — Dedup: identity according to `run:` (always=no dedup, once=name ignores vars, when_changed=compiled AST), not varsFingerprint (FIX)
`#04` — CLI calls sequential by default + semaphore with release/reacquire around waits (FIX+MISSING)
`#05` — MaximumTaskCall: runtime guard of 1000 calls per name, anti dynamic-cycle (MISSING)
`#06` — Var layers: they are 8, not 4; CLI `K=V` enters the taskfile layer and task `vars:` overwrite the CLI (FIX)
`#07` — Nonexistent var renders `""`, not an error; template error aborts the task before executing (FIX; strict opt-in DECIDE)
`#08` — `sh:`: cache per string, trim 1 newline, fast-compile on `--list`/`--dry`; `ref:` objects (MISSING)
`#09` — Ordered maps: the file's order is observable; merge/reverseMerge primitives (MISSING)
`#10` — vars≠env: do not export vars to the child; `env:` without overwriting what exists (FIX)
`#11` — Includes: reverse topological merge, namespacing by rewriting, exact version; specify already (MISSING)
`#12` — Sugar/validation: unknown keys and impossible combinations rejected, errors with line/column (MISSING)
`#13` — `version` mandatory, `<3` rejected, exact equality across included files (MISSING)
`#14` — Shell: forced errexit; close decision `bash -e -c`/fallback `sh -e -c` (DECIDE)
`#15` — status/sources: sources checksum WITHOUT vars; varsFingerprint is our extension (FIX; location DECIDE)
`#16` — defer: fresh ctx (survives Ctrl-C), `EXIT_CODE`, errors ignored (MISSING)
`#17` — preconditions (msg+error) ≠ `if:` (silent skip) ≠ platforms (silent skip); model skip ≠ failure (FIX)
`#18` — `for`/`matrix`: expand at per-invocation compilation, not in validate (FIX)
`#19` — requires: presence+enum; prompts of deps upfront in interactive mode (MISSING)
`#20` — CLI: Task shape (`K=V` positionals, N sequential calls) + `CLI_ARGS`/`CLI_ARGS_LIST` (DECIDE + MISSING)
`#21` — ignore_error: only kind exit/timeout, never engine; `warn` is our own dialect (FIX + DECIDE)
`#22` — timeout: own cause distinguishable from inherited deadline; exit 124 and `-x` (MISSING)
`#23` — output: WrapWriter contract; interleaved/prefixed per line/group error_only (MISSING)
`#24` — `builtin:` does not exist in Task; keep as superset without golden (DECIDE)
`#25` — silent: full OR cascade + echo LogCmd to stderr before executing (MISSING)
`#26` — `--dry`: echo + return before wrapper/fingerprint, without touching state (MISSING)
`#27` — Taskfile.override.yml: whitelist, same-major-`<=`, replacement by name; optional phase 3 (MISSING)
`#28` — Wildcards `foo:*` + var `MATCH` (MISSING, phase 2 optional)
`#29` — Remotes: pinned checksum + TOFU prompt if `url:`/`hub:` is implemented; without it, RCE (DECIDE)
`#30` — taskstate: `.task/` in the repo (recommended) vs `~/.taskfile-ts/state/` (DECIDE)
`#31` — silent/if/platforms/ignore_error/vars/for/timeout exist on task, cmd AND dep, not only per-step (partial FIX)
`#32` — `run:`: 3 families + default at the taskfile level (MISSING)
`#33` — dotenv: root only, loaded before `env:` (MISSING, phase 2)
`#34` — `--force` only direct calls vs `--force-all` full tree (MISSING, phase 2)
`#35` — statusOnError: cmd error deletes the checksum: status contract (MISSING, phase 2)
`#36` — watch: very coupled to Go primitives (DECIDE: do not bring)
`#37` — taskrc: the host CLI already has its own config (DECIDE: do not port, map to flags/env)
`#38` — prompts: upfront for the whole tree; TaskCancelledByUser (MISSING, phase 3/dialect)
`#39` — Post-merge immunity (DeepCopy + frozen AST): the design gets it right, anchor the invariant (OK)
`#40` — `prefix:`: templatable, default name; cyclic color per task seen (minor MISSING, phase 2)
