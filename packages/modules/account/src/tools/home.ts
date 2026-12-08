// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, dbOf, derivedId, forbidden, invalid, json, kept, notFound, one, rows, type RecordUndoTarget } from '@mados/record-core';
import { rightInWords, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Id, LocalDate, Money, accountTool } from '../shapes.ts';
import { allClients, actingUser, attentionByClient, isOwner, mayDo } from '../store.ts';

export const CHECKLIST_KIND = 'onboarding-checklist';
export const SKIP_KIND = 'onboarding-skip';

const Figures = z.object({ newContacts: z.number().int(), bookedAppointments: z.number().int(), wonRevenue: z.array(Money) });

function thisMonth(now: Date): { from: string; to: string } {
  const to = now.toISOString().slice(0, 10);
  return { from: `${to.slice(0, 8)}01`, to };
}

type Amount = z.output<typeof Money>;
type HomeFigures = { newContacts: number; bookedAppointments: number; wonRevenue: Amount[] };

const HOME_METRICS = { newContacts: 'contacts.new', bookedAppointments: 'calendars.bookings', wonRevenue: 'opportunities.won-revenue' } as const;

interface MetricRow {
  key: Record<string, string | null>;
  value: number | null;
  byCurrency: Amount[];
}

async function figuresByClient(context: ToolContext, metric: string, clientIds: readonly string[], from: string, to: string): Promise<Map<string, MetricRow>> {
  const out = new Map<string, MetricRow>();
  if (clientIds.length === 0) return out;
  const after = new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000).toISOString();
  const answer = await context.tools.call('metrics.query', {
    metric,
    period: { from: `${from}T00:00:00.000Z`, to: after },
    timeZone: 'UTC',
    breakdowns: ['clientId'],
    clientIds: [...clientIds],
  });
  if (!answer.ok) return out;
  for (const row of (answer.data as { rows?: MetricRow[] }).rows ?? []) {
    const id = row.key['clientId'];
    if (id) out.set(id, row);
  }
  return out;
}

function sumMoney(lists: readonly (readonly Amount[])[]): Amount[] {
  const by = new Map<string, bigint>();
  for (const list of lists) for (const m of list) by.set(m.currency, (by.get(m.currency) ?? 0n) + BigInt(m.amountMicros));
  return [...by].map(([currency, amount]) => ({ amountMicros: Number(amount), currency })).sort((a, b) => a.currency.localeCompare(b.currency));
}

const SETUP: Readonly<Record<string, { tool: string; input: Record<string, unknown>; list: string; counts?: (item: Record<string, unknown>) => boolean }>> = {
  calendar: { tool: 'calendars.list', input: {}, list: 'calendars' },
  'phone-number': { tool: 'phone-numbers.list', input: {}, list: 'numbers' },
  contacts: { tool: 'contacts.imports.list', input: { status: 'finished' }, list: 'imports', counts: (item) => item['undone'] !== true },
};

async function setupExists(context: ToolContext, db: ClientBase, kind: string | null): Promise<boolean> {
  if (kind === null) return false;
  if (kind === 'logo') {
    return (await one(db, 'SELECT 1 FROM client_settings WHERE account_id = tenancy.account_id() AND sub_account_id = $1 AND logo_file_id IS NOT NULL', [context.tenant.subAccountId])) !== undefined;
  }
  const setup = SETUP[kind];
  if (!setup) return false;
  const listed = await context.tools.call(setup.tool, setup.input);
  if (!listed.ok) return false;
  const items = (listed.data as Record<string, unknown>)[setup.list];
  const counts = setup.counts ?? (() => true);
  return Array.isArray(items) && items.some((item) => typeof item === 'object' && item !== null && counts(item as Record<string, unknown>));
}

interface Step {
  id: string;
  title: string;
  kind: string | null;
}

interface ChecklistState {
  brandId: string;
  on: boolean;
  steps: Step[];
}

const DEFAULT_STEPS: readonly { title: string; kind: string | null }[] = [
  { title: 'Add your logo', kind: 'logo' },
  { title: 'Set up a calendar', kind: 'calendar' },
  { title: 'Import your Contacts', kind: 'contacts' },
];

const checklistId = (accountId: string, brandId: string) => derivedId('onboarding-checklist', accountId, brandId);

