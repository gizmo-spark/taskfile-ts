# ESPECIFICACIÓN DETALLADA (v3) — para agentes / lectura de referencia

Este es el diseño denso, cruzado contra el código real de go-task (`go-task-src` @ `09bcbc3`, 40 DIF en
`REFERENCIA-GO-TASK.md`). La lectura humana es `../DESIGN.md`; acá está el detalle por parte atómica con sus diagramas.
Ante discrepancia, manda este archivo.

## A. Modelo atómico

| Unidad | Rol | Identidad | Referencia |
|---|---|---|---|
| **Step** | unidad mínima ejecutable (un efecto atómico) | ordinal dentro de su task | no se referencia; solo se compone |
| **Task** | unidad mínima configurable/referenciable/cacheable | `TaskId` + `dedupKey` | `name`, `ns:name`, `task: name, vars:` |
| **Taskfile (receta)** | unidad de distribución: tasks + provider + params | URI del provider (`file:`, fase 3 `hub:`/`url:`) | `includes: {ns: ./f.yml}` → namespace |

```mermaid
erDiagram
    TASKFILE ||--o{ TASK : "contiene (namespace por include)"
    TASKFILE {
        string version "obligatoria, igualdad exacta entre includes"
        map vars "globales (ordered)"
        map env "globales (ordered)"
        string run "default de run: de las tasks"
        list includes "ns → spec (fase 2)"
    }
    TASK ||--o{ STEP : "deps (paralelo) + cmds (secuencial)"
    TASK {
        TaskId id "provider/ns/name + varsFingerprint"
        string desc
        list deps "→ TaskRef"
        map config "dir, env, silent, run, status*, preconditions*…"
        map guard "if, platforms (skip silencioso)"
    }
    STEP {
        string driver "shell | builtin | task-ref | sandbox…"
        map args "opacos al core: los interpreta SOLO el driver"
        map env "resuelto en contexto"
        string dir "cwd resuelto"
        map guard "if, platforms, timeout"
        string onError "fail | ignore (warn = dialecto)"
        bool silent
    }
    TASKREF }o--|| TASK : "resuelve a"
    TASK ||--o{ TASKREF : "expone"
```

`TaskId = (provider, namespace, name, varsFingerprint)` → identidad de receta/estado/output.
`dedupKey(task, call)` → lo que Task usa para deduplicar ejecuciones, según `run:`:
`always` = sin dedup (la misma dep corre 2 veces) · `once` = clave `taskfile:nombre` (¡ignora vars!) ·
`when_changed` = hash(compile-AST: cmds+deps+vars resueltas). El joiner hereda el resultado del dueño y libera su
slot de concurrencia. "Subreceta" = task de namespace con vars + `run:`; no hay cuarta unidad.

## B. Pipeline completo

```mermaid
flowchart LR
    subgraph entrada
        A["CLI / plugin"] -->|"objetivos (a b K=V -- args)"| B["spec/loader"]
    end
    subgraph estatico ["compilación estática: puro, sin ejecutar sh"]
        B --> C["spec/parse<br/>YAML → AST (línea/columna)"]
        C --> D["spec/validate<br/>azúcar → IR canónico<br/>rechaza claves desconocidas"]
        D --> E["includes/merge (fase 2)<br/>orden topológico inverso<br/>namespacing por reescritura"]
        E --> F["graph/index<br/>nombres→tasks, ciclos ESTÁTICOS<br/>de includes/refs literales"]
    end
    subgraph invocacion ["compile por invocación (lazy, como Task)"]
        F --> G["compile(task, call)<br/>8 capas de vars → ctx<br/>resuelve sh:/ref:, expande for:<br/>→ CompiledTask inmutable"]
    end
    subgraph ejecucion ["ejecución: efectos aislados, recursión concurrente"]
        G --> H["scheduler<br/>deps: paralelo | cmds: secuencial<br/>dedup por run: | semáforo --concurrency<br/>guard MaximumTaskCall"]
        H -->|"dispatch step"| I["exec/registry<br/>driver := getDriver(step.driver)"]
        I --> J["driver shell<br/>bash -e -c"]
        I --> K["driver builtin<br/>tabla JS portable"]
        I --> L["driver task-ref → H"]
        I --> M["driver sandbox — fase 3"]
        H --> N["middleware<br/>platforms/if → skip<br/>status/sources (fase 2)<br/>hook bus (fase 2)"]
        J & K --> O["output<br/>WrapWriter: interleaved (1)<br/>prefixed/group (2)"]
        H --> P["resultado<br/>exitCode + AggregateError<br/>en orden declarativo"]
    end
    Q["template/context"] -.->|"render {{.VAR}}<br/>undefined → ''"| G
```

