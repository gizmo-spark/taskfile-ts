# Naming consultation — extensions registry vocabulary

Model mental: **recipe (Taskfile) → plan (compiled IR) → operation-VM (frame loop)**.
Reglas de colisión: `runner`/`runtime` quedan reservados para el frame-loop scheduler;
`sink` = destino de bytes; nunca tres palabras para la misma capa.

## Decisiones por concepto

### varForms → KEEP
- "Shapes a var value can take" (sh/ref/secret/list/scalar). Alternative era `varResolvers`,
  pero "form" describe un patrón pasivo de matching por forma — correcto para first-match-wins.
- Lo que ocultaba: nada grave; el comentario de la interfaz lo aclara. Coste de rename no pagado.

### strategies → RENAME → **handlers** (nodeHandlers)
- Rationale: en el modelo VM, cada nodo del plan es un opcode y su visitor es un *handler*;
  es el término estándar de runtimes/interpreters y describe el registro kind → función.
- Lo que ocultaba: "strategy" es vocabulario GoF genérico — no dice *sobre qué* se aplica la
  estrategia ni que es el dispatch del VM.

### drivers → KEEP
- Rationale: "driver" es el término de infra estándar para backends de ejecución
  (bash/docker/ssh); coincide con el sentido de kernel/device driver.
- Lo que ocultaba: riesgo real de colisión con `runner` (ya existe lib/runner.ts) — prohibir
  "runner" y "runtime" como nombres de registro; documentarlo en el glossary.

### builtins → KEEP
- Rationale: estándar en lenguajes embebidos (Lua builtins, JS built-ins); son funciones
  primitivas invocadas como `builtin: {name: http}`, no tipos. Alternative `intrinsics`
  suena más VM pero es menos conocido; payoff insuficiente.
- Lo que ocultaba: ambigüedad tarea-vs-función; resolver con docs ("builtin functions"), no rename.

### writers → RENAME → **renderers**
- Rationale: eliminan la triple colisión sink/output/writer: `sink` = destino físico,
  `renderer` = estilo de formateo (interleaved/prefixed/group). "Writer" choca con
  WriteStream/escritura de bytes.
- Lo que ocultaba: que no escriben nada — solo dan forma al texto antes del sink.
  Nota: ~80 usos de `sink` NO se tocan; solo cambia la clase Writer/WRITERS → Renderer/RENDERERS.

### fingerprint → KEEP
- Rationale: "fingerprint" = hash de contenido para freshness check; vocabulario estándar
  de build systems (Bazel/GHA lo usan). Alternativas (`cache`, `state`) colisionan con la
  noción de artifact cache, que este módulo NO es.
- Lo que ocultaba: que persiste en `.task/`; cubrir en glossary, no renombrar (ADRs lo citan).

## Glossary (6 palabras para el README)

| Term | Definition |
|---|---|
| **recipe** | A Taskfile: YAML input, validated then compiled. |
| **plan** | The compiled IR (task/seq/parallel/expand/guard/call/effect nodes) the VM executes. |
| **handler** | Visitor registered per node kind — the operation-VM's dispatch table. |
| **driver** | Execution backend that runs a step (bash, builtin-js, tssh, docker). Not called "runner". |
| **renderer** | Output style that formats step output before it goes to the sink. |
| **fingerprint** | Content hash stored in `.task/` per task; drives status:/sources: up-to-date checks. |

## Coste
Renames acotados: strategies→handlers (registro + tipos), writers→renderers (clase/fábrica
en ~4 archivos). `sink` intocado. ADRs: añadir nota "handler (formerly strategy),
renderer (formerly writer)" una sola vez.
