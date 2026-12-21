# REVIEW — runtime TS/nativo + revisión de arquitectura del extensibility

Fusiona `probe-typescript.md` (mediciones: Node v24.24.0, bun 1.4.5 stable / 1.5.0-canary, 2026-12-17) y
`opinion-sol.md` (review del PoC scheduler y del proposal `execute(node, ecx)`). Reemplaza a ambos.

## A. Hechos TS/runtime

- Node 24 importa `.ts` desde `.js`/`.mjs` sin flags (`process.features.typescript = 'strip'`) pero **solo sintaxis
  borrable**: `enum`/`namespace`/parameter properties ⇒ `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`. Motor **erasable-only**
  (`const` object + union en vez de enum). tsconfig: `strict`, `verbatimModuleSyntax`, `erasableSyntaxOnly`.
- `plugin-registry.js` del host **no descubre `plugins/*.ts`**: filtro `endsWith('.js')` (~líneas 101 y 149); el
  parche de 2 líneas queda anotado para upstream, descartado por ahora.
- `loadPlugins` llama `register()` **sin await**: registrar tras un `await` dentro de `register()` es carrera.
  Patrón probado ✔: `register()` sync + `import('../src/motor.ts')` dentro del `action()` (shim `.js` → motor TS).

Benchmarks (esta máquina, medianas; ballpark, no veredictos):

| Workload | node | bun | bun AOT | go |
|---|---|---|---|---|
| 200× `spawnSync('bash -c true')` (≈ cuerpo del runner) | 321 ms | 161 ms | **157 ms** | 207 ms |
| CPU loop 3e7 | 116 ms | 43 ms (JIT) | **21 ms** | 63 ms |
| Arranque (`-e "0"`, 25 runs) | 20 ms | 3 ms | ~igual que bun | — |
| Binario | — | 153 MB (`--compile --no-aot`) | **70 MB** | 2 MB (hello Go) |

- `bun compile` = `bun build --compile --aot` (PR `oven-sh/bun#45631`): AOT **real pero experimental, solo canary**
  (stable 1.4.5 no lo tiene). Sigue imports, **type-checkea** (tipos = insumo de codegen), machine code sin JIT.
  Peros: build **por plataforma** (nada cross), sin breakpoints, `new Function` interpretado, built-ins read-only,
  y **código sin tipos puede ir MÁS LENTO que bajo JIT** (`bun compile --explain`). `--trim` recorta APIs (objetivo
  realista CLI: 20–40 MB, a medir); el peso estructural es JSC + superficie de APIs.
- Consecuencia: **TS estricto erasable-only es el insumo del target nativo de fase 3** — mismo código para Node
  (addon distribuible) y `bun compile` (binario `taskrun` en CI por plataforma, externo con fallback JS; el CLI host
  no puede importar un binario: solo comandos `.js`).

## B. Hallazgos del review de arquitectura

1. **Abrir la sintaxis, no el scheduler.** El árbol de contención no modela aristas de deps/dedup/capturas, y un
   visitor público obliga a una matriz de contratos (dry, refs, inspección, identidad, cancelación). Extensión única:
   lowering de claves reservadas y calificadas en mapas de `cmds` (el plugin devuelve pasos/refs canónicos) +
   registry de drivers; el vocabulario de control (seq/all/call/retry/dedup) lo interpreta el core, cerrado hasta un
   caso real. `plugins: [./x.ts]` abre cómo se declara, no cómo se agenda. Precedentes: de Bash/BuildKit, separar
   sintaxis de comandos y frontend de ejecutor; NO DAG global ni caché de efectos — `run: once` no es caché remota.
2. **Tres bugs del PoC scheduler, con fix adoptado** (hoy **B1–B6 fixeados en ADR-007**):
   - *Espera con permiso retenido*: `runSubtask()` pedía otro slot sin soltar el del padre ⇒ `concurrency: 1` +
     `[{task: b}]` deadlockea aunque `b` esté vacía. Fix: `call` fuera de los drivers (es control, no efecto);
     lease por adquisición con transferencia al primero de la cola, release en `finally`, espera cancelable (B1).
   - *Ciclos de espera ≠ recursión*: `b(run: once) → b` espera su propia promesa sin tocar `MaximumTaskCall`; el DFS
     solo seguía deps. Fix: aristas de espera ejecución-a-ejecución, eliminarlas al resolver, error con cadena; el
     cap de calls NO es detector de ciclos (B2).
   - *Pérdida de causa y rechazos*: `runSubtask()` convertía todo fallo en `exit` (incluso `engine`) ⇒ `ignoreError`
     padre enmascaraba fallos de motor con exit 0; rechazos de registry/probes escapaban del modelo;
     `RunReport.outcomes` por nombre pisaba invocaciones repetidas. Fix: normalizar a `engine` en los límites
     conservando clase/código/causa (B3), joins por índice de declaración, reporte por invocación (B6). Anexos:
     dry llega a `compileTask` (B4); cache de `sh:` comparte la promesa en vuelo, no el valor post-await (B5).
