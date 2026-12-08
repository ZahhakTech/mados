// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ACCOUNT_PLAN_LIMIT, EXAMPLE_ID } from '@mados/record-core';
import { kept } from '@mados/tools';
import * as z from 'zod';
import { recordedContracts } from '../contracts.ts';
import { compare, same } from '../definition.ts';
import { undatedOnceWarnings } from '../publishing.ts';
import { Definition, Id, Problem, Version, VersionSummary, Workflow } from '../schemas.ts';
import { dbOf, invalid, saveWorkflow, scopeOf, versionOf, versionSummary, versionsOf, workflowOr404 } from '../store.ts';
import { MODULE, workflowTool, type WorkflowsDeps } from './common.ts';
import { PUBLISHES, publishRow, show } from './workflows.ts';

const noVersion = (path: string, number: number) => invalid(path, `This workflow has no version ${number}.`);

export function versionTools(deps: WorkflowsDeps) {
  const list = workflowTool({
    name: 'workflows.versions.list',
    title: 'List Workflow versions',
    description: 'Every published version of a workflow, newest first, with who published it, when and how.',
    input: z.object({ workflowId: Id }),
    output: z.object({ versions: z.array(VersionSummary), live: z.number().int().nullable() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ workflowId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.workflowId);
      return { versions: (await versionsOf(db, row)).map(versionSummary), live: row.live_version };
    },
  });

  const get = workflowTool({
    name: 'workflows.versions.get',
    title: 'Read a Workflow version',
    description: 'One published version: its definition, what it pins, and who published it.',
    input: z.object({ workflowId: Id, number: z.coerce.number().int() }),
    output: Version,
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ workflowId: EXAMPLE_ID, number: 1 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.workflowId);
      const version = await versionOf(db, row, input.number);
      if (!version) throw noVersion('number', input.number);
      const definition = Definition.parse(version.definition);
      return { ...versionSummary(version), workflowId: row.id, definition, pins: version.pins, contracts: recordedContracts(version.contracts, definition) };
    },
  });

  const compareTool = workflowTool({
    name: 'workflows.versions.compare',
    title: 'Compare two versions',
    description: 'The steps added, removed and changed between two versions, with the fields that changed.',
    input: z.object({ workflowId: Id, from: z.coerce.number().int(), to: z.coerce.number().int() }),
    output: z.object({
      from: VersionSummary,
      to: VersionSummary,
      added: z.array(z.object({ stepId: z.string(), kind: z.string() })),
      removed: z.array(z.object({ stepId: z.string(), kind: z.string() })),
      changed: z.array(z.object({ stepId: z.string(), kind: z.string(), fields: z.array(z.string()) })),
    }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ workflowId: EXAMPLE_ID, from: 1, to: 2 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.workflowId);
      const from = await versionOf(db, row, input.from);
      if (!from) throw noVersion('from', input.from);
      const to = await versionOf(db, row, input.to);
      if (!to) throw noVersion('to', input.to);
      return { from: versionSummary(from), to: versionSummary(to), ...compare(Definition.parse(from.definition), Definition.parse(to.definition)) };
    },
  });

  const restore = workflowTool({
    name: 'workflows.versions.restore',
    title: 'Restore a version into the draft',
    description: 'Puts an earlier version\'s definition into the draft, replacing any unpublished changes (undo brings them back); the live version stays until the draft is published.',
    input: z.object({ workflowId: Id, number: z.number().int(), confirm: z.boolean().default(false) }),
    output: Workflow,
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ workflowId: EXAMPLE_ID, number: 1 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.workflowId, { lock: true });
      const version = await versionOf(db, row, input.number);
      if (!version) throw noVersion('number', input.number);
      const definition = Definition.parse(version.definition);
      const draft = Definition.parse(row.draft);
      if (same(definition, draft)) return kept(context, await show(context, deps, row));
      const revisions = Object.fromEntries([...definition.steps, ...definition.triggers].map((s) => [s.id, row.revision + 1]));
      return show(context, deps, await saveWorkflow(context, row, { draft: definition, stepRevisions: revisions, revise: true }));
    },
  });

  const rollback = workflowTool({
    name: 'workflows.rollback',
    title: 'Roll back to a version',
    description:
      'Makes an earlier version live again as a new version that copies it; running Enrollments keep their version. It is a publish: it needs the right to publish, and the version passes every check a publish makes, with the publisher\'s rights for each step. An internal assistant\'s rollback waits for a person\'s approval.',
    input: z.object({ workflowId: Id, number: z.number().int() }),
    output: z.object({ workflow: Workflow, version: VersionSummary, warnings: z.array(Problem) }),
    scope: 'either',
    tables: ['workflows', 'workflow_versions', 'workflow_attention'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'publish' },
    sensitive: PUBLISHES,
    includes: ['settings.get', ACCOUNT_PLAN_LIMIT],
    examples: [{ workflowId: EXAMPLE_ID, number: 1 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.workflowId, { lock: true });
      const old = await versionOf(db, row, input.number);
      if (!old) throw noVersion('number', input.number);
      if (row.live_version === input.number) return kept(context, { workflow: await show(context, deps, row), version: versionSummary(old), warnings: [] });
      const definition = Definition.parse(old.definition);
      const out = await publishRow(context, deps, row, { definition, kind: 'rollback', copiedFrom: old.number, pins: old.pins, contracts: recordedContracts(old.contracts, definition) });
      return { workflow: await show(context, deps, out.row), version: out.version, warnings: await undatedOnceWarnings(context, definition) };
    },
  });

  return [list, get, compareTool, restore, rollback];
}
