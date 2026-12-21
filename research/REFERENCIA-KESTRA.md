# REFERENCIA-KESTRA — investigación para taskrunner

Clone analizado: `research/kestra-src` @ `cdbbec3` (2026-12-18). Citas como `archivo:línea` relativo a ese clone.

## a. Qué es — orquestador con servidor, NO runner local

- Self-definición: "Open-source orchestration platform for data, AI, and infrastructure workflows" (`README.md:21`). Categoría Airflow/Temporal, no go-task.
- Stack: Java + Micronaut (`build.gradle`: `io.micronaut:micronaut-inject-java` como annotation processor). UI Vue en `ui/`.
- Deploy: microservicios separados — `cli/.../commands/servers/` define `StandAloneCommand`, `WebServerCommand`, `WorkerCommand`, `ExecutorCommand`, `SchedulerCommand`, `IndexerCommand`, `ControllerCommand`. Necesita cola (`queue-jdbc/`, Kafka vía plugin) + BD de ejecuciones (`jdbc-postgres|mysql|h2/`) + storage (`storage-local/`).
- Correr una flow mínima (`README.md:191-200`: `id`, `namespace`, `tasks:` con `type: io.kestra.plugin.core.log.Log`) exige levantar el servidor (el modo `standalone` empaqueta todo con H2/memoria, pero sigue siendo un proceso JVM servidor + UI). Un `flow.yaml` suelto no se "corre" como un Taskfile: se registra (git/IaC o API) y se ejecuta contra el servidor.

## b. El YAML — Flow y expresiones

Estructura (`core/.../models/flows/Flow.java`): `tasks` (:72), `errors` (:74), `_finally` (:78), `afterExecution` (:90), `triggers` (:92), `variables` (:68), `concurrency` (:106), `retry` de flow (:117); en `AbstractFlow.java`: `inputs` tipadas (:57), `namespace` (:45).
- **Inputs tipadas**: `Input.java:32-38` — discriminador `type` con subtipos JSON (`ARRAY, BOOL, DATE, DATETIME, …STRING, INT, URI, SECRET, FILE…`), `required` (:103), `defaults`.
- **Expresiones**: NO expr4j — plantilla **Pebble** (`core/build.gradle:87`), motor en `core/.../runners/pebble/` con 44 funciones built-in (`…/pebble/functions/`: `env`, `kv`, `file`, `encrypt/decrypt`, `http`, `ksuid`, fecha…). Renderizado **perezoso**: las props son `Property<T>` que se resuelven al ejecutar (`Task.java:67` timeout como `Property<Duration>`).
- **Flujo de datos entre steps**: cada task devuelve un `Output` tipado (`RunnableTask.java:10`: `T run(RunContext)`), se acumula en la variable `outputs` keyed por task id (`RunContextInitializer.java:159`) y se referencia `{{ outputs.paso_previo.clave }}`. Esto es exactamente el gap de `capture` 🖥 nuestro; Taskfile solo tiene `{{.VAR}}` plano sin canal entre steps (ADR-010).

## c. Ejecución — lo que Taskfile no tiene

- Secuencial por defecto: `executor/.../ExecutorService.java:568` usa `FlowableUtils.resolveSequentialNexts`. El grafo se declara con contenedores: `Dag` con `dependsOn` (`plugin/core/flow/Dag.java:44`, paralelismo acotado por `concurrent`), `Parallel`, `If`, `Switch`, `Loop`, `ForEach`, `WaitFor`, `Subflow`, `WorkingDirectory` (`plugin/core/flow/`).
- Concurrencia por flow: `Concurrency.java:20-29` — `QUEUE|CANCEL|FAIL` + `queueLimit`.
- Por task: `retry` declarativo (`Task.java:64`; estrategias `Constant|Exponential|Random` en `models/tasks/retrys/`), `timeout` (:67), `allowFailure` (:89).
- Estado persistente: cada `Execution`/`TaskRun` vive en la BD vía colas (`queue/`); historial, reintentos de infra (`ExecutionStateStore.java`), SLA monitor, kill-switch.
- **Replay/resume**: `ExecutionService.java:672` `replay(execution, flow, taskRunId, revision, breakpoints)` — re-ejecuta desde un task-run concreto de una revisión del flow. Taskfile/Task: nada de esto.

## d. Plugins (+3000) — lecciones de registry

