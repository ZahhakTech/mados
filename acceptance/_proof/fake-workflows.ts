// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolFactory } from '../../tests/src/boot.ts';
import { defineTool } from '../../packages/platform/tools/src/define-tool.ts';
import { ToolError } from '../../packages/platform/tools/src/errors.ts';
import { uuidv7 } from '../../packages/platform/tools/src/ids.ts';
import { W } from '../_support/workflows.ts';
import { z, type Out } from '../contracts/shared.ts';

type Workflow = Out<typeof W.WorkflowGet>;
type Tool = ReturnType<ToolFactory>[number];

const PRINCIPALS = ['user', 'connected-assistant'] as const;
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A proof fake.' } as const;
const COMMON = { caps: {}, spends: false, principals: PRINCIPALS, sensitive: false, consent: false, exposure: 'all', copy: NOT_COPIED } as const;
const READ = { ...COMMON, scope: 'sub-account', tables: [], actionClass: 'read', undo: { none: 'Reads change nothing.' } } as const;
const NOT_FOUND = 'Not found.';

function invalid(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
}

export function fakeWorkflows(flaw: 'none' | 'ignores-sub-account' = 'none'): ToolFactory {
  return () => {
    const all = new Map<string, Workflow>();
    const order = new Map<string, number>();
    let next = 0;
    const inScope = (w: Workflow, subAccountId: string | null) => flaw === 'ignores-sub-account' || w.subAccountId === subAccountId;

    const create = defineTool({
      ...COMMON,
      name: W.WorkflowCreate.name,
      title: 'Create a workflow (proof fake)',
      description: 'Adds a draft workflow in memory.',
      input: z.object({ name: z.string(), type: z.string(), folderId: z.string().optional(), from: z.unknown().optional() }),
      output: W.WorkflowCreate.output,
      scope: 'sub-account',
      tables: ['workflows'],
      actionClass: 'compensatable',
      undo: { none: 'A proof fake keeps no trash.' },
      permission: { module: 'workflows', action: 'create' },
      examples: [{ name: 'Welcome series', type: 'marketing' }],
      handler: (input, context) => {
        const name = input.name.trim();
        if (!name) throw invalid('name', 'A workflow needs a name.');
        if (!W.WorkflowCreate.input.shape.type.safeParse(input.type).success) throw invalid('type', `The type must be marketing or informational:<name>, not ${input.type}.`);
        const parsed = input.from === undefined || typeof input.from === 'string' ? null : W.Definition.safeParse(input.from);
        if (parsed && !parsed.success) throw invalid('from', 'The definition breaks the format.');
        const workflow: Workflow = {
          id: uuidv7(),
          name,
          type: input.type,
          subAccountId: context.tenant.subAccountId,
          folderId: null,
          folderPath: [],
          status: 'draft',
          liveVersion: null,
          hasDraftChanges: true,
          revision: 1,
          draft: parsed?.success ? parsed.data : W.Definition.parse({}),
          bindings: [],
          notes: { workflow: null, steps: {}, sticky: [] },
          lastPublished: null,
          inboundWebhooks: [],
          shared: null,
          counts: { active: 0, finished: 0 },
          createdAt: new Date().toISOString(),
          deletedAt: null,
        };
        all.set(workflow.id, workflow);
        order.set(workflow.id, ++next);
        context.activity.change({ recordKind: 'workflow', recordId: workflow.id, before: null, after: JSON.parse(JSON.stringify(workflow)) as never, versionBefore: null, versionAfter: 1 });
        return Promise.resolve(workflow);
      },
    });

    const get = defineTool({
      ...READ,
      name: W.WorkflowGet.name,
      title: 'Get a workflow (proof fake)',
      description: 'Reads a workflow from memory.',
      input: W.WorkflowGet.input,
      output: W.WorkflowGet.output,
      permission: { module: 'workflows', action: 'view' },
      examples: [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
      handler: (input, context) => {
        const found = all.get(input.id);
        if (!found || found.deletedAt !== null || !inScope(found, context.tenant.subAccountId)) throw new ToolError({ code: 'not_found', message: NOT_FOUND });
        return Promise.resolve(found);
      },
    });

    const list = defineTool({
      ...READ,
      name: W.WorkflowList.name,
      title: 'List workflows (proof fake)',
      description: 'Lists workflows from memory.',
      input: W.WorkflowList.input,
      output: W.WorkflowList.output,
      permission: { module: 'workflows', action: 'view' },
      examples: [{}],
      handler: (input, context) => {
        const q = input.q?.toLowerCase();
        const rows = [...all.values()]
          .filter((w) => w.subAccountId === context.tenant.subAccountId && (input.trash ? w.deletedAt !== null : w.deletedAt === null) && (!q || w.name.toLowerCase().includes(q)))
          .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
        const summaries = rows.map((w) => ({ ...w, triggers: w.draft.triggers.map((t) => ({ id: t.id, kind: t.kind })), updatedAt: w.createdAt, updatedBy: null, deletedBy: null }));
        return Promise.resolve({ workflows: summaries.slice(0, input.limit ?? 50), cursor: null, count: rows.length });
      },
    });

    return [create, get, list] as Tool[];
  };
}
