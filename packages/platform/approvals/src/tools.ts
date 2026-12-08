// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import type { PrincipalKind } from '@mados/shared';
import {
  rightInWords,
  INTERNAL_AGENTS,
  ROLE_ACTIONS,
  ToolError,
  defineTool,
  kept,
  type AnyTool,
  type CheckedFor,
  type CheckFor,
  type ToolContext,
} from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import {
  APPROVAL_DECIDED,
  APPROVAL_KIND,
  Approval,
  COLUMNS,
  STATUSES,
  asRecord,
  findApproval,
  statusOf,
  toApproval,
  type ApprovalRow,
} from './approval.ts';
import { approvalAsSeen, seesRecordsOf, type ApprovalReader } from './as-seen.ts';

export interface ApprovalToolsOptions {
  db?: TenantDatabase;
  now?: () => number;
}

const READERS: readonly PrincipalKind[] = ['user', ...INTERNAL_AGENTS];

const NOT_COPIED = {
  snapshots: 'not-applicable',
  sharedItems: 'not-applicable',
  reason: 'Approvals are requests for one call, not configuration.',
} as const;

const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

const notFound = () => new ToolError({ code: 'not_found', message: 'Not found.' });

function database(context: ToolContext): ClientBase {
  if (!context.db) throw new Error('approvals are kept in the database; run the tool layer with one');
  return context.db;
}

function checkFor(context: ToolContext, ask: CheckFor): Promise<CheckedFor> {
  if (!context.checkFor) throw new Error('approvals check who may decide through the runtime (context.checkFor); run them in one');
  return context.checkFor(ask);
}

const DECISION_WORD = { approve: 'approved', reject: 'rejected' } as const;

async function reachesNamed(db: ClientBase, row: ApprovalRow): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>('SELECT public.approval_in_reach(named_sub_accounts, filer_reach) AS ok FROM approvals WHERE account_id = $1 AND id = $2', [row.account_id, row.id]);
  return rows[0]?.ok === true;
}

const ASKED_LIST = 'records.asked.list';

type Selection = NonNullable<Approval['selection']>;

async function withSelections(context: ToolContext, approvals: Approval[]): Promise<Approval[]> {
  if (approvals.length === 0) return approvals;
  let asked: { approvalId: string; action: string | null; count: number; records: Selection['records'] }[] = [];
  try {
    const result = await context.tools.call(ASKED_LIST, { approvalIds: approvals.map((a) => a.id) });
    if (result.ok) asked = (result.data as { asked: typeof asked }).asked;
  } catch {
  }
  const byId = new Map(asked.map((a) => [a.approvalId, a]));
  return approvals.map((approval) => {
    const kept = byId.get(approval.id);
    if (!kept) return { ...approval, selection: null };
    const selection: Selection = { action: kept.action, count: kept.count, records: kept.records };
    return { ...approval, selection, ...(kept.action === null ? {} : { summary: `${kept.action}.` }) };
  });
}

