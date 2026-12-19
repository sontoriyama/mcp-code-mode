# Plan de Promoción — `@sontoriyama/mcp-code-mode` (Lanzamiento como proyecto en v1.10.1)

> **Regla de oro:** Anunciar **el proyecto y el problema que resuelve**, NO el número de versión.
> La prueba de fuego previa: pasar `cmdc` (Command Code) sobre `v1.10.1` publicada en npm y verificar que ya no tiene objeciones reales antes de publicar los posts.

> **Estado al 2026-12-19 (verificado contra el repo y npm):** `v1.10.1` está publicada en npm (`npm view @sontoriyama/mcp-code-mode version` → `1.10.1`, `dist-tags.latest` = `1.10.1`): el workflow **Publish** del tag `v1.10.1` terminó en success, publicó con provenance y la GitHub Release `v1.10.1` está publicada; `package.json`, `server.json`, `README.md` y el tag están en `1.10.1`. El tag/GitHub Release `v1.10.0` quedó en `de2eb17` y nunca llegó a npm: su Publish falló en `Run test suite and verify tarball` con `SandboxUnavailableError` en los tests del pool QuickJS (`test/v110-cancellation.test.mjs`, que no salteaba cuando faltan los peers opcionales); ese fix y la puesta al día de docs/skills viajan en `1.10.1`.

---

## 1. Narrativa central (el gancho que vende)

**Titular base:**
> **"Collapse 42+ MCP tools (GitHub + Filesystem) into 3 static tools (-88% schema tokens every turn) and batch N calls in 1 turn — zero deps, stdio + HTTP/SSE."**

**Los 4 números verificables (corrida del 2026-12-12, paquete `0.12.2`; reproducir con
`node bench/benchmark.mjs --markdown`, que imprime la tabla a stdout; salida cruda guardada en
`bench/results/benchmark-2026-12-12.md`; no hay corrida nueva para `1.10.x`, así que estas cifras
son las de esa corrida y se citan con su fecha):**
1. **42 herramientas reales (GitHub MCP + Filesystem MCP):** `21.9 KB` (~5,618 tok/turno) -> **3 herramientas estáticas (`run_code`, `read_spill`, `list_tools`) · `2.7 KB` (~682 tok/turno) = -88% tokens de schema en cada turno** (0 spawns hasta el primer uso con `--catalog-limit 0`, fila 1a).
2. **Catálogo grande (120 herramientas, con `--catalog-limit 0`):** `-90%` tokens de schema por turno (fila 1c). Con el presupuesto por defecto (`6000`) la misma fila da `-69%` (fila 1d), y con las 42 herramientas reales da `-63%` (fila 1b). Con 20 herramientas sintéticas el ahorro es `-40%` (fila 1e): la ventaja arranca cerca de ~9–10 herramientas.
3. **10 llamadas MCP de ~4 KB + filtrado en RAM:** `10 turnos` -> **1 turno, -98.3% tokens de payload** (fila 2), y ahora visible en cada respuesta con `stats: { toolCalls: 10, turnsSaved: 9 }`.
4. **Honestidad radical:** en el propio README y benchmark se muestra el caso donde NO conviene (1 llamada simple -> gana llamada directa, fila 5) y se aclara que el modo por defecto (`--sandbox none`) es un **runner local, NO una sandbox de seguridad**; la aislación opcional es `--sandbox quickjs` (QuickJS-ng WASM con `-s FILESYSTEM=0`, fail-closed si faltan los peers opcionales `quickjs-emscripten-core` y `@jitl/quickjs-ng-wasmfile-release-sync`).

**Por qué ahora sí está listo para anunciar (base v0.10.0 y lo cerrado hasta v1.10.1):**
- Soporta **MCP locales (`stdio`) y remotos (`Streamable HTTP` + fallback `SSE`)** con **0 dependencias de núcleo** (Node >= 20 `fetch` nativo; los peers de QuickJS son opcionales).
- Benchmark con **catálogo real (GitHub + Filesystem)** y opción `--provider anthropic|gemini` para medir tokens reales del proveedor con `count_tokens` (requiere `ANTHROPIC_API_KEY` o `GEMINI_API_KEY`).
- Evidencia visible en cada envelope (`stats: { toolCalls, turnsSaved, durationMs }` y `stats.session` en `--serve-mcp`).
- `--doctor` sin falsos positivos en CI (`--skills warn` por defecto para skills autodescubiertas), `skill_version` semántico sin churn por release, `error.stack` opt-in (`--include-stack`), y `entrypoint.directCommand` para evitar el shim `.cmd` en Windows.

