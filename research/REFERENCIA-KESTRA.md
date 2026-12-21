# REFERENCIA-KESTRA — research for taskrunner

Clone analyzed: `research/kestra-src` @ `cdbbec3` (2026-12-18). Citations as `file:line` relative to that clone.

## a. What it is — orchestrator with server, NOT a local runner

- Self-definition: "Open-source orchestration platform for data, AI, and infrastructure workflows" (`README.md:21`). Airflow/Temporal category, not go-task.
- Stack: Java + Micronaut (`build.gradle`: `io.micronaut:micronaut-inject-java` as annotation processor). Vue UI in `ui/`.
- Deploy: separate microservices — `cli/.../commands/servers/` defines `StandAloneCommand`, `WebServerCommand`, `WorkerCommand`, `ExecutorCommand`, `SchedulerCommand`, `IndexerCommand`, `ControllerCommand`. Needs a queue (`queue-jdbc/`, Kafka via plugin) + executions DB (`jdbc-postgres|mysql|h2/`) + storage (`storage-local/`).
- Running a minimal flow (`README.md:191-200`: `id`, `namespace`, `tasks:` with `type: io.kestra.plugin.core.log.Log`) requires starting the server (`standalone` mode packages everything with H2/memory, but it is still a JVM server process + UI). A loose `flow.yaml` is not "run" like a Taskfile: it is registered (git/IaC or API) and executed against the server.

## b. The YAML — Flow and expressions

Structure (`core/.../models/flows/Flow.java`): `tasks` (:72), `errors` (:74), `_finally` (:78), `afterExecution` (:90), `triggers` (:92), `variables` (:68), `concurrency` (:106), flow `retry` (:117); in `AbstractFlow.java`: typed `inputs` (:57), `namespace` (:45).
- **Typed inputs**: `Input.java:32-38` — discriminator `type` with JSON subtypes (`ARRAY, BOOL, DATE, DATETIME, …STRING, INT, URI, SECRET, FILE…`), `required` (:103), `defaults`.
- **Expressions**: NOT expr4j — **Pebble** templating (`core/build.gradle:87`), engine in `core/.../runners/pebble/` with 44 built-in functions (`…/pebble/functions/`: `env`, `kv`, `file`, `encrypt/decrypt`, `http`, `ksuid`, date…). **Lazy** rendering: props are `Property<T>` resolved at execution time (`Task.java:67` timeout as `Property<Duration>`).
- **Data flow between steps**: each task returns a typed `Output` (`RunnableTask.java:10`: `T run(RunContext)`), accumulated in the `outputs` variable keyed by task id (`RunContextInitializer.java:159`) and referenced as `{{ outputs.previous_step.key }}`. This is exactly the gap of our `capture` 🖥; Taskfile only has flat `{{.VAR}}` with no channel between steps (ADR-010).

## c. Execution — what Taskfile does not have

- Sequential by default: `executor/.../ExecutorService.java:568` uses `FlowableUtils.resolveSequentialNexts`. The graph is declared with containers: `Dag` with `dependsOn` (`plugin/core/flow/Dag.java:44`, bounded parallelism via `concurrent`), `Parallel`, `If`, `Switch`, `Loop`, `ForEach`, `WaitFor`, `Subflow`, `WorkingDirectory` (`plugin/core/flow/`).
- Concurrency per flow: `Concurrency.java:20-29` — `QUEUE|CANCEL|FAIL` + `queueLimit`.
- Per task: declarative `retry` (`Task.java:64`; strategies `Constant|Exponential|Random` in `models/tasks/retrys/`), `timeout` (:67), `allowFailure` (:89).
- Persistent state: each `Execution`/`TaskRun` lives in the DB via queues (`queue/`); history, infra retries (`ExecutionStateStore.java`), SLA monitor, kill-switch.
- **Replay/resume**: `ExecutionService.java:672` `replay(execution, flow, taskRunId, revision, breakpoints)` — re-executes from a concrete task-run of a flow revision. Taskfile/Task: none of this.

## d. Plugins (+3000) — registry lessons

