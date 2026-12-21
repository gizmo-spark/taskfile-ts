# TODO — taskrunner (v4: composite + visitor strategies primero)

Norte: ESPECIFICACION §K (VM de DSLs). Diseño del hito actual: §L (composite verdadero, visitor de
estrategias, loop de frames). Gate absoluto: **unit 33 + selfhost 11 + e2e + lint recetas + dogfood
(~/Taskfile.yml 118 tasks) sin regresión observable**. Regla de tres antes de congelar API pública de
plugins (el refactor es interno; `plugins:` declarable queda detrás del segundo consumidor).

## Hito 1 — Characterization — ✅ cerrado con el refactor (2026-12-18)

- [x] repros B1–B6 → hoy son los tests de `test/interpreter.test.ts` (barreras parciales: usan delays
      cortos, migrar a señales puras cuando se toque la suite)
- [x] A/B clásico→frames hecho y classic muerto; snapshot de trazas → `web/sim/traces.json` sirve de baseline
- [x] golden automatizado vs binario `task` 3.54 en /tmp aislado — HECHO: tools/golden.mjs 10/10,
      vive en el check raíz (ADR-018: stdout raw + exit 201)
- [x] checklist de admisión de REVIEW.md §C como fixtures: `test/admission.test.ts` con barreras puras
      (lease N=2 waiter + rechazo, join con deadline propio, ciclo entre dueños, tandas A/B/C) +
      fixes que expusieron: wait-graph DFS en `wouldCycle`, semáforo con transferencia FIFO y nombre
      del dep fallado por índice original

## Hito 2 — Núcleo v4 (§L): composite + estrategias + loop — ✅ HECHO (dcc7ce9 + kill del classic)

- [x] `lib/interpreter/nodes.ts`, `strategies.ts`, `loop.ts` (7 nodos, dispatch por lookup, Cmds cerrados)
- [x] B1–B6 fixeados (ver commit dcc7ce9) — waiters por ancestros, settled-store, leases solo en spawn
- [x] A/B clásico→frames: la suite legacy pasó sobre frames SIN tocar asserts
- [x] **Classic eliminado**: `lib/scheduler.ts` borrado; `taskRefDriver` y `ctx.call`/`callChain` también
      (sin consumidores); `RunReport` vive en types.ts; runner llama `runFrames` directo
- [x] Lint: `tr-registry-dispatch` (no switch en interpreter) + `tr-v4-layout` — 0 violaciones

## Hito 3 — Lo que el nuevo core habilita (inmediato, segundo plano)

- [x] `taskrun explain [t]` — describePlan ⚙️ en lib (la web sim puede reusarlo); marca
      la convención parallel-deps explícitamente
- [x] errores con línea (locate.ts heurístico; rangos reales del AST quedan opcionales)
- [x] hook bus = opts.hooks sobre el emitter del trace (observacional puro; ADR-011 cumplido)
- [x] failfast real: AbortSignal ⚙️ en el contrato de driver, kill en cascada, causa real primero
- [x] timeout por task/dep/cmd-task = deadline del FRAME sobre su subárbol (124); joiner no mata dueño
- [x] pendientes del sprint: snippet con caret en el error (`línea N, col C` + fuente + caret; el path
      de `checkKeys` ahora incluye la clave), `builtin:sleep` respeta `ctx.signal` (failfast/timeout lo
      abortan), y locator AST real inyectable (`parseDocument` del yaml vía plugin; fallback heurístico)

## Hito 4 — Guardas de arquitectura (mismo PR que hito 2)

- [ ] Recetas lint nuevas (lint/rules/taskrunner.yaml): `switch(`/`.kind ===` prohibidos en
      lib/interpreter/*.ts; `required_paths` de los tres módulos §L.6
- [ ] `task explain` debe mostrar cualquier strategy registrada (criterio de admisión de nodos nuevos)
- [ ] AGENTS.md: añadir la invariante "despachar por registry, comandos cerrados, estrategias sin efectos"

## Diferidos explícitamente (regla de tres — NO tocar hasta el segundo consumidor)

- Plugins declarados `plugins: []` con `syntax:` (lowering abierto) — el diseño espera a e2e-as-plugin
- Estrategias de nodo PÚBLICAS (retry, tandas e2e) — primero como estrategias del core, promotearlas
  a API de plugin solo con consumidor externo real (ver REVIEW.md §B: IR cerrado vs execute() público)
- createEngine() factory, sandbox driver, providers hub:, binario bun-AOT (plan original fase 3)
- `for: split:/as:`, `matrix:` (se modelan sobre `expand`, pero después del switchover)

## Backlog original conservado (fase 2 Task-compat, vive DESPUÉS del núcleo v4)

- includes multinivel (DAG diamantes, IncludeVars, AdvancedImport dir relativo, excludes/flatten)
- status/sources/generates + `.task/checksum` compatible go-task + statusOnError + --force/--force-all
- preconditions {sh,msg} + requires + dotenv propagación + prompt/interactive
- output prefixed (línea-completa carry-over) + group + error_only + prefix plantilla
- timeout por dep/cmd con causa propia (hoy solo por step) — el loop lo hace casi-trivial
- ignore_error a nivel include; secret + LogCmd; wildcards ns:* (o declarar no-portado); failfast por-task
- `--strict-vars`, `onError: warn` como dialecto declarado; e2e v2/terraformer según §K

## Notas de sesión

- puente vigente mientras llega el e2e-plugin: invocar el runner e2e legado como step shell
  con sus exit codes; las tandas del e2e legacy quedan especificadas en REVIEW.md §B
  (no perder: tanda completa → publica en orden → bloquea solo descendientes)
- decisiones del día: IR no era composite (aceptado); no recursion → loop de frames; visitor strategies
  dinámicos sin ifs/switchs; el e2e es plugin del runner, no al revés
- docs: ADR.md (decisiones) · DESIGN.md (humano) · ESPECIFICACION §L/§K · REFERENCIA-GO-TASK (comportamiento go-task + DIFs) · REVIEW (TS/AOT + review sol)

## Candidatos de dialecto destilados de Kestra (ver research/REFERENCIA-KESTRA.md — categoría: orchestrator, no competencia)

- [ ] `capture:` 🖥 → evolucionarlo a **outputs por step-id con resolución perezosa** (render al consumir, estilo `{{ outputs.step.key }}` de Kestra) — decide el diseño del plugin e2e
- [ ] **inputs tipados** por receta (`type/required/default`) — alimenta Q1/Q2 del ADR y el "formato receta" fase 3
- [ ] `retry:` declarativo por step (constant/exponential; solo mordaza exit/timeout, jamás engine ⚙️)
- [ ] schema de args por driver **como dato** → lint de recetas puede validar `builtin:`/`driver:` contra su propio schema
- [ ] NO traer nunca: servidor/DB/cola, auto-install remoto de plugins, templating Turing-completo, concurrencia QUEUE global (choca con ADR-006)