- Superficie mínima: interfaz `RunnableTask<T extends Output> extends Plugin, WorkerJobLifecycle` con UN método `T run(RunContext)` (`RunnableTask.java:10-14`); el resto es declarativo (anotaciones de propiedades + validación jakarta). Los "runners" de lenguaje (docker/k8s/shell remoto) son `TaskRunner` abstract con `run(runContext, taskCommands, filesToDownload)` (`TaskRunner.java:78`).
- Empaquetado: 1 repo GitHub por plugin → JAR Maven (`groupId:artifactId[:ext[:classifier]]:version`, `PluginArtifact.java:84`); metadatos en el manifest (`X-Kestra-Group`, :60). Aislamiento con `PluginClassLoader` + `PluginScanner`/`DefaultPluginRegistry.java:46,106`.
- Auto-descarga en runtime: `MavenPluginDownloader.java` + `docs/architecture/PLUGIN_AUTO_DOWNLOAD.md` (`POST /api/v1/plugins/install` encola la instalación). Cada plugin publica su JSON schema (base para `ui/src/stores/flow-schema.json`).
- **Lecciones útiles**: (1) interfaz de plugin = un método que devuelve Output *tipado*, sin acceso al motor; (2) schema por plugin como dato versionado → encaja con ADR-014 (lint de recetas); (3) `WorkerJobLifecycle` (setup/kill/cleanup) separa efectos del run.
- **Errores "plataforma" a evitar** (regla anti-framework ADR-011): auto-install de plugins remoto = magia que nosotros prohibimos ("declared in the spec, sha256"); classloaders Maven con versionado de artefactos → sobra para paquetes `.ts` locales; anotar TODO en property-objects genera sprawl de validaciones reflection-based.

## e. Escala — qué se gana vs qué se paga

| | **Taskfile (go-task)** | **Kestra** | **taskrunner (hoy)** |
|---|---|---|---|
| Forma | CLI local, sin estado | Servidor + cola + BD + workers | CLI local/librería Node, estado `.task/` (ADR-015) |
| Datos entre steps | ✗ (solo vars) | ✓ `outputs.<id>.<key>` tipados | gap `capture` 🖥 (ADR-003) |
| Grafo | deps paralelo + cmds secuencial | contenedores `Dag/Parallel/If/Loop` | IR composite (ADR-007) |
| Retries | ✗ | ✓ Constant/Exponential/Random | `onError: warn` (dialecto) |
| Concurrencia global | ✗ | ✓ QUEUE/CANCEL/FAIL por flow | dedup `run:` por invocación (ADR-006) |
| Replay/historial | ✗ | ✓ (taskRun + revision + breakpoints) | ✗ |
| Triggers/scheduler | ✗ | ✓ Schedule/Webhook/Flow | ✗ |
| Secretos/multi-tenant | ✗ | ✓ (namespaces/tenants) | ✗ |
| Arranque | ms, 0 infra | JVM + DB + cola, segundos-GB RAM | ms, 0 infra |

Pago real: infra permanente y operación (migraciones, tenants); ganancia real: orquestación durable + observabilidad multiusuario. Para recetas de un repo, Kestra es matar moscas a cañonazos.

## Veredicto

**Categoría distinta**: Kestra es un *orchestrator* servidor; taskrunner un *task runner* local (VM de DSLs, ADR-013). No es competencia: es referencia de dialecto. Su modelo "flow = inputs tipados + steps con Output + expressions perezosas" es la mejor validación externa de nuestro norte.

**Ideas a incorporar (recomendadas):**
1. **`capture` 🖥 como `outputs` de Kestra**: drivers devuelven Output tipado keyed por id de step y `{{ steps.x.outputs.y }}` con resolución perezosa (render al consumir, no al producir). Cierra nuestro gap sin romper compat Taskfile.
2. **Inputs tipados por receta** (`type`, `required`, `default`) — resuelve Q1/Q2 del dialecto local y da validación temprano antes del compile.
3. **`retry:` declarativo por step** (constant/exponential, solo `kind: engine-adjacent` exit/timeout — jamás mordaza de engine, coherente con ADR-004) y `timeout` como expresión.
4. **Schema por driver como dato** (lección d-2): cada plugin exporta su JSON-schema → el lint (ADR-014) valida recetas contra él.
5. **`finally`/`afterExecution`** como sección de flow: nuestro `defer` ya existe; la forma de Kestra (lista paralela al `errors:`) es más clara que flags por cmd.

**No traer nunca:** servidor+DB+cola (nuestra regla de oro: 0 infra); auto-install remoto de plugins (magia, viola ADR-011); Turing-completeness del templating Pebble completo (mantener subset Sprig-lite ADR-010, con error claro para lo no portado); concurrencia `QUEUE` global por flow (choca con la semántica de dedup ADR-006); classloaders/versionado Maven (overkill para `.ts`).
