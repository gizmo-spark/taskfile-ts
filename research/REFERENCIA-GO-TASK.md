# go-task — comportamiento canónico que el port debe respetar

Fuente: clone `research/go-task-src` (nightly, commit `09bcbc3`); citas relativas a él. Destilado de los estudios
A/B/C. El índice DIF conserva la numeración de `SINTESIS.md` ("DIF #NN" en ESPECIFICACION.md).

## 1. Capas de variables (8, la última gana)

`Compiler.getVariables` (`compiler.go:52-148`) aplica capas sobre ordered maps; `Set` overwritea (`taskfile/ast/vars.go:62-72`). Doc: `website/src/latest/docs/guide/variables.md:184-197`.

| Orden (bajo→alto) | Capa | Cita |
|---|---|---|
| 1 | `os.Environ()` del proceso | `compiler.go:53` |
| 2 | Especiales: `TASK`, `ALIAS`, `TASKFILE`, `TASK_DIR`, `ROOT_DIR`, `CLI_ARGS`, `TASK_EXE`… (paths siempre ToSlash) | `compiler.go:54-58, 206-209, 224-275` |
| 3 | `env:` del taskfile | `compiler.go:112-116` |
| 4 | `vars:` globales del taskfile — **los `K=V` de la CLI se mergean acá**, no arriba del todo | `cmd/task/task.go:183` |
| 5 | `IncludeVars` (vars del bloque `includes:` del padre) | `compiler.go:123` |
| 6 | `IncludedTaskfileVars` (vars del incluido, resueltas en su `Var.Dir`) | `compiler.go:128`; `vars.go:125-137` |
| 7 | Vars del call (`vars:` de dep/cmd `task:`) | `compiler.go:139` |
| 8 | `vars:` de la propia task | `compiler.go:144` |

Consecuencia: `vars:` de la task pisa al que la llama **y** al `K=V` de CLI. Las especiales CLI entran con
`ReverseMerge` (frente del orden, sin pisar vars del Taskfile): `cmd/task/task.go:186-199`.

## 2. Dedup por `run:` (`startExecution`, `task.go:498-546`)

Identidad = `GetHash` (`hash.go:12-24`) según `run:` (default del taskfile, `setup.go:284-286`):

| `run:` | Clave | Semántica |
|---|---|---|
| `always` (default) | `hash.Empty` → `""` | **nunca dedup** (`task.go:504`): el mismo dep con las mismas vars, llamado dos veces, corre dos veces |
| `once` | `"<taskfile>:<localName>"` | dedup **solo por nombre, IGNORANDO VARS**: dos calls con vars distintas comparten ejecución y resultado (sorpresa documentada) |
| `when_changed` | hashstructure FormatV2 del AST compilado completo (cmds+deps+vars resueltas) | dedup por nombre+contenido; vars distintas ⇒ ejecuciones separadas |