Invariantes: el IR compilado es **inmutable** (post-merge `Object.freeze`; todo cambio por-invocación es copia).
Los ciclos se cortan **en runtime** (contador por nombre, cap 1000 — `MaximumTaskCall`) porque los nombres pueden
salir de templates; el chequeo estático solo cubre includes/refs literales.

## C. Step

```mermaid
stateDiagram-v2
    [*] --> Compilado: compile produce step resuelto
    Compilado --> Skipped: guard false (platforms / if) → SUCCESS silencioso
    Compilado --> Renderizado: guards ok — template aplica dot-vars
    Renderizado --> Eco: LogCmd → stderr (cascada silent)
    Eco --> Dispatch: unless --dry (dry corta acá, sin tocar estado)
    Dispatch --> Ejecutando: driver.run(args, ctx, io, signal, timeout)
    Ejecutando --> Ok: exit 0
    Ejecutando --> Failed: error de COMANDO (exit≠0 / timeout 124)
    Ejecutando --> EngineError: error del MOTOR (template, parse, driver inexistente)
    Failed --> Ignored: onError == ignore (solo errores de comando)
    EngineError --> [*]: ignore_error NO lo amordaza
    Ok --> [*]
    Ignored --> [*]
    Skipped --> [*]
    Failed --> [*]: propaga (envoltura Failed to run task por nivel)
    EngineError --> [*]: siempre aborta la cadena
```

```js
// exec/registry.js — registro por nombre; sin if/else semánticos en el core
export function createDriverRegistry(drivers) { /* getDriver(name) → Driver */ }
/**
 * @typedef {Object} Driver
 * @property {(step, ctx, io: Sink, signal: AbortSignal, opts:{timeoutMs}) => Promise<Result>} run
 * @property {(step, ctx) => string} describe            // para --dry / eco
 * Result = {ok:true} | {ok:false, kind:'exit'|'timeout'|'engine', exitCode?, cause?}
 */
```

## D. TaskId y dedup

```mermaid
flowchart TB
    subgraph refs ["formas de referencia — todas resuelven a TaskId"]
        R1["task: lint"] --> RES
        R2["task: qa:lint"] --> RES
        R3["task: lint, vars: {MODE: fast}"] --> RES
        R4["CLI: taskrun lint MODE=fast"] --> RES
        RES["resolver (proveedor+ns+nombre + varsFingerprint)"] --> ID[TaskId]
    end
    ID --> RK["dedupKey(task, call) según run:"]
    RK --> D1["always: sin clave → corre siempre"]
    RK --> D2["once: taskfile:nombre → Map<key,Promise>, el joiner hereda resultado del dueño"]
    RK --> D3["when_changed: hash(canónico-AST compilado) → ídem"]
    ID --> CACHE["estado (fase 2): .task/checksum/<nombre> = hash(basename+contenido sources)<br/>⚠ las vars NO entran en el checksum de sources"]
```

En Node el check+set del `Map<key,Promise>` es atómico entre `await`s — sin mutex.

## E. Scheduler

