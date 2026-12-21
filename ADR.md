# ADR — taskrunner (decisiones de arquitectura)

Formato: número · decisión · por qué · consecuencias. Una decisión = una entrada; nada de prosa.
📄 = concepto del YAML/DSL (lo que escribe el usuario) · ⚙️ = concepto del motor (lo que hace el engine)

- **ADR-001 Port del core de go-task en Node/TS, cero deps de runtime.** go-task no tiene SDK Node y la política del ecosistema es minimizar dependencias. → Somos compatibles con el FORMATO Taskfile; el binario `task` solo se usa como golden opcional, nunca como dependencia.

- **ADR-002 TS erasable-only (sin enum/namespace), estricto.** Node ≥22.18 borra tipos al vuelo (addon corre sin build) y `bun compile --aot` usa los tipos para generar machine code. → mismo código en Node, bun y tests; prohibido sintaxis no-borrable (lint lo vigila).

- **ADR-003 Dialecto = superset declarable.** 🖥 `builtin:`, `--strict-vars`, `onError: warn`, `default:` en raíz: nunca colisionan con un Taskfile estándar; lo no-portado da warn+ignore, lo desconocido error duro (3 tiers contra `research/taskfile-schema.json`). → compatibilidad auditable; el riesgo de "otro runner" se controla con golden tests.

- **ADR-004 Driver = único punto con efectos.** 🖥 `step.driver` ⚙️ + registry; contract `(step, ctx) → {ok|kind: exit|timeout|engine}`. `ignore_error` ⚙️ solo mordaza exit/timeout, jamás engine (DIF-21). → un executor nuevo (sandbox) no toca el motor.

- **ADR-005 Semántica de fallo = la de Task, no la intuitiva.** ⚙️ Default sin `failfast`: los hermanos en vuelo terminan; errores se unen en orden de DECLARACIÓN (no llegada). Ctrl-C 1ª/2ª señal no cancela (defer debe poder correr). → antiintuitivo pero golden-compat; `--failfast` es el modo agresivo.

- **ADR-006 Dedup ⚙️ según `run:` 🖥, no según identidad de vars.** `always` sin dedup · `once` por nombre (¡ignora vars!) · `when_changed` hash del plan. Implementado con dueños/joiners ⚙️ (dueño ejecuta, joiners heredan resultado). → TaskId con vars sirve para output/estado nuestro; NO confunde identidad con dedup.

- **ADR-007 Núcleo v4: IR composite + visitor de estrategias + loop de frames.** ⚙️ Nodos `task|seq|parallel|expand|guard|call|effect` con Source; una estrategia por kind despachada por LOOKUP (prohibido switch — lint `tr-registry-dispatch`); las estrategias solo devuelven comandos de un set cerrado (spawn/join/schedule/echo/finish). Invariantes del core: lease solo en spawn ⚙️ (B1), wait-graph con ciclos (B2), kind intacto (B3), dry sin efectos (B4), cache de `sh:` por promesa (B5), reporte por invocación (B6). → +403 líneas hoy; la apuesta: features futuras = nodo+estrategia sin tocar el loop (se mide en el plugin e2e).

- **ADR-008 task-ref es control ⚙️, no driver.** 🖥 `- task: x` baja a nodo `call` y el motor lo resuelve (dedup/cancelación/dry correctos). → el driver `task-ref` clásico fue borrado junto al scheduler v3 (sin consumidores).

- **ADR-009 Capas de vars secuenciales y vars≠env.** 🖥 `K=V` de CLI entra en capa taskfile (por debajo de `vars:` de la task); cada capa se render sobre la anterior → el patrón `N: '{{.N | default 20}}'` ve el valor exterior (descubierto dogfoodeando el Taskfile real). Las vars jamás se exportan al entorno del hijo (DIF-10); env mergea sin pisar claves existentes.

- **ADR-010 Sprig-lite: subset declarado.** ⚙️ Template `{{.A.B}}`, `| default`, `{{if}}/{{else}}/{{not}}`; expresión desconocida = error claro ("no portada"). Undefined → `''` (compat), `--strict-vars` = modo estricto del dialecto.

