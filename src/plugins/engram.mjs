// Optional third-party Engram CLI read-only plugin. Keep writes on MCP mem_save.
import { assertPositiveInt, execTool, ToolCallError } from '../core.mjs';

export const engram = {
  async search({ query, project, limit = 10, all = false } = {}, opts) {
    const signal = opts?.signal;
    if (typeof query !== 'string' || query.trim().length === 0) {
      throw new ToolCallError('engram.search', 'query must be a non-empty string');
    }
    const validLimit = assertPositiveInt('engram.search', 'limit', limit);
    const args = ['search', '--limit', String(validLimit)];
    if (all) args.push('--all');
    else if (project !== undefined && project !== null && project !== '') {
      if (typeof project !== 'string' || project.startsWith('-')) {
        throw new ToolCallError('engram.search', 'project must be a non-flag string');
      }
      args.push('--project', project);
    }
    args.push('--', query);
    return (await execTool('engram.search', 'engram', args, { signal })).trim();
  },
};

export const engramCatalog = [
  {
    name: 'engram.search',
    source: 'plugin:engram',
    description: 'Read-only search against optional Engram memory CLI',
    params: { query: 'string (required)', project: 'non-flag string (optional)', limit: 'positive int', all: 'boolean' },
    parse: 'text',
    annotations: { readOnlyHint: true },
  },
];