```mermaid
sequenceDiagram
    participant CLI
    participant SCH as scheduler
    participant DR as driver
    participant IO as output
    CLI->>SCH: run(objetivos secuenciales salvo --parallel)
    SCH->>SCH: dedupKey según run: (always=no dedup)
    par deps SIEMPRE en paralelo (semáforo --concurrency)
        SCH->>DR: dep A steps (secuenciales)
        DR-->>SCH: {ok:false, kind:'exit', exitCode}
        SCH->>IO: eco LogCmd + stream (interleaved)
    and
        SCH->>DR: dep B steps
        DR-->>SCH: ok
    end
    alt default (sin failfast)
        SCH->>SCH: esperar TODOS, AggregateError en orden declarativo
        SCH->>CLI: fallo en cadena (wrapping por TaskId)
    else failfast
        SCH->>SCH: abort cooperativo: no despachar más + cancelar en vuelo
        SCH->>CLI: primer error + cancelados
    end
```

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Running: agendado (slot de concurrencia + dedup perdido)
    Running --> Done
    Running --> Done: up-to-date (fase 2, middleware status)
    Running --> Failed: step falló (kind exit/timeout, sin ignore_error)
    Queued --> Aborted: SOLO con failfast
    Running --> Aborted: failfast + signal → drivers en vuelo
    Done --> [*]
    Failed --> [*]
    Aborted --> [*]
```

Reglas: sin `failfast`, los hermanos en vuelo **terminan** (no hay estado `Aborted` para ellos); `Promise.allSettled`
+ reconstrucción del orden declarativo (`Promise.all` no sirve); semáforo con **release/reacquire** alrededor de
esperas anidadas; Ctrl-C con contador (1ª/2ª solo log, 3ª exit duro), hijos nunca `detached` ni re-señalizados
(mueren por process group, exit 130).

## F. Template / context

```mermaid
flowchart LR
    L1["1 entorno del proceso"] --> CTX
    L2["2 especiales: TASK, TASKFILE, TASK_DIR, ROOT_DIR,<br/>CLI_ARGS, CLI_ARGS_LIST, EXIT_CODE (fase 2)…"] --> CTX
    L3["3 env: del taskfile"] --> CTX
    L4["4 vars: del taskfile ← K=V de CLI se mergean ACÁ"] --> CTX
    L5["5 IncludeVars (fase 2)"] --> CTX
    L6["6 IncludedTaskfileVars (fase 2)"] --> CTX
    L7["7 vars del call (task: foo, vars: {})"] --> CTX
    L8["8 vars de la propia task (SIEMPRE gana)"] --> CTX
    CTX["ordered-map + set secuencial<br/>Merge: pisa valor conserva posición<br/>ReverseMerge: reordena al frente (CLI/especiales)"] --> T
    T["render(str,ctx) — subset dot-vars + funcs mínimas<br/>inexistente → '' (compat) | --strict-vars → error (dialecto)"] --> STEP["step/dep compilado<br/>Cmd (ejecuta) + LogCmd (enmascara secrets, fase 2)"]
    SH["vars sh: → spawn bash -e -c en el dir de la task<br/>cache POR CADENA (2 vars mismo sh = 1 spawn)<br/>trim de exactamente un newline final<br/>--list/--dry usan fast-compile: NO ejecutan sh:"] -.-> CTX
    REF["vars ref: → objeto sin serializar"] -.-> CTX
```

**Env del hijo** (separado del templating): `os.Environ()` + `env:` taskfile→task→dotenv(fase 2), sin pisar claves
existentes, solo escalares. Vars ≠ env siempre.

## G. Includes / recetas

```mermaid
flowchart TB
    subgraph providers ["providers de spec (registry, extensible como los drivers)"]
        P1["file: ./Taskfile.yml"]
        P2["hub: nota del hub — fase 3"]
        P3["url:/git — fase 3 (checksum pineado + TOFU o NO vale)"]
    end
    P1 & P2 & P3 --> LOAD["loader → mismo parse/validate"]
    RECETA["receta = taskfile + params requeridos (requires:, fase 2) + prereqs + meta"] --> PUBLISH["versionado, referenciable"]
    PUBLISH --> SB["driver sandbox: tmp dir, env allowlist,<br/>receta idéntica local/contenedor"]
