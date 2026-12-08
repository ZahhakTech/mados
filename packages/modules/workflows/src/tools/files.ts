// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, slug } from '@mados/record-core';
import { uuidv7 } from '@mados/tools';
import * as z from 'zod';
import { bindingsFor, parseDefinition, publicBinding, type ParseOptions } from '../definition.ts';
import { FORMAT, FORMATS_READ, Id, STICKY_COLOURS, Workflow, type Definition, type Notes } from '../schemas.ts';
import { EMPTY_NOTES, dbOf, insertWorkflow, invalid, scopeOf, workflowOr404 } from '../store.ts';
import { MODULE, checkType, workflowTool, type WorkflowsDeps } from './common.ts';
import { folderOr404, parseOptions, show } from './workflows.ts';

export interface WorkflowFile {
  format: number;
  name: string;
  type: string;
  triggers: unknown[];
  steps: unknown[];
  settings: unknown;
  notes: Notes;
  bindings: { key: string; kind: string; stepId: string | null; triggerId: string | null; label: string }[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function colourOf(value: unknown): { color?: (typeof STICKY_COLOURS)[number] } {
  const colour = STICKY_COLOURS.find((c) => c === value);
  return colour && colour !== 'yellow' ? { color: colour } : {};
}

export function readFile(text: string, prefix: string, options: ParseOptions): { definition: Definition; name: string | null; type: string | null; notes: Notes } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid(prefix, 'The file is not JSON; export a workflow to get a file in the Workflow definition format.');
  }
  if (!isObject(raw)) throw invalid(prefix, 'The file holds no Workflow definition.');
  const format = raw['format'];
  if (typeof format !== 'number' || !FORMATS_READ.includes(format as 1)) {
    throw invalid(`${prefix}.format`, `This file uses format ${String(format)}, and this server reads format ${FORMATS_READ.join(', ')} of the Workflow definition.`);
  }
  const definition = parseDefinition(raw, prefix, options);
  const notesIn = isObject(raw['notes']) ? raw['notes'] : {};
  const steps = new Set(definition.steps.map((s) => s.id));
  const notes: Notes = {
    workflow: typeof notesIn['workflow'] === 'string' ? notesIn['workflow'] : null,
    steps: Object.fromEntries(Object.entries(isObject(notesIn['steps']) ? notesIn['steps'] : {}).filter((e): e is [string, string] => typeof e[1] === 'string' && steps.has(e[0]))),
    sticky: (Array.isArray(notesIn['sticky']) ? notesIn['sticky'] : []).flatMap((n) =>
      isObject(n) && typeof n['text'] === 'string'
        ? [{ id: uuidv7(), text: n['text'], nearStepId: typeof n['nearStepId'] === 'string' && steps.has(n['nearStepId']) ? n['nearStepId'] : null, ...colourOf(n['color']) }]
        : [],
    ),
  };
  return {
    definition,
    name: typeof raw['name'] === 'string' && raw['name'].trim() ? raw['name'].trim() : null,
    type: typeof raw['type'] === 'string' ? raw['type'] : null,
    notes,
  };
}

export function fileTools(deps: WorkflowsDeps) {
  const exportTool = workflowTool({
    name: 'workflows.export',
    title: 'Export a workflow',
    description: 'The workflow\'s draft as a Workflow definition file: format, name, type, triggers, steps, settings, notes and the bindings it needs elsewhere. No secrets.',
    input: z.object({ id: Id }),
    output: z.object({ fileName: z.string(), file: z.string(), format: z.number().int() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'export' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.id);
      const shown = await show(context, deps, row);
      const credentialIds = shown.draft.steps.flatMap((s) => (s.kind === 'webhook' && s.credentialId ? [s.credentialId] : []));
      const names = new Map<string, string>();
      if (credentialIds.length) {
        const { rows } = await db.query<{ id: string; name: string }>('SELECT id, name FROM workflow_credentials WHERE account_id = $1 AND id = ANY($2::uuid[])', [row.account_id, credentialIds]);
        for (const r of rows) names.set(r.id, r.name);
      }
      const bindings = bindingsFor(shown.draft).map((b) => {
        const step = shown.draft.steps.find((s) => s.id === b.stepId);
        const credential = step?.kind === 'webhook' && b.kind === 'credential' && step.credentialId ? names.get(step.credentialId) : undefined;
        const pub = publicBinding(b);
        const rest = { key: pub.key, kind: pub.kind, stepId: pub.stepId, triggerId: pub.triggerId, label: pub.label };
        return credential ? { ...rest, label: `the credential "${credential}"` } : rest;
      });
      const file: WorkflowFile = {
        format: FORMAT,
        name: shown.name,
        type: shown.type,
        triggers: shown.draft.triggers,
        steps: shown.draft.steps,
        settings: shown.draft.settings,
        notes: { workflow: shown.notes.workflow, steps: shown.notes.steps, sticky: shown.notes.sticky },
        bindings,
      };
      return { fileName: `${slug(shown.name) || 'workflow'}.workflow.json`, file: JSON.stringify(file, null, 2), format: FORMAT };
    },
  });

  const importTool = workflowTool({
    name: 'workflows.import',
    title: 'Import a workflow',
    description: 'Adds a draft from a Workflow definition file. References to objects of a Sub-account (senders, Calendars, credentials, workflows, Users) become bindings to choose before publishing.',
    input: z.object({ file: z.string().min(1), name: z.string().optional(), folderId: Id.optional() }),
    output: Workflow,
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ file: JSON.stringify({ format: 1, name: 'Welcome series', type: 'marketing', triggers: [], steps: [], settings: {} }) }],
    handler: async (input, context) => {
      const scope = scopeOf(context);
      const db = dbOf(context);
      const read = readFile(input.file, 'file', await parseOptions(context, deps, scope));
      const name = input.name?.trim() || read.name || 'Imported workflow';
      const type = checkType(read.type ?? 'marketing', 'file.type');
      if (input.folderId !== undefined) await folderOr404(db, scope, input.folderId);
      const row = await insertWorkflow(context, scope, { name, type, folderId: input.folderId ?? null, draft: read.definition, bindings: bindingsFor(read.definition), notes: read.notes ?? EMPTY_NOTES });
      return show(context, deps, row);
    },
  });

  return [exportTool, importTool];
}
