# taskrunner — el plan, en simple

> Un `taskrun` que corre Taskfiles como lo hace `task` (go-task), escrito en Node por nosotros.
> Meta final: que los `e2e/run.sh` se conviertan en **recetas** que corren igual acá o en un sandbox.

---

## 1. La idea en 4 frases

1. Escribimos nuestro propio motor del formato Taskfile, porque go-task solo tiene core para Go.
2. Fase 1 = clonar el comportamiento básico: deps en paralelo, cmds secuenciales, vars.
3. Todo lo que sea "nuestro" (builtins JS, sandbox) es **extra**: nunca rompe un Taskfile estándar.
4. Cada parte del motor hace **una sola cosa**. Agregar algo = enchufar una pieza, no tocar el resto.

---

## 2. Las tres piezas del universo

```mermaid
flowchart TB
    R["RECETA (un Taskfile)<br/>se comparte, se versiona"] --> T["TASK (ej. test:auth)<br/>se referencia, se cachea"]
    T --> S["STEP (un efecto: un comando, un builtin)<br/>se ejecuta"]
```

| Pieza | Qué es | Su regla de oro |
|---|---|---|
| **Step** | lo mínimo que se puede ejecutar | no sabe de YAML ni de otras tasks |
| **Task** | lo mínimo que se puede nombrar/referenciar | su identidad tiene dos claves (ver §5) |
| **Taskfile** | lo mínimo que se puede compartir | un sub-archivo es solo un namespace de tasks |

**Las "subrecetas" que querés son tasks**: `qa:lint` con sus vars. No inventamos una cuarta cosa.

---

## 3. Cómo entra un Taskfile y sale una ejecución

```mermaid
flowchart LR
    A[leer YAML] --> B[validar<br/>azúcar → forma canónica]
    B --> C[compilar por invocación<br/>vars, sh:, for:]
    C --> D[scheduler<br/>paralelo/serial]
    D --> E[drivers<br/>shell · builtin · task-ref · sandbox]
    E --> F[output + exit code]
```

Dos ideas importantes de ese dibujo:

- **Validar vs compilar.** "Apianar el YAML" (string → objeto) va en validate. Resolver `{{.VARS}}`, correr `sh:`
  y expandir `for:` va en **compile**, porque una lista o un valor puede recién conocerse al momento de llamar
  la task.
- **El scheduler no sabe qué ejecuta.** Solo ordena steps y consulta el registry de drivers. Un driver nuevo
  (sandbox) no toca el scheduler.

---

## 4. Drivers: cómo se enchufa lo nuevo

```mermaid
flowchart LR
    SCH[scheduler] --> REG{"registry<br/>getDriver(nombre)"}
    REG --> SH["shell → bash -e -c<br/>(default)"]
    REG --> BU["builtin → funciones JS<br/>echo · write · sleep (+assert, http, wait-for fase 2)"]
    REG --> TR["task-ref → vuelve al scheduler"]
    REG --> SB["sandbox → fase 3"]
```

- El `args` de un step es **opaco al core**: cada driver interpreta lo suyo.
- Los errores de cualquier driver traen `kind: exit | timeout | engine`.
  Eso existe para una regla fina: **`ignore_error` solo amordaza fallos del comando, nunca del motor**.
- Los `builtin:` son nuestro inventario (Task no tiene). En fase 1 entran solo 3, para probar la arquitectura.

---

## 5. Task: identidad, dedup, paralelismo

**Identidad (dos claves, no una):**
- `TaskId` = (de qué archivo, namespace, nombre, vars) → para nosotros: output, cache de recetas.
- `dedupKey` = depende de `run:` → **esto es lo que Task usa para decidir si algo ya corrió**:

| `run:` | comportamiento real de Task |
|---|---|
| `always` (default) | **no dedup**: la misma dep con las mismas vars corre 2 veces |
| `once` | dedup **por nombre** (¡ignora las vars!) |
| `when_changed` | dedup por hash de la task compilada (nombre + vars) — fase 2 |

**Paralelismo:**
- deps → **siempre** en paralelo.
- tasks de la línea de comando → secuenciales, `--parallel` las suelta.
- tope global: `--concurrency N` (default sin tope). Trampa conocida: liberar el slot antes de esperar
  una sub-task, o deadlock.

**Cuando algo falla (default de Task, contraintuitivo):**
- Los hermanos que ya estaban corriendo **terminan tranqui**. No se mata nada.
- Se juntan **todos** los errores y se reportan en el orden en que se declararon.
- `--failfast` es lo que cancela en vuelo.
- Ctrl-C: 1ª y 2ª señal no matan el proceso (los `defer:` tienen que poder correr); la 3ª sí.

---

## 6. Vars: las reglas que hay que tener clavadas