```

Mecánica de includes (fase 2, especificada ya): DAG de archivos con vértices por URI (dedupe de lectura, un mismo
archivo bajo 2 namespaces = 2 aristas), merge en **orden topológico inverso** (hijos antes que el padre),
namespacing **por reescritura** de deps/cmds internos (`ns:task`; `:abs` escapa; `ns` → alias de `ns:default`;
`excludes` con `ns:*`; `flatten` opt-out con conflicto ⇒ error), `version` con igualdad semver exacta, resultado:
un único spec plano, inmutable, `Get` O(1).

## H. Mapa feature → capa

| Feature | Capa tocada |
|---|---|
| executor nuevo (sandbox, container, ssh) | `exec/registry` + driver |
| primitiva bash-en-JS nueva (`assert`, `http`, `wait-for`) | driver `builtin` + tabla (auto-doc `task builtins`) |
| `for` / azúcar del YAML | validate (estático) + **compile** (dinámico) — scheduler ignora |
| `run:`/dedup | `dedupKey` del scheduler — ignora drivers |
| `status`/`sources`/`preconditions` | middleware del runner sobre `TaskId` — ignora drivers |
| hooks (`onTaskStart`…) | bus de eventos del scheduler; middleware/telemetría son consumidores |
| provider de spec nuevo | `spec/loader` registry — resto igual |
| salida/visual | `output` sink (hoy texto; mañana kit TUI) — resto igual |

```mermaid
flowchart TB
    CORE["core: IR + scheduler + registry"] --- DR["drivers"]
    CORE --- MW["middleware: status, hooks"]
    CORE --- OUT["output sink"]
    VAL["validate: azúcar → IR"] --> CMP["compile por invocación<br/>(vars, sh:/ref:, for:)"] --> CORE
    PRV["providers de spec"] --> VAL
    DR --> B1["shell"] & B2["builtin"] & B3["task-ref"] & B4["sandbox"]
    MW --> H1["estado .task/ (fase 2)"] & H2["hook bus (fase 2)"]
```

## I. Spec de salida (output)

Contrato `wrap(stdout, stderr, prefix, cache) → { out, err, close(err) }`:
- `interleaved` (default, fase 1): crudo; el eco `[task] LogCmd` va a stderr **fuera** del wrapper.
- `prefixed` (fase 2): un solo writer, **línea completa** (buffer hasta newline/close), color cíclico de 12 por
  tarea *vista*, `prefix:` templatable.
- `group` (fase 2): buffer total, `begin`/`end` templatables, `error_only:` decidido en `close(err)`.
- Cascada de silent: `call ‖ cmd ‖ task ‖ taskfile ‖ CLI(--silent/--silent-task)`.
- `--dry`: eco ya impreso y retorno **antes** de wrappers/fingerprinters (no toca estado, no corre `sh:`).

## J. Decisiones cerradas

| # | Decisión | Resolución |
|---|---|---|
| 1 | Nombre | addon `taskrunner`, comando `taskrun` |
| 2 | Driver shell | `bash -e -c` con fallback `sh -e -c` (errexit forzado = semántica de fallo de Task) |
| 3 | Concurrencia | deps siempre paralelos; CLI secuencial salvo `--parallel`; `--concurrency N` default sin tope |
| 4 | Vars undefined | default compat `""`; `--strict-vars` = dialecto |
| 5 | Abort | default sin cancelación (join ordenado); `--failfast` cancela |
| 6 | Estado | fase 2: `.task/` al lado del Taskfile raíz (compatible go-task); `~/.taskfile-ts/state/` solo para el dialecto |
| 7 | Builtins | fase 1: `echo`/`write`/`sleep` (validan la arquitectura); fase 2: `assert`/`http`/`wait-for`/`copy` |
| 8 | Subrecetas | = task referenciable (namespace+vars+`run:`) |
| 9 | No portar | `watch`, `taskrc`, wildcards, nodos remotos de Task, `Taskfile.override.yml` — error claro si aparecen |
| 10 | Frontera | `lib/` sin imports del CLI; puente logger/output en `plugins/`; `yaml` del CLI vía `importPackage` |

## K. North star: VM de DSLs de operación (addendum 2026-12-18)

El objetivo final no es "un runner con extras" sino un host aburrido sobre el cual cada lenguaje de
operación del equipo (e2e legacy, e2e v2, terraformer in-house, runbooks) es **frontend (lowering) +
paquete de efectos (drivers) + política de datos (captures/outputs)**.

Planos separados:
- **Dinámico por dominio**: gramática YAML (registro de lowering), drivers, shapes de captura, informes.
- **Cerrado por core**: agenda (loop con frames), leases del semáforo, dedup por run:, cancelación,
  resultado tipado (exit|timeout|engine). El "bytecode" no es enchufable.

Prueba de capacidad (consumidores previstos):
| consumidor | primitivas requeridas | estado |
|---|---|---|
| e2e tandas/capturas | nodo de agenda acotado, capture-scopes, drivers http/rsocket, redaction | P0 previos (B1-B6) |
| e2e v2 | hooks, recetas requires: | fase 2/3 |
| terraformer | status/sources (drift), --dry honesto (=plan), outputs, apply/destroy como tasks | = fase 2 de compatibilidad Task |

Regla de tres: la API de DSLs se diseña contra e2e (1er consumidor), se refactoriza contra el 2º,
se congela con el 3º. Ningún frontend sin consumidor real.

## L. Núcleo v4 — composite verdadero + visitor de estrategias (DECIDIDO 2026-12-18)

Reemplaza la interpretación ad-hoc de §E/§F cuando estén en conflicto. El IR pasa a ser un árbol
recursivo de datos uniformes; la ejecución es un loop de frames que despacha estrategias por registry.
**Invariante dura: cero `switch`/`if (kind ===…)` en el intérprete; el dispatch es siempre lookup.**
Gate no negociable: la suite completa (unit 33 + selfhost 11 + e2e + lint de recetas) debe quedar verde
sin cambiar ningún resultado observable del subset Taskfile.

### L.1 Taxonomía de nodos (datos puros, sin callbacks)

```ts
type Node =
  | { kind:'task',     id:TaskId, deps:Node[], body:Node }          // contenedor raíz por invocación
  | { kind:'seq',      items:Node[] }                              // cmds en orden
  | { kind:'parallel', items:Node[] }                              // deps (siempre paralelo, como Task)
  | { kind:'expand',   source:string, as:{item:'ITEM',key:'KEY'}, body:Node }  // for: → N expansiones LAZY (nada de clonar N veces)
  | { kind:'guard',    test:GuardTest, onFalse:'skip', body:Node } // platforms/if: → skip silencioso = success
  | { kind:'call',     resolve:RefExpr, vars:VarMap }              // task-ref/dep → comando Join del core
  | { kind:'effect',   driver:string, args:unknown, env:EnvMap,
                      dir?:Path, timeout?:Ms, ignoreError?:boolean,
                      silent?:boolean, logCmd?:string }             // hoja → driver registry