async function loadChecklist(db: ClientBase, accountId: string, brandId: string, lock = false): Promise<ChecklistState & { id: string; version: number; stored: boolean }> {
  if (!(await one(db, 'SELECT 1 FROM brands WHERE account_id = tenancy.account_id() AND id = $1', [brandId]))) throw notFound();
  const row = await one<{ id: string; is_on: boolean; steps: Step[]; version: string }>(
    db,
    `SELECT id, is_on, steps, version::text AS version FROM onboarding_checklists WHERE account_id = tenancy.account_id() AND brand_id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [brandId],
  );
  const id = checklistId(accountId, brandId);
  if (!row) return { id, brandId, on: true, steps: DEFAULT_STEPS.map((s, i) => ({ id: derivedId('onboarding-step', id, String(i)), ...s })), version: 0, stored: false };
  return { id: row.id, brandId, on: row.is_on, steps: row.steps, version: Number(row.version), stored: true };
}

async function writeChecklist(db: ClientBase, id: string, s: ChecklistState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO onboarding_checklists (account_id, id, brand_id, is_on, steps) VALUES (tenancy.account_id(), $1, $2, $3, $4)
     ON CONFLICT (account_id, id) DO UPDATE SET is_on = EXCLUDED.is_on, steps = EXCLUDED.steps, version = onboarding_checklists.version + 1
     RETURNING version::text AS version`,
    [id, s.brandId, s.on, JSON.stringify(s.steps)],
  );
  return Number(row?.version ?? 1);
}

export const checklistUndoTarget: RecordUndoTarget = {
  account: { module: 'clients', action: 'manage-settings' },
  async lockVersion(db, _place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM onboarding_checklists WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, _place, id, state) {
    if (state === null) {
      const row = await one<{ brand_id: string }>(db, 'SELECT brand_id FROM onboarding_checklists WHERE account_id = tenancy.account_id() AND id = $1', [id]);
      const steps = DEFAULT_STEPS.map((s, i) => ({ id: derivedId('onboarding-step', id, String(i)), ...s }));
      return { version: await writeChecklist(db, id, { brandId: row?.brand_id ?? '', on: true, steps }) };
    }
    return { version: await writeChecklist(db, id, state as ChecklistState) };
  },
};

interface SkipState {
  userId: string;
  skipped: boolean;
}

export const skipUndoTarget: RecordUndoTarget = {
  account: { module: 'clients', action: 'view' },
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM checklist_progress WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 FOR UPDATE', [
      place.subAccountId,
      id,
    ]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const skipped = state === null ? false : (state as SkipState).skipped;
    const row = await one<{ version: string }>(
      db,
      'UPDATE checklist_progress SET skipped = $3, version = version + 1 WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 RETURNING version::text AS version',
      [place.subAccountId, id, skipped],
    );
    return { version: Number(row?.version ?? 0) };
  },
};

async function skippedBy(db: ClientBase, subAccountId: string, userId: string | null): Promise<{ id: string; skipped: boolean; version: number } | null> {
  if (userId === null) return null;
  const row = await one<{ id: string; skipped: boolean; version: string }>(
    db,
    'SELECT id, skipped, version::text AS version FROM checklist_progress WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND user_id = $2 AND step_id IS NULL',
    [subAccountId, userId],
  );
  return row ? { id: row.id, skipped: row.skipped, version: Number(row.version) } : null;
}

async function checklistOut(db: ClientBase, context: ToolContext, list: ChecklistState): Promise<z.output<typeof Checklist>> {
  const sub = context.tenant.subAccountId;
  const progress = sub === null ? [] : await rows<{ step_id: string; done: boolean; skipped: boolean }>(
    db,
    'SELECT step_id, done, skipped FROM checklist_progress WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND step_id IS NOT NULL',
    [sub],
  );
  const skip = sub === null ? null : await skippedBy(db, sub, actingUser(context.tenant));
  const steps = [];
  for (const s of list.steps) {
    const p = progress.find((x) => x.step_id === s.id);
    const done = (p?.done ?? false) || (sub !== null && list.on && (await setupExists(context, db, s.kind)));
    steps.push({ id: s.id, title: s.title, kind: s.kind, done, skipped: p?.skipped ?? false });
  }
  return { brandId: list.brandId, on: list.on, steps, visible: list.on && !(skip?.skipped ?? false) };
}

