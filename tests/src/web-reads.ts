// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inputJsonSchema, outputJsonSchema, restRoute, typeText, type AnyTool } from '@mados/tools';

export const WEB_READS_FILE = 'apps/web/src/api/reads.generated.ts';

export const WEB_TOOLS_FILE = 'apps/web/src/api/tools.generated.ts';

export function webToolsFile(tools: readonly AnyTool[]): string {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  return [
    '// Copyright (c) 2026 Hachly Limited and contributors',
    '// SPDX-License-Identifier: AGPL-3.0-only',
    '// Additional terms: see LICENSE-EXCEPTION.md and NOTICE',
    '',
    '// Generated from the tool registry by `pnpm web:reads`. Do not edit.',
    '',
    'export interface Tools {',
    ...sorted.flatMap((tool) => [`  ${JSON.stringify(tool.name)}: {`, `    input: ${typeText(inputJsonSchema(tool), 4, { optionalUndefined: true })};`, `    output: ${typeText(outputJsonSchema(tool), 4)};`, '  };']),
    '}',
    '',
    'export type ToolName = keyof Tools;',
    "export type ToolInput<N extends ToolName> = Tools[N]['input'];",
    "export type ToolOutput<N extends ToolName> = Tools[N]['output'];",
    '',
  ].join('\n');
}

export function webReadsFile(tools: readonly AnyTool[]): string {
  const reads = tools.filter((tool) => restRoute(tool).method === 'GET').map((tool) => tool.name).sort();
  return [
    '// Copyright (c) 2026 Hachly Limited and contributors',
    '// SPDX-License-Identifier: AGPL-3.0-only',
    '// Additional terms: see LICENSE-EXCEPTION.md and NOTICE',
    '',
    '// Generated from the tool registry by `pnpm web:reads`. Do not edit.',
    '',
    'export const READ_TOOLS: ReadonlySet<string> = new Set([',
    ...reads.map((name) => `  '${name}',`),
    ']);',
    '',
    '/** The tools whose change an Undo puts back (activity-log.undo): each names its undo tool. Others are corrected by a new action. */',
    'export const UNDOABLE_TOOLS: ReadonlySet<string> = new Set([',
    ...tools
      .filter((tool) => 'tool' in tool.undo)
      .map((tool) => tool.name)
      .sort()
      .map((name) => `  '${name}',`),
    ']);',
    '',
    "/** Each tool's title, by name, as its definition gives it. */",
    'export const TOOL_TITLES: Readonly<Record<string, string>> = {',
    ...[...tools].sort((a, b) => a.name.localeCompare(b.name)).map((tool) => `  ${JSON.stringify(tool.name)}: ${JSON.stringify(tool.title)},`),
    '};',
    '',
  ].join('\n');
}

function listed(text: string, list: 'READ_TOOLS' | 'UNDOABLE_TOOLS'): Set<string> {
  const start = text.indexOf(`export const ${list}`);
  if (start < 0) return new Set();
  const body = text.slice(start, text.indexOf(']);', start));
  return new Set([...body.matchAll(/^ {2}'([^']+)',$/gm)].map((m) => m[1] ?? ''));
}

export function webReadsDrift(tools: readonly AnyTool[], text: string): { reads: { missing: string[]; extra: string[] }; undoable: { missing: string[]; extra: string[] }; same: boolean } {
  const want = webReadsFile(tools);
  const diff = (list: 'READ_TOOLS' | 'UNDOABLE_TOOLS') => {
    const has = listed(text, list);
    const should = listed(want, list);
    return { missing: [...should].filter((n) => !has.has(n)), extra: [...has].filter((n) => !should.has(n)) };
  };
  return { reads: diff('READ_TOOLS'), undoable: diff('UNDOABLE_TOOLS'), same: text === want };
}