3. **Tandas ≠ `seq`/`all`.** El bridge legado (`addons/backend/.../e2e-run.js`, `runStepList`) agenda tandas: espera
   a todos los listos asíncronos, publica por orden, bloquea descendientes fallidos. Con `A`,`B` en paralelo y `C`
   dependiendo solo de la captura de `A`: `all(seq(A,C),B)` arranca `C` demasiado pronto; `seq(all(A,B),C)` lo
   demora indebidamente; deps con `run: once` no da publish de datos ni scopes. Si conservarla: **un** bloque local
   de agenda con aristas explícitas y política fija de tandas (ready-queue = decisión de dialecto).
4. **`Ecx` no es sandbox.** Si el plugin devuelve una promesa, el plugin decide qué espera y cuándo termina.
   Reglas: frame termina solo tras drenar hijos arrancados, sin exportar promesas ni `Ecx` post-cierre; el core
   decide el fallo definitivo (`seq` corta; `all` drena y agrega en orden de declaración; `ignore_error` ≠ catch
   general); dedup con invocación/dueño/clave separados. DI + suite de contrato evitan errores honestos, no código
   hostil: JS en proceso puede importar APIs, guardar referencias, bloquear el loop; signal/`Promise.race` no matan trabajo arbitrario.
5. **Orden: fix → bridge → API.** (1) TDD del scheduler actual: reproducir bloqueos y pérdida de causa, comparar con
   go-task, unit → selfhost → e2e + typecheck. (2) Fixture de caracterización e2e y bridge fino con una receta real
   (request+expect+capture+2 ramas+1 dependiente), primero adaptador/DI, luego `plugins: [./x.ts]` con grammar gate;
   no mudar el runner de 2400 líneas de una. (3) `Ecx` público solo con evidencia y un **segundo consumidor
   independiente** con semántica imposible de declarar.

## C. Checklist de admisión (guardacostas §d)

- [ ] Gramática y autoridad independientes: el dialecto permite `plugins` y sus posiciones; el host decide qué código
      cargar; el array fija orden de carga/diagnósticos, no precedencia; colisiones = error; solo el raíz autorizado
      declara plugins; rutas respecto del declarante, origen/rango preservados.
- [ ] Inventario sin ejecutar: `task plugins` lista rutas + SHA-256 sin `import()`; `--list`/`--dry` no importan
      código no aprobado; dry no llama drivers, probes ni `sh:`; el digest es inventario, no autorización.
- [ ] IR inspeccionable: datos sin callbacks/promesas, copia/validación en el borde; `when_changed` serializa la
      ejecución efectiva canonizada y versionada (el `compiledHash` parcial no sirve como identidad); bounds de
      tamaño/profundidad/fan-out; fingerprint no habilita caché de efectos.
- [ ] Catálogo ≠ plataforma: API v1 chica, snapshot por corrida, sin override de builtins ni `next()`; hooks solo
      observacionales; seams solo con segundo consumidor independiente.
- [ ] Pruebas por semántica (fakes con barreras, sin sleeps ni servicios): ref con `concurrency=1`; N=2 con waiter y
      nuevo solicitante; rechazo tras soltar lease; ciclos literal/auto-dedup/entre dueños; join con timeout propio;
      errores de hermanos en orden inverso; abortar rama en cola y otra en vuelo y drenar; engine bajo `ignore_error`;
      retry recuperado sin abortar hermanos; dry sin efectos; aislamiento de capturas, A/B/C.
- [ ] Golden: binario go-task pinneado para el subset Task; runner anterior para el bridge (trazas, estados, exit,
      capturas, cleanup — no milisegundos).