- **Son 8 capas, no 4.** Lo importante a saber de memoria:
  - las `K=V` de la CLI entran a nivel **taskfile**, no arriba de todo;
  - las `vars:` de la propia task **ganan siempre** (leen por encima del que la llama y de la CLI).
- **`{{.X}}` inexistente → string vacío**, silencioso (así es Task). Nosotros sumamos `--strict-vars` (dialecto)
  para las recetas nuevas.
- **Las vars NO son environment.** Al hijo solo le llega `env:` (y sin pisar lo que ya existe en el entorno).
  `{{.X}}` ≠ `$X`, siempre.
- **`sh:`**: se ejecuta en el dir de la task, se **cachea por cadena** (dos vars con el mismo comando = 1 spawn),
  y se le saca exactamente un newline final. `task list` y `--dry` **no** los ejecutan.

---

## 7. Qué corre y qué no (subset)

> **Hito vigente (2026-12-18)**: refactor del núcleo a **composite verdadero + visitor de estrategias
> sin ifs/switchs + loop de frames** (ver `research/ESPECIFICACION.md` §L y TODO). Gate: cero regresión
> observable en la suite actual y en el dogfood. Todo lo de abajo se reordena alrededor de ese hito.

**Fase 1 (el clon básico):** `version` · `vars` · `env` · `tasks` con `desc/deps/cmds/vars/dir/silent/
ignore_error/platforms/if/run(always|once)/preconditions-lite` · `sh:` con cache · `for:` simple ·
special vars · CLI §9 · errores de validación con línea/columna.

**Fase 2 (correctitud total):** `includes` (merge topológico inverso + namespaces) · `status`/`sources`/`generates`
(con estado en `.task/` del repo, como go-task) · `defer` + `{{.EXIT_CODE}}` · `preconditions` · `requires` ·
`when_changed` · timeout · output `prefixed`/`group` · builtins de verdad (`assert`, `wait-for`, `http`).

**Fase 3 (recetas):** providers remotos (`hub:`) con checksum + TOFU · formato receta (params, prereqs) ·
driver `sandbox` · `task recipe run` · binario `taskrun` con `bun compile --aot` (builds por plataforma en CI;
los tipos estrictos del motor son el insumo del compilador — ver `research/REVIEW.md`).

**Nunca (dan error claro, no silencio):** `watch` · `taskrc` · wildcards · `Taskfile.override.yml`.

---

## 8. Diferencias nuestras con Task (el dialecto)

| Nuestro extra | Para qué |
|---|---|
| `builtin:` | bash replicado en JS portable → requisito del sandbox |
| `--strict-vars` | recetas nuevas fallan ante undefined (modo estricto opt-in) |
| `onError: warn` | Task solo tiene ignore; `warn` sigue siendo útil |
| providers `hub:` | recetas versionadas vía provider hub (fase 3) |
| `~/.taskfile-ts/state/` | estado del dialecto; lo compatible va a `.task/` del repo |

---

## 9. Cómo se invoca

```bash
taskrun test FOO=bar -- extra args    # forma Task (K=V = vars de capa taskfile)
taskrun list                          # sin correr sh:
taskrun --dry / --json / --failfast / --concurrency 4 / --parallel / --force / -x
taskrun builtins                      # catálogo de primitivas JS
```

- El eco de cada comando va a **stderr** (`[task] comando…`); la salida del hijo, a stdout.
- Búsqueda: `--file` → `Taskfile.yml` hacia arriba → error con hint.

---

## 10. Tests

- `node --test`, motor sin red ni kubectl, spawn falso.
- Golden: los 8 casos que detectan las sorpresas de Task (dedup por `run:`, orden del join de errores,
  CLI `K=V` vs `vars:` de task, undefined→vacío, cache de `sh:`, errexit a mitad de script, `for:` del call,
  platform mismatch→silencio, timeout→124).
  Se comparan contra el binario `task` si está instalado — pero nunca es dependencia.

---

## 11. Índice para cuando haya que precisar

- TypeScript / binario nativo (bun): `research/REVIEW.md` — el motor se escribe en **TS estricto erasable-only**; el binario `taskrun` es target secundario para el sandbox de fase 3.
- Diagramas completos por parte atómica (IR, step, scheduler, template, includes) + decisiones justificadas: `research/ESPECIFICACION.md`.
- Detalle denso de cada decisión + las 40 DIF verificadas contra el código de go-task: `research/REFERENCIA-GO-TASK.md`.
- Cómo está construido go-task por dentro: `research/REFERENCIA-GO-TASK.md`.
- Contrato de driver y pipeline completo: §3–§4 de este doc; referencias `archivo:línea` en los estudios.
- Clon de referencia pineado: `research/go-task-src` @ `09bcbc3`.