**Qué se cerró entre v0.10.0 y v1.10.1 (según `CHANGELOG.md`, cada ítem verificado en `src/`):**
- **Recibos de auditoría host-side (v1.9.0):** `--audit-log <file>` (NDJSON, `0600`), `--audit-actor`, `MCP_AUDIT_HMAC_KEY` (hex/base64, >=32 bytes, o clave efímera), y en `runProgram`: `auditLogPath`/`onAuditReceipt`/`auditActor`/`auditHmacKey`. Un recibo por sub-llamada (`allowed`, `cached`, `denied`, `error`, `timeout`, `aborted`) con HMAC-SHA256 del hash de argumentos; nunca registra argumentos, payloads, mensajes ni claves. `run_code` acepta `noCache` y la correlación en `params._meta` (`correlationId`, `requestId`, `traceparent`, `progressToken`) se sanitiza a `metaCorrelationId` en los recibos (no se reenvía upstream).
- **Cuotas opt-in por ejecución (v1.10.0, apagadas por defecto):** `--max-tool-calls`, `--max-upstream-bytes`, `--max-inflight`, `--subcall-timeout-ms` en el CLI y `maxToolCalls`, `maxUpstreamBytes`, `maxInflight`, `subcallTimeoutMs` en la config de la lib (enteros positivos `>= 1`; host-only, no se pueden setear desde `run_code`). Códigos estables `QUOTA_TOOL_CALLS`, `QUOTA_UPSTREAM_BYTES`, `QUOTA_INFLIGHT`, `SUBCALL_TIMEOUT`; campo aditivo `quota` en el envelope (`limits`, `used.toolCalls`/`used.upstreamBytes`, `inflightPeak`, `rejected.toolCalls`/`upstreamBytes`/`inflight`/`timeouts`) presente sólo si hay al menos una cuota configurada. Sin cuotas, el comportamiento no cambia respecto de 1.9.1.
- **Endurecimiento de cancelación (v1.10.0):** `close()` del pool de workers QuickJS memoizado (una única promesa de shutdown, idempotente, que liquida los runs en vuelo) y manejo best-effort de `notifications/cancelled` entrante en el cliente MCP HTTP/SSE (las llamadas pendientes se resuelven, ids desconocidos se ignoran y el loop de lectura no se bloquea).
- **Caché de llamadas (`--cache`, `--cache-ttl <s>`, `--no-cache`; en lib `cacheDir`/`cacheTtlMs`/`noCache`):** aplica sólo a tools MCP con `annotations.readOnlyHint: true` (y a los plugins `gh.*` / `engram.search`), con `stats.cache.cacheableTools` visible y bypass por `run_code({ noCache: true })`.
- **Sandbox QuickJS opcional (`--sandbox quickjs`, `CODEMODE_SANDBOX=quickjs`):** QuickJS-ng WASM en un Runtime/Context nuevo por ejecución (`-s FILESYSTEM=0`), fail-closed (`SANDBOX_UNAVAILABLE`) si faltan los peers opcionales; límites `--sandbox-memory-mb` (8..1024, default 64) y `--sandbox-stack-kb` (64..8192, default 512), `--allow-cli-plugins` para habilitar plugins CLI en sandbox, worker pool reutilizable con `worker_threads` + watchdog en `--serve-mcp`, y `--setup --sandbox quickjs`.
- **`--setup` / `--doctor`:** 20 targets de configuración (18 escribibles; Cherry Studio y opencode reportan `unsupported`) más `--target generic --dir <dir>`; en Windows `--setup` usa direct-node por defecto (`--no-direct-node` para volver al shim `.cmd`), `--doctor` reconoce `sandbox: 'quickjs'` y `entrypoint.directCommand`.
- **`--serve-mcp --http`** (con warning explícito en stderr si `--allow-remote` bindea fuera de loopback y no hay autenticación) y **`--spill-index`**, que expone la tool MCP `list_spills` sobre el directorio de spills.
- Además: `--print-skill --slim`, `--install-skill generic`, plugins embebidos `gh`, `engram`, `moli` y `obscura`, `--no-spill`/`CODEMODE_NO_SPILL=1`, validación estricta de opciones de `spill.read`/`spill.grep`/`spill.list`, y `resultShape`/`resultHead` en envelopes spillados.
- **Mantenimiento 1.10.1:** los tests del pool QuickJS (`test/v110-cancellation.test.mjs`) se saltean cuando faltan los peers opcionales (permite CI y Publish sin instalar los peers) y se alinearon README, docs, `AGENTS.md`, `types.d.ts`, comentarios de bench y las skills empaquetadas; sin cambios de runtime respecto de 1.10.0.