type GuardTest = { kind:'platforms', accepts:string[] } | { kind:'shellProbe', script:string }
```

Cada nodo lleva `src: Source { file, line, col }` (del AST de `yaml`) — habilita errores con snippet y
el `task explain` sin segunda pasada. La compilación de fase 1 (capas de vars, `sh:` con cache, `for:`)
se reexpresa como: vars/`sh:` se resuelven en *lower-to-plan* por invocación; `expand` mantiene el
cuerpo sin copiar y el frame itera la fuente en el loop (más perezoso que el clone actual).

### L.2 Dispatch dinámico: estrategias por registry (visitor abierto, comandos cerrados)

```ts
type Strategy = {
  init(frame, node, svc) → Cmd[]                 // al entrar al nodo
  step(frame, node, svc, event) → Cmd[]          // ante cada evento de sus hijos/efectos
  // sin副作用 propios: SOLO devuelven comandos; el core los ejecuta
}
type Cmd =
  | { op:'spawn',    effect:EffectSpec, lease:true }      // efecto leaf (el core toma/suelta lease)
  | { op:'join',     target:TaskId, mode:DedupMode }      // entra al dedup/wait-graph del core
  | { op:'finish',   result:NodeResult }                  // success/fail/skip con kind PRESERVADO
  | { op:'fail',     cause:FailCause }
  | { op:'schedule', childFrames:Frame[] }                // parallel/seq piden despachar hijos
  | { op:'skip' }

