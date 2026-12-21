// Zero-dependency adapter showing how to expose @sontoriyama/mcp-code-mode's
// `runProgram` as a Vercel AI SDK / host-SDK `tool({ description, parameters, execute })`.
// Runs offline without installing `ai` or `zod`: `node examples/ai-sdk-adapter.mjs`.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runProgram } from '../src/lib.mjs';

export function createCodeModeTool(config = {}) {
  return {
    description:
      'Execute a bounded JavaScript batch over configured MCP/CLI tools using mapBounded and spill.grep.',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Async JavaScript body (plain JS, no TypeScript annotations).' },
        args: { type: 'object', description: 'Optional JSON input exposed as `args`.' },
      },
      required: ['code'],
      additionalProperties: false,
    },
    async execute({ code, args }) {
      const { envelope } = await runProgram({
        code,
        args,
        config: {
          ...config,
          noSpill: config.noSpill ?? true,
          callTraceLimit: config.callTraceLimit ?? 0,
        },
      });
      if (!envelope.ok) {
        throw new Error(envelope.error?.message || 'Code Mode execution failed');
      }
      return { result: envelope.result, stats: envelope.stats };
    },
  };
}

// Self-contained offline demo when executed directly.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const codeModeTool = createCodeModeTool();
  const out = await codeModeTool.execute({
    code: 'return await mapBounded(args.items, 2, async (n) => n * 2, { settle: true });',
    args: { items: [1, 2, 3] },
  });
  console.log(JSON.stringify(out, null, 2));
}