---

## 2. Checklist pre-lanzamiento (puerta de salida)

- [x] `v1.10.1` publicada en npm: `npm view @sontoriyama/mcp-code-mode version` devuelve `1.10.1` (Publish del tag `v1.10.1` en success; el tag `v1.10.0` anterior nunca llegó a npm).
- [ ] CI de `main` completamente en verde (matriz `test` en Ubuntu/Windows × Node 20/22/24 y macOS × Node 24, `bun-test`, `pack-smoke`, `pack-binary`) y árbol limpio: `npm test`, `npm run skills:check`, `npm pack --dry-run`. Al 2026-12-19, 11/13 jobs verdes: los dos `bun-test` fallan en `test/v093.test.mjs` con Bun 1.5.0 (fallo pre-existente desde `1.9.1`). Nunca publicar desde árbol sucio ni desde una rama que no sea `main`.
- [ ] Prueba en vivo con `cmdc` (Command Code) en limpio: `--doctor`, `--mcp` stdio + HTTP/SSE, `--include-stack`, `stats.turnsSaved`, `spill.read`, `--serve-mcp --catalog-limit 0`, `--audit-log`/`--audit-actor`, y cuotas (`--max-tool-calls`, `--subcall-timeout-ms`, ver el campo `quota` en el envelope). Sin quejas bloqueantes.
- [ ] Ejecutar `node bench/benchmark.mjs --provider gemini` (o `anthropic`) una vez para tener una cifra real medida de proveedor que citar en comentarios si alguien pregunta por `chars/4` (requiere `GEMINI_API_KEY` o `ANTHROPIC_API_KEY`; guardar la salida con su fecha si se va a citar).
- [ ] Comprobar que el GIF (`assets/demo.gif`) carga bien en el README de GitHub y npmjs.com.
- [ ] Revisar que Glama (`glama.json`) esté actualizado y que GitHub Topics (`mcp`, `model-context-protocol`, `ai-agents`, `claude-code`, `cursor`, `code-mode`, `nodejs`) sigan cargados (los Topics no se pueden verificar desde el repo: revisar a mano en la configuración de GitHub).

---

## 3. Canales y secuencia de publicación (orden recomendado)

### Día 1 — Validación técnica (comunidades con criterio)
1. **Hacker News (`Show HN`)** — martes o miércoles, 14:00–16:00 CET (08:00–10:00 EST).
   - **Título:** `Show HN: mcp-code-mode – Collapse MCP tool bloat into 3 tools (-88% schema tokens)`
   - **Primer comentario (autor):** explicar en 3 párrafos cortos el problema (conectar GitHub + Filesystem MCP inyecta ~22 KB de JSON schema en cada turno y quema 10 turnos para leer y filtrar 10 issues), cómo funciona (`--serve-mcp --catalog-limit 0` o CLI `-e`), que es 0 dependencias de núcleo en Node >= 20 con stdio + Streamable HTTP/SSE, y ser explícito en las limitaciones (por defecto no es una sandbox; `--sandbox quickjs` es opt-in; no sirve para 1 llamada simple). Mencionar lo nuevo de 1.10.0 sólo si preguntan: cuotas opt-in, recibos de auditoría, caché y sandbox QuickJS.
2. **Reddit (`r/ClaudeAI`, `r/cursor`, `r/LocalLLaMA`, `r/mcp`)** — adaptar el enfoque a cada comunidad:
   - `r/cursor` y `r/ClaudeAI`: énfasis en `--serve-mcp --catalog-limit 0` (1 minuto de setup en `.cursor/mcp.json` o `claude mcp add`, invariant prompt caching, -88% schema tokens).
   - `r/mcp`: énfasis técnico en dual-era (`2026-07-28` + `2025-11-25`), Streamable HTTP + SSE fallback sin dependencias de núcleo, `stats.turnsSaved`, y las cuotas/auditoría opt-in de 1.10.0.