export function createApprovalTools(options: ApprovalToolsOptions): AnyTool[] {
  const now = options.now ?? Date.now;

  async function readerIn(context: ToolContext, subAccountId: string | null): Promise<ApprovalReader> {
    const { principal } = context.tenant;
    if (subAccountId === context.tenant.subAccountId) return { principal, visibility: context.visibility };
    const decision = await checkFor(context, { tool: 'approvals.get', permission: { module: 'approvals', action: 'view' }, subAccountId });
    return { principal, visibility: decision.outcome === 'allow' ? decision.visibility : null };
  }

  async function shown(context: ToolContext, row: ApprovalRow, at: number, readers?: Map<string | null, Promise<ApprovalReader>>): Promise<Approval> {
    const approval = toApproval(row, at);
    const { principal } = context.tenant;
    if (principal.kind === row.principal_kind && principal.id === row.principal_id) return approval;
    let reader = readers?.get(row.sub_account_id);
    if (!reader) {
      reader = readerIn(context, row.sub_account_id);
      readers?.set(row.sub_account_id, reader);
    }
    return approvalAsSeen(approval, await reader);
  }

  const list = defineTool({
    name: 'approvals.list',
    title: 'List approval requests',
    description:
      'Lists approval requests, newest first. A person sees every request where they work; an agent sees only the requests it filed.',
    input: z.object({
      status: z.enum(STATUSES).optional().describe('Only requests in this state.'),
      cursor: z.uuid().optional().describe('The cursor from the previous page.'),
      limit: z.coerce.number().int().min(1).max(100).optional().describe('Requests per page; 50 when absent.'),
    }),
    output: z.object({ approvals: z.array(Approval), cursor: z.string().nullable() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'Reads change nothing.' },
    caps: { limit: 100 },
    spends: false,
    permission: { module: 'approvals', action: 'view' },
    principals: READERS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    includes: [ASKED_LIST],
    examples: [{}, { status: 'waiting', limit: 20 }],
    handler: async (input, context) => {
      const db = database(context);
      const at = new Date(now());
      const limit = input.limit ?? 50;
      const params: unknown[] = [context.tenant.accountId];
      const where = ['account_id = $1'];
      const param = (value: unknown): string => {
        params.push(value);
        return `$${params.length}`;
      };
      switch (input.status) {
        case undefined:
          break;
        case 'expired':
          where.push(`status IN ('waiting', 'approved') AND expires_at <= ${param(at)}`);
          break;
        case 'waiting':
        case 'approved':
          where.push(`status = ${param(input.status)} AND expires_at > ${param(at)}`);
          if (input.status === 'waiting') where.push('(sub_account_id IS NULL OR tenancy.sub_account_live(account_id, sub_account_id))');
          break;
        default:
          where.push(`status = ${param(input.status)}`);
      }
      where.push('public.approval_in_reach(named_sub_accounts, filer_reach)');
      if (input.cursor !== undefined) where.push(`id < ${param(input.cursor)}`);
      const { rows } = await db.query<ApprovalRow>(
        `SELECT ${COLUMNS} FROM approvals WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${param(limit + 1)}`,
        params,
      );
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const readers = new Map<string | null, Promise<ApprovalReader>>();
      return {
        approvals: await withSelections(context, await Promise.all(page.map((row) => shown(context, row, at.getTime(), readers)))),
        cursor: rows.length > limit && last ? last.id : null,
      };
    },
  });

  const get = defineTool({
    name: 'approvals.get',
    title: 'Get an approval request',
    description:
      'Gets one approval request by its id. An agent polls the request it got until a person decides, then calls its action again with the approval id.',
    input: z.object({ id: z.uuid().describe('The approval id.') }),
    output: Approval,
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'Reads change nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'approvals', action: 'view' },
    principals: READERS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    includes: [ASKED_LIST],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await findApproval(database(context), context.tenant.accountId, input.id, false);
      if (!row) throw notFound();
      const [approval] = await withSelections(context, [await shown(context, row, now())]);
      if (!approval) throw notFound();
      return approval;
    },
  });

  async function mayTake(context: ToolContext, row: ApprovalRow): Promise<{ reader: ApprovalReader } | { lacks: { module: string; action: string } }> {
    let reader: ApprovalReader | null = null;
    for (const right of [{ module: row.module, action: row.action }, ...row.rights]) {
      const action = ROLE_ACTIONS.find((known) => known === right.action);
      const decision = action === undefined ? null : await checkFor(context, { tool: row.tool, permission: { module: right.module, action }, subAccountId: row.sub_account_id, input: row.input });
      if (decision?.outcome !== 'allow') return { lacks: right };
      reader ??= { principal: context.tenant.principal, visibility: decision.visibility };
    }
    return reader === null ? { lacks: { module: row.module, action: row.action } } : { reader };
  }

  const decide = defineTool({
    name: 'approvals.decide',
    title: 'Approve or reject a request',
    description:
      'Approves or rejects an agent’s request to take one exact action. Only a person decides, and only one whose Role allows that action and who reaches every Sub-account it acts on; no one decides their own request, and a request is decided once: the same decision again changes nothing, another one is refused.',
    input: z.object({
      id: z.uuid().describe('The approval id.'),
      decision: z.enum(['approve', 'reject']).describe('approve lets the agent make exactly this call once; reject refuses it.'),
      reason: z.string().trim().min(1).max(1000).optional().describe('Why, in a few words; the agent sees it.'),
    }),
    output: Approval,
    scope: 'either',
    tables: ['approvals'],
    actionClass: 'irreversible',
    undo: { none: 'A decision is final. A rejected agent can ask again; an approval that is no longer wanted can be left to expire.' },
    caps: {},
    spends: false,
    permission: { module: 'approvals', action: 'edit' },
    principals: ['user'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ id: EXAMPLE_ID, decision: 'approve' }, { id: EXAMPLE_ID, decision: 'reject', reason: 'Not this week.' }],
    handler: async (input, context) => {
      const db = database(context);
      const { tenant } = context;
      const at = now();
      const row = await findApproval(db, tenant.accountId, input.id, true);
      if (!row) throw notFound();
      if (!seesRecordsOf(toApproval(row, at), (await readerIn(context, row.sub_account_id)).visibility)) throw notFound();
      if (context.throughCode !== undefined) throw new ToolError({ code: 'forbidden', message: 'Only a person decides a request, in the app; code an Account added never does.' });
      if (row.principal_kind === tenant.principal.kind && row.principal_id === tenant.principal.id && row.through === null) {
        throw new ToolError({ code: 'forbidden', message: 'No one decides their own request.' });
      }
      const taken = await mayTake(context, row);
      if ('lacks' in taken) {
        throw new ToolError({
          code: 'forbidden',
          message: `Your Role does not allow you to ${rightInWords(taken.lacks.module, taken.lacks.action)} here, so you cannot decide whether an agent may.`,
        });
      }
      if (!(await reachesNamed(db, row))) throw notFound();
      const decider = taken.reader;
      const status = statusOf(row, at);
      if (status === DECISION_WORD[input.decision]) return kept(context, approvalAsSeen(toApproval(row, at), decider));
      if (status !== 'waiting') {
        throw new ToolError({
          code: 'invalid_input',
          message: status === 'expired' ? 'This request expired before anyone decided it. The agent can ask again.' : `This request was already ${status}.`,
          fields: [{ path: 'id', message: status === 'expired' ? 'Expired.' : `Already ${status}.` }],
        });
      }
      const { rows } = await db.query<ApprovalRow>(
        `UPDATE approvals SET status = $3, decided_by = $4, decided_at = $5, decision_reason = $6, version = version + 1
         WHERE account_id = $1 AND id = $2 AND status = 'waiting'
         RETURNING ${COLUMNS}`,
        [row.account_id, row.id, DECISION_WORD[input.decision], tenant.principal.id, new Date(at), input.reason ?? null],
      );
      const after = rows[0];
      if (!after) throw new Error('approvals: the locked request changed under its lock');
      context.activity.change({
        recordKind: APPROVAL_KIND,
        recordId: after.id,
        subAccountId: after.sub_account_id,
        before: asRecord(row),
        after: asRecord(after),
        versionBefore: Number(row.version),
        versionAfter: Number(after.version),
      });
      context.activity.event({
        type: APPROVAL_DECIDED,
        schemaVersion: 1,
        subAccountId: after.sub_account_id,
        recordKind: APPROVAL_KIND,
        recordId: after.id,
        data: { approvalId: after.id, decision: input.decision, tool: after.tool, principalKind: after.principal_kind, principalId: after.principal_id },
      });
      return approvalAsSeen(toApproval(after, at), decider);
    },
  });

  return [list, get, decide];
}