- Minimal surface: interface `RunnableTask<T extends Output> extends Plugin, WorkerJobLifecycle` with ONE method `T run(RunContext)` (`RunnableTask.java:10-14`); the rest is declarative (property annotations + jakarta validation). The language "runners" (docker/k8s/remote shell) are abstract `TaskRunner` with `run(runContext, taskCommands, filesToDownload)` (`TaskRunner.java:78`).
- Packaging: 1 GitHub repo per plugin → Maven JAR (`groupId:artifactId[:ext[:classifier]]:version`, `PluginArtifact.java:84`); metadata in the manifest (`X-Kestra-Group`, :60). Isolation with `PluginClassLoader` + `PluginScanner`/`DefaultPluginRegistry.java:46,106`.
- Auto-download at runtime: `MavenPluginDownloader.java` + `docs/architecture/PLUGIN_AUTO_DOWNLOAD.md` (`POST /api/v1/plugins/install` enqueues the installation). Each plugin publishes its JSON schema (base for `ui/src/stores/flow-schema.json`).
- **Useful lessons**: (1) plugin interface = one method returning a *typed* Output, no engine access; (2) schema per plugin as versioned data → fits ADR-014 (recipe lint); (3) `WorkerJobLifecycle` (setup/kill/cleanup) separates effects from the run.
- **"Platform" mistakes to avoid** (anti-framework rule ADR-011): remote plugin auto-install = magic we forbid ("declared in the spec, sha256"); Maven classloaders with artifact versioning → overkill for local `.ts` packages; annotating TODO on property-objects generates sprawl of reflection-based validations.

## e. Scale — what you gain vs what you pay

| | **Taskfile (go-task)** | **Kestra** | **taskrunner (today)** |
|---|---|---|---|
| Shape | local CLI, stateless | Server + queue + DB + workers | local CLI/Node library, state in `.task/` (ADR-015) |
| Data between steps | ✗ (vars only) | ✓ typed `outputs.<id>.<key>` | `capture` 🖥 gap (ADR-003) |
| Graph | deps parallel + cmds sequential | containers `Dag/Parallel/If/Loop` | composite IR (ADR-007) |
| Retries | ✗ | ✓ Constant/Exponential/Random | `onError: warn` (dialect) |
| Global concurrency | ✗ | ✓ QUEUE/CANCEL/FAIL per flow | `run:` dedup per invocation (ADR-006) |
| Replay/history | ✗ | ✓ (taskRun + revision + breakpoints) | ✗ |
| Triggers/scheduler | ✗ | ✓ Schedule/Webhook/Flow | ✗ |
| Secrets/multi-tenant | ✗ | ✓ (namespaces/tenants) | ✗ |
| Startup | ms, 0 infra | JVM + DB + queue, seconds-GB RAM | ms, 0 infra |

Real cost: permanent infra and operations (migrations, tenants); real gain: durable orchestration + multi-user observability. For recipes in a single repo, Kestra is killing flies with cannons.

## Verdict

**Different category**: Kestra is a server *orchestrator*; taskrunner a local *task runner* (VM of DSLs, ADR-013). Not competition: a dialect reference. Its "flow = typed inputs + steps with Output + lazy expressions" model is the best external validation of our north star.

**Ideas to adopt (recommended):**
1. **`capture` 🖥 as Kestra's `outputs`**: drivers return typed Output keyed by step id and `{{ steps.x.outputs.y }}` with lazy resolution (render on consumption, not on production). Closes our gap without breaking Taskfile compat.
2. **Typed inputs per recipe** (`type`, `required`, `default`) — resolves Q1/Q2 of the local dialect and gives early validation before compile.
3. Declarative `retry:` per step (constant/exponential, only `kind: engine-adjacent` exit/timeout — never an engine silencer, consistent with ADR-004) and `timeout` as an expression.
4. **Schema per driver as data** (lesson d-2): each plugin exports its JSON-schema → the lint (ADR-014) validates recipes against it.
5. **`finally`/`afterExecution`** as a flow section: our `defer` already exists; Kestra's shape (list parallel to `errors:`) is clearer than per-cmd flags.

**Never bring:** server+DB+queue (our golden rule: 0 infra); remote plugin auto-install (magic, violates ADR-011); Turing-completeness of full Pebble templating (keep the Sprig-lite subset ADR-010, with a clear error for unported features); global `QUEUE` concurrency per flow (clashes with dedup semantics ADR-006); Maven classloaders/versioning (overkill for `.ts`).