const Checklist = z.object({
  brandId: Id,
  on: z.boolean(),
  steps: z.array(z.object({ id: Id, title: z.string(), kind: z.string().nullable(), done: z.boolean(), skipped: z.boolean() })),
  visible: z.boolean(),
});

async function sessionBrand(db: ClientBase, context: ToolContext): Promise<string> {
  const row = await one<{ brand_id: string }>(db, 'SELECT brand_id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = $1', [context.tenant.subAccountId]);
  if (!row) throw notFound();
  return row.brand_id;
}

export function homeTools(): AnyTool[] {
  const home = accountTool({
    name: 'account.home.get',
    title: "Read the Account's home page",
    description:
      "Every Sub-account in reach at a glance: its count of Needs-attention items and its own figures for the period (new Contacts, booked appointments, won revenue per currency, never converted), and their sum. No health score, no badge, no promotion. Absent dates: this month so far.",
    input: z.object({ from: LocalDate.optional(), to: LocalDate.optional() }),
    output: z.object({ canOpenOperatingBusiness: z.literal(true).optional(), clients: z.array(z.object({ subAccountId: Id, name: z.string(), operatingBusiness: z.literal(true).optional(), needsAttention: z.number().int(), figures: Figures })), totals: Figures }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'view' },
    examples: [{}, { from: '2026-10-01', to: '2026-10-31' }],
    handler: async (input, context) => {
      const month = thisMonth(new Date(context.now()));
      const from = input.from ?? (input.to !== undefined && input.to < month.from ? `${input.to.slice(0, 8)}01` : month.from);
      const to = input.to ?? month.to;
      if (to < from) throw invalid('to', `The range ${from} to ${to} ends before it starts.`);
      const db = dbOf(context);
      const clients = (await allClients(db, 'name')).filter((c) => c.deletedAt === null);
      const ids = clients.map((c) => c.id);
      const attention = await attentionByClient(context);
      const newContacts = await figuresByClient(context, HOME_METRICS.newContacts, ids, from, to);
      const booked = await figuresByClient(context, HOME_METRICS.bookedAppointments, ids, from, to);
      const won = await figuresByClient(context, HOME_METRICS.wonRevenue, ids, from, to);
      const out = clients.map((c) => {
        const figures: HomeFigures = {
          newContacts: newContacts.get(c.id)?.value ?? 0,
          bookedAppointments: booked.get(c.id)?.value ?? 0,
          wonRevenue: sumMoney([(won.get(c.id)?.byCurrency ?? []).filter((m) => m.amountMicros !== 0)]),
        };
        return { subAccountId: c.id, name: c.name, ...(c.operatingBusiness ? { operatingBusiness: true as const } : {}), needsAttention: attention.get(c.id) ?? 0, figures };
      });
      const totals: HomeFigures = {
        newContacts: out.reduce((n, c) => n + c.figures.newContacts, 0),
        bookedAppointments: out.reduce((n, c) => n + c.figures.bookedAppointments, 0),
        wonRevenue: sumMoney(out.map((c) => c.figures.wonRevenue)),
      };
      const eligible = context.tenant.subAccountId === null && clients.length === 0 && await isOwner(db, context.tenant) && (await one<{ eligible: boolean }>(db,
        'SELECT account_free_client_reserved() AND held = 0 AS eligible FROM tenancy.sub_account_counts()'))?.eligible;
      return { clients: out, totals, ...(eligible ? { canOpenOperatingBusiness: true as const } : {}) };
    },
  });

  const get = accountTool({
    name: 'onboarding-checklists.get',
    title: "Read a Brand's onboarding checklist",
    description: "At Account scope, a Brand's checklist. From a Sub-account session with no brandId, that Sub-account's, as the caller sees it: each step done or skipped, and whether it shows on their home page.",
    input: z.object({ brandId: Id.optional() }),
    output: Checklist,
    scope: 'either',
    principals: PRINCIPALS,
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'view' },
    examples: [{ brandId: EXAMPLE_ID }, {}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const brandId = input.brandId ?? (context.tenant.subAccountId === null ? null : await sessionBrand(db, context));
      if (brandId === null) throw invalid('brandId', 'Name the Brand whose checklist to read.');
      const list = await loadChecklist(db, context.tenant.accountId, brandId);
      return checklistOut(db, context, list);
    },
  });

  const update = accountTool({
    name: 'onboarding-checklists.update',
    title: "Change a Brand's onboarding checklist",
    description:
      "At Account scope, changes a Brand's checklist (needs manage-settings in Sub-accounts): on or off, and its steps in order (a step without id is new). From a Sub-account session, skip hides the whole checklist for the caller only; every module stays usable.",
    input: z.object({
      brandId: Id.optional(),
      on: z.boolean().optional(),
      steps: z.array(z.object({ id: Id.optional(), title: z.string(), kind: z.string().optional() })).optional(),
      skip: z.boolean().optional(),
    }),
    output: Checklist,
    scope: 'either',
    principals: PRINCIPALS,
    tables: ['onboarding_checklists', 'checklist_progress'],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'view' },
    examples: [{ skip: true }, { skip: false }, { brandId: EXAMPLE_ID, on: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const sub = context.tenant.subAccountId;
      if (input.skip !== undefined) {
        if (sub === null) throw invalid('skip', 'Skipping hides the checklist for you in one Sub-account; open it from that Sub-account.');
        if (input.on !== undefined || input.steps !== undefined) throw invalid('skip', 'Skip the checklist on its own, without changing it.');
        const userId = actingUser(context.tenant);
        if (userId === null) throw forbidden('Only a User skips their own checklist.');
        const now = await skippedBy(db, sub, userId);
        if ((now?.skipped ?? false) === input.skip) return kept(context, await checklistOut(db, context, await loadChecklist(db, context.tenant.accountId, await sessionBrand(db, context))));
        const id = now?.id ?? derivedId('onboarding-skip', sub, userId);
        const row = await one<{ version: string }>(
          db,
          `INSERT INTO checklist_progress (sub_account_id, account_id, id, user_id, skipped) VALUES ($1, tenancy.account_id(), $2, $3, $4)
           ON CONFLICT (sub_account_id, account_id, id) DO UPDATE SET skipped = EXCLUDED.skipped, version = checklist_progress.version + 1
           RETURNING version::text AS version`,
          [sub, id, userId, input.skip],
        );
        context.activity.change({
          recordKind: SKIP_KIND,
          recordId: id,
          before: now ? json({ userId, skipped: now.skipped }) : null,
          after: json({ userId, skipped: input.skip }),
          versionBefore: now?.version ?? null,
          versionAfter: Number(row?.version ?? 1),
        });
        return checklistOut(db, context, await loadChecklist(db, context.tenant.accountId, await sessionBrand(db, context)));
      }
      if (sub !== null) throw forbidden("A Brand's checklist is changed by the Account, not from a Sub-account.");
      if (!(await mayDo(context, db, 'clients', 'manage-settings'))) throw forbidden(`Your Role does not allow you to ${rightInWords('clients', 'manage-settings')}, which changing a Brand's checklist needs.`);
      if (input.brandId === undefined) throw invalid('brandId', 'Name the Brand whose checklist to change.');
      const before = await loadChecklist(db, context.tenant.accountId, input.brandId, true);
      let steps = before.steps;
      if (input.steps !== undefined) {
        steps = input.steps.map((s, n) => {
          const title = s.title.trim();
          if (title === '') throw invalid(`steps.${n}.title`, 'A step needs a title.');
          const known = s.id === undefined ? undefined : before.steps.find((x) => x.id === s.id);
          if (s.id !== undefined && !known) throw invalid(`steps.${n}.id`, 'That step is not on this checklist; leave the id out for a new step.');
          return { id: s.id ?? derivedId('onboarding-step', before.id, context.operationId ?? '', String(n), title), title, kind: s.kind ?? null };
        });
      }
      const next: ChecklistState = { brandId: input.brandId, on: input.on ?? before.on, steps };
      const was: ChecklistState = { brandId: before.brandId, on: before.on, steps: before.steps };
      if (JSON.stringify(was) === JSON.stringify(next)) return kept(context, await checklistOut(db, context, was));
      const version = await writeChecklist(db, before.id, next);
      context.activity.change({
        recordKind: CHECKLIST_KIND,
        recordId: before.id,
        subAccountId: null,
        before: before.stored ? json(was) : null,
        after: json(next),
        versionBefore: before.stored ? before.version : null,
        versionAfter: version,
      });
      return checklistOut(db, context, next);
    },
  });

  return [home, get, update];
}
