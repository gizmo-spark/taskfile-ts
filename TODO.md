# TODO — taskfile-ts

**Estado 2026-12-21 (fin de sesión):** conformance **96%** (57 casos, ❌=0) vs oracle `task` 3.54 pinneado
(`lib/meta.ts:UPSTREAM_GO_TASK`). El motor viaja como **core de la copia corporativa** (allí: `src/taskrunner/`). Gates:
el comando `task` de la copia corporativa (allí: `task check`) · `taskrun default` (acá: unit→selfhost→typecheck→golden→conformance→e2e).
Método: todo se REGISTRA en `lib/extensions.ts` (ADR-023), nada se agrega al core; toda feature entra
con sonda al oráculo + test IoC + baseline regenerado (`--write`, jamás a mano).

## Prioridad 1 — Extensión e2e (ítem 8): el primer consumidor externo real del manifiesto

Objetivo: recetas e2e (deploy, terraformer-like, smoke) sobre el runner vía **plugin**, sin fork.
**Compatibilidad exigida** (decisión gizmo 2026-12-21):
- compatible hacia atrás con el runner e2e LEGADO del host corporativo: puente vigente = step shell que invoca el
  runner legacy respetando sus exit codes; los batches legacy (batch completo → publica en orden →
  bloquea solo descendientes, REVIEW.md §B) se portan como estrategia registrada, no como hack del loop.
- compatible con la gramática Taskfile donde sea posible: lo nuevo vive en keys de cmd ya existentes
  (`builtin:`, `for:`, `vars:`) o en el plano de drivers — nunca rompiendo un YAML que go-task acepte.

Bloqueantes del motor (todos encontrados por la auditoría sol, cada uno = registro + test IoC):
- [ ] `capture:` 🖥 / `outputs` ⚙️ — StepResult hoy no trae stdout del cmd; canal de captura +
      jsonpath/`{{ outputs.paso.clave }}` lazy (render en consumo, estilo Kestra; ver §Dialecto abajo)
- [ ] tipos del loop sin exportar (`Cmd`, `Ev`, `Svc`, `Frame`) → superficie pública para estrategias externas
- [ ] vocabulario de `Cmd` cerrado: evaluar op extra (¿`gather`?) ANTES de abrirlo; regla de tres
- [ ] gramática de cmd keys en validate es closed-set: los cmds del plugin (con keys propias) necesitan
      extension point en CMD_KEYS (registro de "cmd shapes") o normalizar vía driver args
- [ ] builtins del plugin: http/get/post/assert/wait-for — alinear nombres con los coreutils embebidos
      que go-task 3.55 anunció (misma tesis: primitivas JS; re-bajar el oráculo 3.55 para comparar)

## Prioridad 2 — remanentes chicos del plan de registros

- [ ] `run: when_changed` a nivel cmd con el hasher de fingerprint.ts (probe 3.54 ya hecho: el
      fingerprint de task DOMINA; cmd-level solo decide qué cmds corren cuando la task corre)
- [ ] dotenv por task + propagación a envChain (nodes.ts, 2 líneas)
- [ ] `prompt:`/interactive (driver en ext.drivers + TTY; hoy accept+ignored ⚠)
- [ ] sembrar conformance con fixtures `testdata/` de go-task (protocolo upstream-sync, AGENTS.md)
- [ ] ts-sh: globs, streaming de pipelines, `$( )` (repo propio, el driver no cambia)

## Watch (verificado 2026-12-21)

- **go-task v4** = canal de docs "next" (issue #3055): vars scoped, `preconditions` deprecado vs `if`
  halt, `env`≠`vars` separados, `ignore_error`→`continue-on-error`. Impacto nuestro: validar
  `version: '4'` con error limpio antes de prometer compat.
- **go-task v3.55**: coreutils embebidos propios (¡convergencia total con nuestro `builtin:` ADR-004/012)
  y fix "report ALL failed deps in declaration order" (nuestro golden pasa igual).
- Ideas de sus workflows (cheap): lint-jsonschema de nuestras recetas/fixtures; nightly binaries; completions.

## Historial cerrado (2026-12-18→21) — detalle en ADR.md / research/

- Core v4: IR composite + frame loop + visitor-strategies sin ifs/switches (ADR-007, hitos 1-4) ✔
- Composition root/extensions + registry primitives (ADR-023) ✔ + remediation audit-sol: strategies/writers/
  fingerprint registados DE VERDAD, con lint fences canarizados (tr-visitor-io-fence, tr-live-registry-dispatch) ✔
- for split/as/matrix/literal ✔ · defer+EXIT_CODE ✔ · status/sources/generates (.task checksum) ✔ ·
  --status/--force ✔ · output prefixed/group (writers) ✔ · includes dir: ✔ (96% actual)
- AOT binaries x4 plataformas (ADR-016) ✔ · ts-sh POSIX in-process (ADR-022) ✔ · recipe-lint y linter
  interno con recetas ✔ · dos Taskfiles: global + `tr:` vía includes dir ✔ · conformance como suite
  estilo Wine con baseline+report HTML publicado por CI ✔
- Burner LLM de TODOs: ELIMINADO (regla gizmo: checks deterministas, nada de LLMs en gates)

## §Dialecto (candidatos Kestra, ver research/REFERENCIA-KESTRA.md — orquestador ≠ competencia)

- `capture:`→outputs perezosos (bloqueante arriba, P1) · inputs tipados por receta · `retry:` declarativo
  por step (silencia exit/timeout NUNCA engine ⚙️) · driver args-schema como dato (lint lo valida).
- NUNCA traer: server/DB/queue, auto-install remoto, templating Turing-completo, concurrency QUEUE global.

## Notas de método (no negociables)

- Sonda antes de escribir expectativas: dos casos `fail` que había eran expectativas mías, no bugs.
- Regla sin canary es decoración (tr-no-else-if murió así dos veces); sync público→casa: whitelist,
  jamás `--delete`, y `sed deps→vendor` post-cp; el README/CI personal NUNCA viaja a la casa.
- Memoria larga: hub note NT-64 (+ notas de política en AGENTS.md de ambos lados).
