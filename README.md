# taskfile-ts

[![ci](https://github.com/gizmo-spark/taskfile-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/gizmo-spark/taskfile-ts/actions/workflows/ci.yml)

Port del core de **Taskfile** (go-task) a TypeScript/Node, más un superset propio para recetas
replicables:

```bash
taskrun build K=V -- extra           # forma go-task: targets, vars, CLI_ARGS
taskrun list                         # tasks con desc
taskrun explain deploy               # el plan ⚙️ (nodos del IR) sin ejecutar nada
taskrun builtins                     # primitivas JS del driver builtin

# cara 2 — addon del CLI host (mismo motor, misma carpeta)
taskrun deploy               # plugins/ es un shim fino sobre lib/
```

## Qué es y qué no

- **Sí**: formato Taskfile v3 (validate 3-tiers contra el schema oficial), deps 🖥 siempre paralelas,
  cmds secuenciales, capas de vars con `sh:` cacheado, `for:` 🖥, includes 🖥 con namespaces/aliases,
  `dotenv` 🖥, dedup por `run:` 🖥, join de errores sin failfast 🖥, timeout por frame 🖥, `--dry`
  sin efectos, exit 201 simbólico con `-x` real. Paridad verificada contra el binario `task` 3.54
  (`tools/golden.mjs`, 10/10).
- **Sí (superset/dialecto)**: drivers enchufables (bash replicado en JS), builtins `echo/sleep/write`,
  `--strict-vars`, trazas estructuradas del loop (`taskrun sim` las reproduce en web).
- **No**: orquestador con servidor/BD (categoría Kestra), scripts Turing-completos, autoload de plugins.
- Documentación: `ADR.md` (decisiones) → `DESIGN.md` (visión) → `research/` (evidencia y detalle).

## Arquitectura en tres líneas

`lib/` es el motor puro (solo `node:child_process|fs|path` como imports externos; el `yaml` entra
inyectado): YAML 🖥 → validate → compile por invocación → **IR composite de nodos** →
**loop de frames con visitor-strategies** (dispatch por registry, sin switch) → drivers (efectos)
→ sink. Agregar un executor = registrar un driver; agregar sintaxis = una estrategia. Todo efecto
es inyectable (`spawn`, `fs`, `parseYaml`), por eso los tests corren sin procesos reales.

## Tests

Corre igual en **Node ≥22.18** y **Bun** (suite, engine y CLI probados en ambos; capa de plataforma en `lib/platform.ts`, ADR-019).

```bash
npm test                          # node --test (unit del motor)
node tools/selfhost.mjs           # regresión semántica usando lib/ como librería
bash e2e/run.sh                   # suite auto-hospedada (este runner corriéndose a sí mismo)
node tools/golden.mjs             # paridad vs binario `task` (skip si no está)
node bin/taskrun --file examples/Taskfile.golden.yml all   # demo manual
```

## Estado

Fase 1 + primer tramo de fase 2 (includes un nivel, dotenv, sprig-lite, timeouts, failfast real).
Backlog y norte (VM de DSLs de operación): `TODO.md` / `ADR.md` §K-L. Licencia MIT; formato
Taskfile © go-task — este repo reimplementa el comportamiento, no reutiliza su código.
