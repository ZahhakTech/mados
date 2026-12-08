// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid, mappedColumns, readImportFile, recordTool, rowCells, rowReason } from '@mados/record-core';
import { ToolError } from '@mados/tools';
import * as z from 'zod';
import { MODULE } from '../store.ts';

const fields = ['name', 'category', 'address', 'city', 'phone', 'email', 'website'] as const;
const maxRows = 100;
const maxBytes = 1024 * 1024;

export const importProspects = recordTool({
  name: 'prospects.import',
  title: 'Import prospects from a CSV',
  description: 'Use this to add businesses from a CSV supplied by the caller, up to 100 rows and 1 MiB. Map a column to name, and optionally category, address, city, phone, email or website. Each row goes through the same checks as adding a prospect by hand. Invalid and duplicate rows are reported by number. Existing records stay as they are.',
  input: z.object({
    fileName: z.string().trim().min(1).max(255),
    contentBase64: z.string().min(1).max(Math.ceil(maxBytes / 3) * 4),
    mapping: z.record(z.string(), z.enum(fields).nullable()),
  }),
  output: z.object({
    id: z.string(), status: z.literal('finished'), rows: z.number().int(), added: z.number().int(),
    updated: z.literal(0), rejected: z.number().int(), rejectedFileId: z.null(),
    rejections: z.array(z.object({row: z.number().int(), reason: z.string()})),
  }),
  tables: ['records', 'prospects', 'record_state'],
  actionClass: 'reversible',
  permission: { module: MODULE, action: 'create' },
  calls: ['prospects.create'],
  examples: [{
    fileName: 'businesses.csv', contentBase64: Buffer.from('Business,City\nOrchard Books,Leeds').toString('base64'),
    mapping: { Business: 'name', City: 'city' },
  }],
  handler: async (input, context) => {
    if (Buffer.byteLength(input.contentBase64, 'base64') > maxBytes) throw invalid('contentBase64', 'Choose a CSV of 1 MiB or less.');
    const { header, lines } = readImportFile(input.fileName, input.contentBase64);
    if (lines.length > maxRows) throw invalid('contentBase64', 'Import up to 100 businesses at a time.');
    if (new Set(header.map(column => column.trim())).size !== header.length) throw invalid('mapping', 'Give each CSV column a distinct header before mapping it.');
    const mapping = Object.fromEntries(Object.entries(input.mapping).map(([column, field]) => [column.trim(), field]));
    const columns = mappedColumns(header, mapping, { standard: fields, custom: () => false, hidden: () => false });
    const targets = columns.map(column => column.field);
    if (!targets.includes('name')) throw invalid('mapping', 'Map a column to Business name.');
    if (new Set(targets).size !== targets.length) throw invalid('mapping', 'Map each prospect field to one column only.');
    const businesses = lines.map((cells, index) => {
      const { given } = rowCells(cells, columns);
      const lock = (given.name ?? '').toLowerCase() + ':' + (given.city ?? '').toLowerCase();
      return { given, row: index + 2, lock };
    });
    businesses.sort((a, b) => a.lock < b.lock ? -1 : a.lock > b.lock ? 1 : a.row - b.row);
    const rejections: { row: number; reason: string }[] = [];
    for (const { given, row } of businesses) {
      const answer = await context.tools.call('prospects.create', given, { key: 'row-' + row });
      if (answer.ok) continue;
      const error = new ToolError(answer.error);
      if (answer.error.code !== 'invalid_input') throw error;
      rejections.push({ row, reason: rowReason(error) });
    }
    rejections.sort((a, b) => a.row - b.row);
    if (!context.activity.recorded) context.activity.keep();
    if (!context.operationId) throw new Error('A prospect import requires a write operation.');
    return {
      id: context.operationId, status: 'finished' as const, rows: lines.length, added: lines.length - rejections.length,
      updated: 0 as const, rejected: rejections.length, rejectedFileId: null, rejections,
    };
  },
});