- **ADR-017 Hooks del loop = observacionales.** ⚙️ opts.hooks por tipo de evento sobre el emitter único del trace (frame/spawn/spawnDone/join/joinDone/echo/finish); retorno ignorado, handler que lanza = warn. Lo que cambia resultados va por puertas legítimas (driver/nodo), jamás por hook. → destraba telemetría de recetas sin riesgo golden.

- **ADR-011 Plugins: declarados en el spec, sin magia.** 🖥 `plugins: [./x.ts]` (orden = orden de carga; `task plugins` los lista con sha256). Diferido hasta segundo consumidor real (regla de tres): primero `createEngine({plugins})` como librería; la gramática nueva (lowering ⚙️) se abre ANTES que la ejecución de nodos públicos. → "simple y dinámico": plano dinámico = gramática/efectos/datos; plano cerrado = agenda/leases/dedup/cancelación.

- **ADR-012 El e2e legacy es plugin, no base.** El runner e2e del backend (2400 líneas sin IR) entra como: puente `shell` hoy → `e2ePlugin` (drivers + lowering de su spec) después. Las tandas (semántica propia: tanda completa → publica en orden → bloquea solo descendientes) se modelan como UN nodo de agenda acotado si el IR cerrado no las expresa; no DAG global ni dispatcher programable. Camino descartado: que e2e ejecute taskfiles al revés (heredaría spaghetti y perdería el golden).

- **ADR-013 Norte: VM de DSLs de operación.** Cualquier lenguaje de operación del equipo (e2e v2, terraformer in-house, runbooks) = frontend + paquete de efectos sobre el mismo core. Nota: el terraformer pide casi exactamente la fase 2 de compat Task (`status/sources/dry`). → referee de features: "¿qué DSL real lo necesita hoy?" (AGENTS.md).

- **ADR-014 Lint de recetas con el addon lint del CLI host (--resources).** Las reglas del AGENTS son datos versionables: `lint/{profiles,rules}` (lib puro sin consola, sin cloud SDKs, sin switch en interpreter, erasable-only). → el linter casi-unused del ecosistema ganó su caso de uso; el linter de recetas es externo; este repo solo publica sus perfiles en `lint/`.

- **ADR-015 Estado en `.task/` del repo (fase 2), no `~/.taskfile-ts/state/`.** Compatible con go-task (mismo algoritmo de checksum si se desea), visible en gitignore, borrable a mano. El taskstate personal queda solo para el dialecto de recetas.

- **ADR-016 Bun `--aot` como target secundario de fase 3.** `bun compile` emite machine code usando los tipos; medido ≥ Go en spawns (nuestro workload). Builds por plataforma en CI. → el binario `taskrun` es consecuencia del diseño TS, no un rediseño.

- **ADR-018 Salida CLI = interleaved raw + banda simbólica (golden 10/10).** ⚙ stdout del hijo va RAW al stdout (el prefijo `[tarea]` solo en logs stderr; estilo `prefixed` coloreado = fase 2). Fallo de ejecución → exit **201** por default (banda simbólica de go-task); `-x` pasa el status real. Gate canónico: `tools/golden.mjs` compara stdout+exit contra el binario `task` en 10 casos (vars, capas, K=V, for, deps, once, ignore_error, platforms, ref, fallo) y vive en `taskrun` (root Taskfile).

- **ADR-019 Portabilidad de runtime Node+Bun sin ifs.** ⚙️ El motor usa solo APIs que Bun implementa (node:child_process/fs/path, AbortSignal, timers) y el ÚNICO anclaje de tipos (`NodeJS.ProcessEnv`) se movió a `lib/platform.ts` (`ProcEnv`, `detectRuntime()`). Verificado: `bun bin/taskrun`, `bun tools/selfhost.mjs` y `bun test` 58/58. Si un runtime diverge, el gap se aísla en platform.ts, prohibido en drivers/loop. → Bun además deja abierta la puerta AOT (ADR-016) sin cambio de código.

## Preguntas abiertas (con nombre para el chat)

- Q1 ¿`once` ⚙️ dedup por nombre (como Task) o por nombre+vars en RECETAS? (posible flag del dialecto)
- Q2 ¿`strict-vars` 🖥 default on cuando el file declara `dialect: local`?
- Q3 Nombre del command final: `task` (choca con go-task si conviven) vs `taskrun`.