El joiner hereda el resultado del dueño — éxito **o error** ("Its outcome is ours", `task.go:529-533`) —, libera su slot mientras espera (`task.go:515`) y si su ctx muere antes devuelve `context.Cause(ctx)` (`task.go:534-536`). `varsFingerprint` sirve para estado/cache, no para dedup (DIF #3).

## 3. Deps y fallos

- Calls de CLI **secuenciales por default** (`--parallel` solo los afecta, `task.go:80-96`); deps **siempre
  paralelos** (`runDeps`, `task.go:312-355`). No hay topological sort: recursión concurrente. Trampa: el semáforo
  `--concurrency` exige **release/reacquire** antes de esperar deps/subtasks (`task.go:319, 411, 515`) o deadlockea
  con nesting (`setup.go:290-302`, `concurrency.go`).
- Sin `failfast`: se espera a todos y TODOS los errores van en `errs[i]`, unidos con `errors.Join` **preservando el
  orden de declaración** (`task.go:322-324, 352`). Con `failfast` (global o `t.Failfast`): `errgroup.WithContext`
  cancela hermanos en vuelo (`task.go:314-317`); `RunTask` chequea `ctx.Err()` antes del fingerprint (`task.go:215-217`).
- Ctrl-C (`signals.go:15-32`): Task **no cancela el ctx raíz** (`cmd/task/task.go:202`); sobrevive 1ª y 2ª señal
  (SIGINT/SIGTERM/SIGHUP), a la **3ª → `os.Exit(1)`**. Los hijos mueren por el process group del tty
  (exit 130 = 128+SIGINT), no los mata Task; el hijo recibe 1 sola señal (`signals_test.go:24-93`, `cmd/sleepit`).
- Anti-ciclo runtime: `MaximumTaskCall = 1000`, contador atómico por nombre → `TaskCalledTooManyTimesError`
  (`task.go:30, 197-202`); los nombres pueden venir de templates, no es detectable estáticamente.
- Fallo de cmd: aborta el resto de cmds de esa tarea y sube envuelto en `TaskRunError` por nivel (`task.go:289-291`);
  un dep fallido impide los cmds del padre (`task.go:209-211`); NO aborta hermanos en vuelo salvo failfast.

## 4. `defer` + `EXIT_CODE`

**Siempre corren al final** de la tarea, pase lo que pase (`task.go:257-286`); con ctx fresco
`context.WithCancel(context.Background())` — **no heredan la cancelación del padre** (`task.go:357-360`); reciben
`EXIT_CODE` con el status del cmd que abortó (`task.go:257, 365-367`); sus errores se ignoran (warn verbose,
`task.go:376`). Forma mapa `{defer|task, vars, silent, timeout}`; `timeout` adentro del bloque se rechaza ("must be set next to defer", `cmd.go:86-90`).

## 5. Includes: merge topológico inverso + namespacing por reescritura

DAG con vértice por URI (dedupe de lectura) y aristas múltiples (mismo archivo, varios ns) (`reader.go:151, 225-250`);
ciclo ⇒ `TaskfileCycleError` (`reader.go:258`). `graph.Merge` recorre en **orden topológico invertido** — hijos antes
que el padre (`ast/graph.go:48-133`) — y deja UN solo AST plano, namespaced e inmutable (`DeepCopy` al mergear,
"no data can be changed elsewhere once merged", `tasks.go:126-128`). `Taskfile.Merge` (`taskfile.go:41-82`):
**version semver exactamente igual** entre archivos (`taskfile.go:42-44`); `dotenv:` prohibido en incluidos
(`taskfile.go:45-47`); `output` del incluido pisa al padre; `silent`/`use_gitignore` se propagan hacia abajo
(`taskfile.go:63-78`). `Tasks.Merge` (`tasks.go:121-209`): namespacing **por reescritura** (no lookup en runtime): `ns:task` y todos los
`dep.Task`/`cmd.Task`/aliases internos reescritos (`taskNameWithNamespace`, `tasks.go:247-252`); `:abs` escapa
(nombre que arranca con `:` sin prefijo); `include.Aliases` generan `alias:task` y `ns` queda como alias de
`ns:default` si existe sin colisión (`tasks.go:196-204`); `excludes` filtra con comodín `ns:*` (`include.go:37-55`;
`tasks.go:135-138`); `flatten` + conflicto ⇒ `TaskNameFlattenConflictError` (`tasks.go:182-187`); forma mapa =
`AdvancedImport` (`include.go:205`) → capas separadas `IncludeVars`/`IncludedTaskfileVars` con `Var.Dir`.

## 6. `vars` ≠ `env`, y no-pisar

Al ambiente del hijo van `os.Environ()` + `env:` (taskfile ← dotenv ← task, `variables.go:206-209`); las **vars** del task **no se exportan** — solo viven en el templating `{{.X}}` (`internal/env/env.go:31-52`). `env:` no pisa claves ya presentes en el entorno real (salvo experiment `EnvPrecedence`, `env.go:44-48`) y filtra valores no escalares (`env.go:55+`). Sorpresa más documentada de Task (DIF #10).

## 7. Vars dinámicas `sh:` (y `ref:`)

Resueltas en compile (`HandleDynamicVar`, `compiler.go:153-199`): corren en el **dir de la task**, **cacheadas por
cadena de comando** en `dynamicCache` — dos vars con el mismo `sh:` = 1 ejecución por corrida (`compiler.go:165, 192`)
—, con **trim de exactamente un newline final** (`compiler.go:189-190`, observable: los scripts lo asumen); stderr al
logger (`compiler.go:179`); error como `Command "…" failed: …`. `--list`/`--dry` usan `FastCompiledTask` /
`FastGetVariables`, que **no ejecutan** `sh:` (`variables.go:41`; `compiler.go:43-45`). `ref:` devuelve el objeto sin
serializar (`ResolveRef`, `templater.go:39-58`).

## 8. status / sources / checksum (`.task/`)

Estado en `<repo>/.task` (`setup.go:143-186`). Método default `checksum:`: xxh3-128 sobre **basename + contenido
completo** de cada source globbeado (`sources_checksum.go:112-140`) → `.task/checksum/<nombre-sanitizado>`
(`sources_checksum.go:142-145`; nombre = label > fullName, `[^[:alnum:]]`→`-`). **Las vars/comandos NO entran** en el
checksum de sources (eso es del hash `run: when_changed`, §2, otra cosa). `IsUpToDate` escribe el hash nuevo si
difiere y no es dry (`sources_checksum.go:32-51`); `generates` deben existir (`sources_checksum.go:53-69`).
Composición: `status:`+`sources:` ⇒ AND; solo uno manda ese; ninguno ⇒ **nunca** up-to-date
(`fingerprinter.go:107-156, 150`; `status.go:28-46`). **statusOnError**: error de cmd **borra el checksum**
(`task.go:266-268`; `status.go:29-31`; `sources_checksum.go:87-92`). `--force` solo calls directos, `--force-all` todo el árbol (`task.go:214`). Alternativos: `timestamp:` (`sources_timestamp.go:26-80`), `none:`.

## 9. Output y eco

Contrato `WrapWriter(stdOut, stdErr, prefix, cache) → (out, err, close(err))` (`output/output.go:12-15`). Estilos
(`output.go:18-38`): `interleaved` (default; `--interactive` lo fuerza, `task.go:440-443`); `prefixed` (un solo
writer, emite **por línea completa** — lo parcial queda en buffer hasta close —, color cíclico de paleta de 12 por
task *vista*); `group` (buffer + `begin`/`end` templatables + `error_only:` en `close(err)`). Eco
`task: [name] <LogCmd>` a **stderr, antes de ejecutar**, con secretos enmascarados `*****` (`LogCmd` ≠ `Cmd`,
`variables.go:275-276, 291-295`); log de Task no pasa por el wrapper. Cascada silent: `call ‖ cmd ‖ task ‖ taskfile ‖ CLI` (`task.go:429-431`). `--dry`: echo ya impreso y `return nil` antes del wrapper/fingerprinters — no toca estado (`task.go:433-435`).

## 10. timeout ⇒ 124

`timeout:` por cmd y por dep con `context.WithTimeoutCause` (`task.go:387-391, 331-335`); `timedOut()` compara
`context.Cause` para distinguir timeout propio de deadline heredado (`task.go:490-494`). Timeout ⇒ exit **124**
(convención `timeout(1)`; `errors/errors_task.go:68-70`). Exit simbólico por default; con `-x/--exit-code`
passthrough del status real (`TaskExitCode`, `errors_task.go:53-62`; `cmd/task/task.go:32-36`).

## 11. platforms ⇒ skip silencioso

Mismatch de `runtime.GOOS`/`GOARCH` ⇒ **`return nil`, no error** (warning solo verbose), a nivel task
(`task.go:142-148, 682-692`) y por cmd (`task.go:424-427`). Formas `os`, `arch`, `os/arch`, validadas contra lista
conocida al parsear (`platforms.go:36-65`).

## 12. `ignore_error` solo-fallos-de-comando

`ignore_error` (task y cmd) hace `continue` únicamente si `isCommandFailure` = `interp.ExitStatus` o
`TaskTimeoutError` (`task.go:481-488`; uso en `task.go:270-275, 466-469`). Errores del motor (template, parse, task
inexistente) **nunca** se ignoran ⇒ el driver del port debe tipar `{kind: 'exit'|'timeout'|'engine'}` (estudio C §6).

## 13. CLI forma Task

`task build FOO=bar extra -- a b`: tokens sueltos pre-`--` = **varias tareas secuenciales**; `K=V` = vars **globales**
string plano con `SplitN(s,"=",2)` (el valor puede contener `=`) (`args/args.go:16-24, 27-41, 56-59`; pre/post por
`ArgsLenAtDash`). Post-`--` rearma **citeado estilo bash** (`syntax.Quote`) → `CLI_ARGS`, más `CLI_ARGS_LIST` como array (`args.go:44-54`; `cmd/task/task.go:191-192`). Las globals se `Merge` en `Taskfile.Vars` (capa 4) y las especiales se `ReverseMerge` (`task.go:183, 198`). `task.Call = {Task, Vars, Silent, Indirect}` (`call.go:5-11`).

## 14. Shell in-process mvdan/sh con errexit forzado

Esta versión **no spawn shells**: embebe `mvdan.cc/sh/v3` y ejecuta cada cmd in-process (solo fork/exec de binarios
no-builtins); el viejo bloque `shell:` (bash/pwsh/zsh) ya no existe. `-e` (errexit) **forzado siempre**
(`internal/execext/exec.go:42-43`); `set:`/`shopt:` mergeados taskfile→task→cmd vía `UniqueJoin` (`task.go:448-459`;
`exec.go:46-74`); runner nuevo por comando ⇒ `cd`/exports **no persisten** entre cmds (`exec.go:73-83`); parseo
valida sintaxis antes de ejecutar (`exec.go:86-93`). Equivalente Node adoptado: `spawn(bash, ['-e','-c',script])`
con fallback `sh -e -c` — `child_process shell:true` usa `sh` **sin `-e`**, no equivale (DIF #14).

## Índice DIF (40 entradas, numeración exacta de SINTESIS.md)

`#01` — Abort/failfast: default NO cancela, todos los errores se unen en orden declarativo; cancelación es opt-in (CORREGIR)
`#02` — Ctrl-C: contador hasta 3 señales, no cancelar ctx raíz, hijos sin `detached`, 1 sola señal (FALTA)
`#03` — Dedup: identidad según `run:` (always=sin dedup, once=nombre ignora vars, when_changed=AST compilado), no varsFingerprint (CORREGIR)
`#04` — Calls CLI secuenciales por default + semáforo con release/reacquire alrededor de esperas (CORREGIR+FALTA)
`#05` — MaximumTaskCall: guard runtime de 1000 calls por nombre, anti ciclo dinámico (FALTA)
`#06` — Capas de vars: son 8, no 4; CLI `K=V` entra en la capa taskfile y `vars:` de task pisa a la CLI (CORREGIR)
`#07` — Var inexistente renderiza `""`, no error; error de template aborta el task antes de ejecutar (CORREGIR; strict opt-in DECIDIR)
`#08` — `sh:`: cache por cadena, trim 1 newline, fast-compile en `--list`/`--dry`; `ref:` objetos (FALTA)
`#09` — Ordered maps: orden del archivo observable; primitivas merge/reverseMerge (FALTA)
`#10` — vars≠env: no exportar vars al hijo; `env:` sin pisar lo existente (CORREGIR)
`#11` — Includes: merge topológico inverso, namespacing por reescritura, version exacta; especificar ya (FALTA)
`#12` — Azúcar/validación: claves desconocidas y combinaciones imposibles rechazadas, errores con línea/columna (FALTA)
`#13` — `version` obligatoria, `<3` rechazada, igualdad exacta entre incluidos (FALTA)
`#14` — Shell: errexit forzado; cerrar decisión `bash -e -c`/fallback `sh -e -c` (DECIDIR)
`#15` — status/sources: checksum de sources SIN vars; varsFingerprint es extensión nuestra (CORREGIR; ubicación DECIDIR)
`#16` — defer: ctx fresco (sobrevive Ctrl-C), `EXIT_CODE`, errores ignorados (FALTA)
`#17` — preconditions (msg+error) ≠ `if:` (skip silencioso) ≠ platforms (skip silencioso); modelar skip ≠ failure (CORREGIR)
`#18` — `for`/`matrix`: expandir en compilación por invocación, no en validate (CORREGIR)
`#19` — requires: presencia+enum; prompts de deps por adelantado en modo interactivo (FALTA)
`#20` — CLI: forma Task (`K=V` posicionales, N calls secuenciales) + `CLI_ARGS`/`CLI_ARGS_LIST` (DECIDIR + FALTA)
`#21` — ignore_error: solo kind exit/timeout, nunca engine; `warn` es dialecto propio (CORREGIR + DECIDIR)
`#22` — timeout: causa propia distinguible de deadline heredado; exit 124 y `-x` (FALTA)
`#23` — output: contrato WrapWriter; interleaved/prefixed por línea/group error_only (FALTA)
`#24` — `builtin:` no existe en Task; mantener como superset sin golden (DECIDIR)
`#25` — silent: cascada OR completa + eco LogCmd a stderr antes de ejecutar (FALTA)
`#26` — `--dry`: echo + return antes del wrapper/fingerprint, sin tocar estado (FALTA)
`#27` — Taskfile.override.yml: whitelist, same-major-`<=`, reemplazo por nombre; opcional fase 3 (FALTA)
`#28` — Wildcards `foo:*` + var `MATCH` (FALTA, fase 2 opcional)
`#29` — Remotos: checksum pineado + prompt TOFU si se implementa `url:`/`hub:`; sin eso, RCE (DECIDIR)
`#30` — taskstate: `.task/` en el repo (recomendado) vs `~/.taskfile-ts/state/` (DECIDIR)
`#31` — silent/if/platforms/ignore_error/vars/for/timeout existen en task, cmd Y dep, no solo por-step (CORREGIR parcial)
`#32` — `run:`: 3 familias + default al nivel del taskfile (FALTA)
`#33` — dotenv: solo raíz, cargado antes que `env:` (FALTA, fase 2)
`#34` — `--force` solo directos vs `--force-all` árbol completo (FALTA, fase 2)
`#35` — statusOnError: error de cmd borra el checksum: contrato de status (FALTA, fase 2)
`#36` — watch: muy acoplado a primitivas Go (DECIDIR: no traer)
`#37` — taskrc: el CLI host ya tiene config propia (DECIDIR: no portar, mapear a flags/env)
`#38` — prompts: por adelantado en todo el árbol; TaskCancelledByUser (FALTA, fase 3/dialecto)
`#39` — Inmunidad post-merge (DeepCopy + AST congelado): el diseño acierta, anclar la invariante (OK)
`#40` — `prefix:`: plantillable, default nombre; color cíclico por task vista (FALTA menor, fase 2)