strategies: Record<Node['kind'], Strategy>   // lookup único; registrar un 'kind' nuevo = registrar estrategia
```

- **Open/closed real**: `retry`, tandas de e2e o `until` serán estrategias registradas sin tocar el loop;
  el loop solo conoce el set cerrado de `Cmd` (que es donde viven las invariantes: leases, cancelación,
  dedup, dry, tiempos).
- La estrategia NO puede: tomarleases directos, esperar promesas propias, mutar `svc.state`, ni producir
  efectos sin `spawn`. Comandos desconocidos = error de motor (nunca silencio).

### L.3 Scheduler iterativo (loop de frames, cero recursion de call-frames)

```mermaid
flowchart TB
    Q["cola de frames listos"] --> D["despachar frame: strategies[node.kind].step(event)"]
    D --> C["comandos Cmd[]"]
    C -->|spawn| E["core: lease.acquire → driver.run → evento done/timeout/abort"]
    C -->|join| W["core: dedup(run:) + wait-edge en WAIT-GRAPH"]
    C -->|schedule| Q
    C -->|finish/fail/skip| R["core: resultado al frame padre (kind intacto)"]
    E --> Q
    R --> Q
    W -->|padre resuelto| Q
    W -.->|"arista cierra ciclo"| ERR["WaitCycleError con cadena (B2 por construcción)"]
```

`Frame = { node, ip, children, state }` vive en heap; el estado de ejecución deja de estar en closures
de la pila. Consecuencias directas: **B1** (lease por `spawn`, nunca anidado: `join` no retiene slot)
y **B2** (grafo de esperas explícito detecta auto-join y ciclos entre dueños en vuelo) quedan
estructuralmente imposibles; **B3** (`kind` viaja intacto por `finish`→padre); **B4** (`dry` hace que
el core responda a `spawn` con `describe-only` y a probes de `guard` con skip-evaluable, y `sh:`
usa la rama fast del resolver: sin efectos).

### L.4 Reglas del modelo de errores (fixed por el diseño)

1. `NodeResult.kind ∈ {exit, timeout, engine, aborted}`; las estrategias reempaquetan con su TaskId
   pero NUNCA reclasifican (B3).
2. `ignoreError` solo aplica en el frame del `effect` dueño de la flag, y solo a `exit|timeout`.
3. `parallel` sin failfast: drena todos los hijos y agrega en orden de índice del nodo (no de llegada);
   `Promise.all` prohibido en el core — join manual por índice.
4. Cancelación: el loop es el único que puede emitir `abort`; las estrategias reciben `aborted` como
   evento y responden `fail(130)` — nunca cancelan directamente.
5. Reporte: lista ordenada de invocaciones (identity = TaskId+invoke#, no nombre) — B6.

### L.5 Plan de migración (strangler, con gate de regresión) — ✅ COMPLETO 2026-12-18

```
1. Characterization:   congelar comportamiento actual en fixtures de barreras (lista de aceptación de
                       research/REVIEW.md §d) + repros B1..B6 como tests (B1/B2/B4 fallan a propósito:
                       documentan el bug)
2. interpreter/:       nodes.ts + strategies.ts + loop.ts (núcleo v4) DETRÁS de la misma firma runTargets()
3. A/B flag interno:   TASKRUNNER_ENGINE=classic|frames → correr suite contra ambos, diff de trazas/exit/states
4. Paridad ≥118 dogfood: el ~/Taskfile.yml real (list/dry/stats) idéntico en ambos motores
5. [x] Switchover: frames default y CLASSIC ELIMINADO (scheduler.ts, taskRefDriver, ctx.call — sin consumidores)
```

No se toca durante el refactor: validate/compile superficie pública, drivers contract, sinks, CLI shim,
recetas de lint. Los fixes B5 (cache con promesa en vuelo) y B6 (reporte por invocación) entran como
parte del nuevo core, no como parche al viejo.

### L.6 Lint autoimpuesto (arquitectura hecha receta)

Nuevas reglas en `lint/rules/taskrunner.yaml` para que el "nada de ifs/switchs" sea machine-check:
- `text_forbidden`: `switch\s*\(` y `\.kind\s*===` en `lib/interpreter/*.ts` (excepciones listadas con comentario).
- `required_paths`: `lib/interpreter/{nodes,strategies,loop}.ts`