### Día 2–3 — Distribución y directorios (tráfico evergreen)
3. **X / Twitter (hilo corto de 4 tweets + `demo.gif`)**:
   - Tweet 1: Gancho + GIF ("Connecting GitHub + Filesystem MCP injects 21.9 KB of tool schemas into EVERY turn. We collapsed 42 tools into 3 static tools (2.7 KB, -88%) and batched 10 calls into 1 turn. Zero deps, Node >= 20, stdio + HTTP/SSE.")
   - Tweet 2: El setup de 1 minuto (`claude mcp add` / `.cursor/mcp.json`) con `--catalog-limit 0` y `--setup`.
   - Tweet 3: Qué devuelve el envelope (`stats: { toolCalls: 10, turnsSaved: 9 }`, `spill.path` lossless, `--include-stack` opt-in, y ahora `quota` / `--audit-log` opt-in).
   - Tweet 4: Link a GitHub + npm + nota honesta ("Skip it for 1-step calls; default `--sandbox none` is a local runner, not a sandbox — `--sandbox quickjs` is opt-in").
4. **Directorios MCP (PRs / registros)**:
   - Glama.ai (ya tiene `glama.json`), Smithery, `awesome-mcp-servers` (punkpeye / appcypher), PulseMCP. (El README hoy enlaza Glama y MCPRush.)
5. **Post técnico corto (Dev.to / Hashnode / blog)**:
   - Título: *"Why your MCP stack burns 5,600 tokens before you even type a prompt (and how Code Mode cuts it by 88%)"*
   - Incluir la tabla real de `node bench/benchmark.mjs --markdown` (la salida cruda de referencia está en `bench/results/benchmark-2026-12-12.md`) y cómo reproducir con `--provider anthropic|gemini`.

---

## 4. Respuestas preparadas a las 5 objeciones inevitables

| Objeción probable | Respuesta directa con evidencia |
| :--- | :--- |
| **"¿No es inseguro ejecutar JS generado por el LLM?"** | Por defecto (`--sandbox none`) **no es una sandbox**, igual que la tool de bash/terminal que tu agente ya tiene; el README lo dice en su tabla de sandbox (`--sandbox none` … *not a sandbox*). Para código no confiable existe `--sandbox quickjs` (QuickJS-ng WASM, `-s FILESYSTEM=0`, allowlist host-enforced, fail-closed si faltan los peers opcionales). `--allow-tools` acota herramientas y las escrituras se dejan en tool calls explícitos. |
| **"¿Por qué no usar MCP Tool Search / native Code Mode?"** | Si tu harness ya tiene Code Mode nativo con catálogo diferido (ej. `pig` con `codemode` activo), el propio README te dice que uses ese. Esto cubre Cursor, Claude Desktop, Windsurf, Codex CLI, Claude Code (colapso de catálogo) y scripts CI. |
| **"Los tokens `chars/4` son estimados."** | El benchmark reporta KB exactos del JSON en wire sobre 42 schemas reales de GitHub+Filesystem MCP **y** soporta `node bench/benchmark.mjs --provider anthropic|gemini` para medir con `count_tokens` real (requiere `ANTHROPIC_API_KEY` o `GEMINI_API_KEY`). |
| **"Solo funciona con MCP locales?"** | Desde `v0.10.0` (y en `v1.10.1`) soporta tanto `stdio` como `Streamable HTTP` y fallback legacy `HTTP/SSE` (`--mcp "alias=https://..."` o `url` + `headers` en `.mcp.json`) con 0 dependencias de núcleo. |
| **"¿Y el gasto/abuso en producción?"** | Cuotas opt-in por ejecución (`--max-tool-calls`, `--max-upstream-bytes`, `--max-inflight`, `--subcall-timeout-ms`) con códigos estables (`QUOTA_TOOL_CALLS`, `QUOTA_UPSTREAM_BYTES`, `QUOTA_INFLIGHT`, `SUBCALL_TIMEOUT`) y campo aditivo `quota` en el envelope, más recibos de auditoría host-side (`--audit-log`, HMAC-SHA256 del hash de args, sin payloads). Todo apagado por defecto: sin configurarlo, el comportamiento es idéntico al de 1.9.1. |
