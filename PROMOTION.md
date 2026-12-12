# Plan de Promoción — `@sontoriyama/mcp-code-mode` (Lanzamiento como proyecto en v0.10.0)

> **Regla de oro:** Anunciar **el proyecto y el problema que resuelve**, NO el número de versión.
> La prueba de fuego previa: pasar `cmdc` (Command Code) sobre `v0.10.0` publicada y verificar que ya no tiene objeciones reales antes de publicar los posts.

---

## 1. Narrativa central (el gancho que vende)

**Titular base:**
> **"Collapse 42+ MCP tools (GitHub + Filesystem) into 3 static tools (-88% schema tokens every turn) and batch N calls in 1 turn — zero deps, stdio + HTTP/SSE."**

**Los 4 números verificables (reproducidos el 2026-12-12 con `npm run bench`; salida cruda en
`bench/results/benchmark-2026-12-12.md`):**
1. **42 herramientas reales (GitHub MCP + Filesystem MCP):** `21.9 KB` (~5,618 tok/turno) -> **3 herramientas estáticas · `2.7 KB` (~682 tok/turno) = -88% tokens de schema en cada turno** (0 spawns hasta el primer uso con `--catalog-limit 0`).
2. **Catálogo grande (120 herramientas, con `--catalog-limit 0`):** `-90%` tokens de schema por turno. Con el presupuesto por defecto (`6000`) la misma fila da `-69%` (fila 1d del benchmark).
3. **10 llamadas MCP de ~4 KB + filtrado en RAM:** `10 turnos` -> **1 turno, -98.3% tokens de payload**, y ahora visible en cada respuesta con `stats: { toolCalls: 10, turnsSaved: 9 }`.
4. **Honestidad radical:** en el propio README y benchmark se muestra el caso donde NO conviene (1 llamada simple -> gana llamada directa) y se aclara que es un **runner local, NO una sandbox de seguridad**.

**Por qué ahora sí está listo para anunciar (qué cerró v0.10.0):**
- Soporta **MCP locales (`stdio`) y remotos (`Streamable HTTP` + fallback `SSE`)** con **0 dependencias** (Node >= 20 `fetch` nativo).
- Benchmark con **catálogo real (GitHub + Filesystem)** y opción `--provider anthropic|gemini` para medir tokens reales del proveedor con `count_tokens`.
- Evidencia visible en cada envelope (`stats.turnsSaved` y `stats.session` en `--serve-mcp`).
- `--doctor` sin falsos positivos en CI (`--skills warn` por defecto), `skill_version` semántico sin churn por release, `error.stack` opt-in (`--include-stack`), y `entrypoint.directCommand` para evitar el shim `.cmd` en Windows.

---

## 2. Checklist pre-lanzamiento (puerta de salida)

- [ ] `v0.10.0` publicada en npm (`npm view @sontoriyama/mcp-code-mode version` == `0.10.0`).
- [ ] Prueba en vivo con `cmdc` (Command Code) en limpio: `--doctor`, `--mcp` stdio + HTTP/SSE, `--include-stack`, `stats.turnsSaved`, `spill.read`, `--serve-mcp --catalog-limit 0`. Sin quejas bloqueantes.
- [ ] Ejecutar `node bench/benchmark.mjs --provider gemini` (o `anthropic`) una vez para tener una cifra real medida de proveedor que citar en comentarios si alguien pregunta por `chars/4`.
- [ ] Comprobar que el GIF (`assets/demo.gif`) carga bien en el README de GitHub y npmjs.com.
- [ ] Revisar que Glama (`glama.json`) y GitHub Topics (`mcp`, `model-context-protocol`, `ai-agents`, `claude-code`, `cursor`, `code-mode`, `nodejs`) estén actualizados.

---

## 3. Canales y secuencia de publicación (orden recomendado)

