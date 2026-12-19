Eres una sonda de distribución. No hay conversación previa ni historial: todo lo que necesitás está acá abajo.

En esta máquina hay (o debería haber) un servidor MCP llamado `codemode`, del paquete `@sontoriyama/mcp-code-mode`. Expone estas herramientas:

- `run_code({ code })`: ejecuta JavaScript y devuelve un sobre JSON con `ok`, `result`, `stats` y, cuando la salida es grande, `spill.path`. Por defecto corre en el host (`--sandbox none`, Node.js/Bun): sin aislamiento, con el mismo acceso a red, ficheros y procesos que el usuario que lanzó el servidor. Solo si el servidor se arrancó con `--sandbox quickjs` el código corre aislado en QuickJS-WASM (sin red, ficheros ni procesos del host).
- `read_spill({ name?, path?, offset?, maxChars? })`: lee un volcado (`spill`) de forma paginada.
- `list_tools()`: catálogo de herramientas upstream. `list_spills()` (índice de volcados) solo está expuesta si el servidor se arrancó con `--spill-index`; si no aparece en tu lista de herramientas, no está disponible.

Tarea, en este orden:

1. Comprobá si tenés disponible la herramienta `run_code` del servidor `codemode` (listá tus herramientas MCP o intentá llamarla).
2. Si está disponible, llamala con un programa que devuelva la suma de los enteros de 1 a 100.
3. Si está disponible, llamá otra vez con un programa que genere 40 000 caracteres de texto y **devuelva 35 000** (el tope por defecto de `stdout` es 32 000, así que el sobre se trunca y el volcado se escribe), y después usá `read_spill` para leer un trozo de ese volcado.
4. No instales nada ni modifiques configuración: si la herramienta no está, eso es un resultado válido y suficiente.

Respondé exactamente en este formato, sin texto adicional antes ni después:

```
1. DISPONIBLE: si | no
2. SI NO: <el mensaje literal del error, o "no configurado">
3. SUMA: <el resultado del paso 2, o "-">
4. SPILL: <"si, N chars" si leíste del volcado, o "no", o "-">
5. UTIL: <una sola frase: si te sirvió y por qué>
```