### Día 1 — Validación técnica (comunidades con criterio)
1. **Hacker News (`Show HN`)** — martes o miércoles, 14:00–16:00 CET (08:00–10:00 EST).
   - **Título:** `Show HN: mcp-code-mode – Collapse MCP tool bloat into 3 tools (-88% schema tokens)`
   - **Primer comentario (autor):** explicar en 3 párrafos cortos el problema (conectar GitHub + Filesystem MCP inyecta ~22 KB de JSON schema en cada turno y quema 10 turnos para leer y filtrar 10 issues), cómo funciona (`--serve-mcp --catalog-limit 0` o CLI `-e`), que es 0 dependencias en Node >= 20 con stdio + Streamable HTTP/SSE, y ser explícito en las limitaciones (no es una sandbox, no sirve para 1 llamada simple).
2. **Reddit (`r/ClaudeAI`, `r/cursor`, `r/LocalLLaMA`, `r/mcp`)** — adaptar el enfoque a cada comunidad:
   - `r/cursor` y `r/ClaudeAI`: énfasis en `--serve-mcp --catalog-limit 0` (1 minuto de setup en `.cursor/mcp.json` o `claude mcp add`, invariant prompt caching, -88% schema tokens).
   - `r/mcp`: énfasis técnico en dual-era (`2026-07-28` + `2025-11-25`), Streamable HTTP + SSE fallback sin dependencias, y `stats.turnsSaved`.

### Día 2–3 — Distribución y directorios (tráfico evergreen)
3. **X / Twitter (hilo corto de 4 tweets + `demo.gif`)**:
   - Tweet 1: Gancho + GIF ("Connecting GitHub + Filesystem MCP injects 21.9 KB of tool schemas into EVERY turn. We collapsed 42 tools into 3 static tools (2.7 KB, -88%) and batched 10 calls into 1 turn. Zero deps, Node >= 20, stdio + HTTP/SSE.")
   - Tweet 2: El setup de 1 minuto (`claude mcp add` / `.cursor/mcp.json`) con `--catalog-limit 0`.
   - Tweet 3: Qué devuelve el envelope (`stats: { toolCalls: 10, turnsSaved: 9 }`, `spill.path` lossless, `--include-stack` opt-in).
   - Tweet 4: Link a GitHub + npm + nota honesta ("Skip it for 1-step calls; it's a local runner, not a sandbox").
4. **Directorios MCP (PRs / registros)**:
   - Glama.ai (ya tiene `glama.json`), Smithery, `awesome-mcp-servers` (punkpeye / appcypher), PulseMCP.
5. **Post técnico corto (Dev.to / Hashnode / blog)**:
   - Título: *"Why your MCP stack burns 5,600 tokens before you even type a prompt (and how Code Mode cuts it by 91%)"*
   - Incluir tabla real de `npm run bench --markdown` y cómo reproducir con `--provider anthropic|gemini`.

---

## 4. Respuestas preparadas a las 4 objeciones inevitables

| Objeción probable | Respuesta directa con evidencia |
| :--- | :--- |
| **"¿No es inseguro ejecutar JS generado por el LLM?"** | Está en la línea 1 del README: **no es una sandbox**, igual que la tool de bash/terminal que tu agente ya tiene. Sirve para agrupar lecturas/filtros; `--allow-tools` acota herramientas y las escrituras se dejan en tool calls explícitos. |
| **"¿Por qué no usar MCP Tool Search / native Code Mode?"** | Si tu harness ya tiene Code Mode nativo con catálogo diferido (ej. `pig` con `codemode` activo), el propio README te dice que uses ese. Esto cubre Cursor, Claude Desktop, Windsurf, Codex CLI, Claude Code (colapso de catálogo) y scripts CI. |
| **"Los tokens `chars/4` son estimados."** | El benchmark reporta KB exactos del JSON en wire sobre 42 schemas reales de GitHub+Filesystem MCP **y** soporta `node bench/benchmark.mjs --provider anthropic|gemini` para medir con `count_tokens` real. |
| **"Solo funciona con MCP locales?"** | Desde `v0.10.0` soporta tanto `stdio` como `Streamable HTTP` y fallback legacy `HTTP/SSE` (`--mcp "alias=https://..."` o `url` + `headers` en `.mcp.json`) con 0 dependencias. |
