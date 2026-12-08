// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { newId, type TenantContext } from '@mados/shared';
import { bigWholeNumber, defineTool, hmacIngress, kept, recordUsage, ToolError, wholeNumber, type AnyTool, type PrincipalKind, type ToolContext } from '@mados/tools';
import type pg from 'pg';
import * as z from 'zod';
import { boot, type BootOptions, type Harness, type ToolDeps } from '../src/index.ts';

export interface FixtureFlaws {
  log?: 'same-transaction' | 'separate-transaction';
  tenantFilter?: boolean;
  restoreWorks?: boolean;
  firstSaveLogs?: boolean;
  keepsAll?: boolean;
  record?: 'change' | 'event-only';
  accountOnly?: boolean;
  usageKey?: 'per-purchase' | 'constant';
  nulStripped?: boolean;
  bigPriority?: boolean;
  booleanAsText?: boolean;
  touches?: boolean;
  refusesRepeat?: boolean;
  compound?: boolean;
  accountNotes?: boolean;
  linkedRecords?: boolean;
  removedHostsAnswer?: boolean;
  work?: 'linked' | 'none' | 'unlinked';
  shelfRestore?: 'paused' | 'active' | 'body';
  standingSwept?: boolean;
}

export const FIXTURE_TABLE = 'e2e_fixture_items';

export async function installFixtureTable(migrator: pg.Pool, rls = true): Promise<void> {
  await migrator.query(`CREATE TABLE IF NOT EXISTS ${FIXTURE_TABLE} (
    sub_account_id uuid NOT NULL,
    account_id uuid NOT NULL,
    id uuid NOT NULL,
    body text NOT NULL,
    removed_at timestamptz,
    version bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (sub_account_id, account_id, id),
    FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
  )`);
  await migrator.query(`GRANT SELECT, INSERT, UPDATE ON ${FIXTURE_TABLE} TO mados_app`);
  await migrator.query(`CREATE TABLE IF NOT EXISTS ${NOTES_TABLE} (
    account_id uuid NOT NULL REFERENCES accounts (id),
    id uuid NOT NULL,
    body text NOT NULL,
    PRIMARY KEY (account_id, id)
  )`);
  await migrator.query(`GRANT SELECT, INSERT ON ${NOTES_TABLE} TO mados_app`);
  await migrator.query(`CREATE TABLE IF NOT EXISTS ${LINKS_TABLE} (
    sub_account_id uuid NOT NULL,
    account_id uuid NOT NULL,
    id uuid NOT NULL,
    record_id uuid NOT NULL,
    PRIMARY KEY (sub_account_id, account_id, id),
    FOREIGN KEY (sub_account_id, account_id, record_id) REFERENCES records (sub_account_id, account_id, id)
  )`);
  await migrator.query(`GRANT SELECT, INSERT ON ${LINKS_TABLE} TO mados_app`);
  await migrator.query(`ALTER TABLE ${LINKS_TABLE} ENABLE ROW LEVEL SECURITY`);
  await migrator.query(`ALTER TABLE ${LINKS_TABLE} FORCE ROW LEVEL SECURITY`);
  await migrator.query(`DROP POLICY IF EXISTS migrator_all ON ${LINKS_TABLE}`);
  await migrator.query(`CREATE POLICY migrator_all ON ${LINKS_TABLE} TO mados_migrator USING (true) WITH CHECK (true)`);
  await migrator.query(`DROP POLICY IF EXISTS app_in_scope ON ${LINKS_TABLE}`);
  await migrator.query(`CREATE POLICY app_in_scope ON ${LINKS_TABLE} TO mados_app
    USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
    WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))`);
  await migrator.query(`CREATE TABLE IF NOT EXISTS ${RUNS_TABLE} (
    sub_account_id uuid NOT NULL,
    account_id uuid NOT NULL,
    id uuid NOT NULL,
    body text NOT NULL,
    PRIMARY KEY (sub_account_id, account_id, id),
    FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
  )`);
  await migrator.query(`CREATE TABLE IF NOT EXISTS ${RUN_STEPS_TABLE} (
    sub_account_id uuid NOT NULL,
    account_id uuid NOT NULL,
    id uuid NOT NULL,
    run_id uuid NOT NULL,
    PRIMARY KEY (sub_account_id, account_id, id),
    FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
  )`);
  await migrator.query(`CREATE TABLE IF NOT EXISTS ${STANDS_TABLE} (
    sub_account_id uuid NOT NULL,
    account_id uuid NOT NULL,
    id uuid NOT NULL,
    body text NOT NULL,
    PRIMARY KEY (sub_account_id, account_id, id),
    FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
  )`);
  await migrator.query(`CREATE TABLE IF NOT EXISTS ${SHELF_TABLE} (
    sub_account_id uuid NOT NULL,
    account_id uuid NOT NULL,
    id uuid NOT NULL,
    body text NOT NULL,
    status text NOT NULL DEFAULT 'active',
    paused_reason text,
    removed_at timestamptz,
    version bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (sub_account_id, account_id, id),
    FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
  )`);
  await migrator.query(`CREATE TABLE IF NOT EXISTS ${SETTINGS_TABLE} (
    sub_account_id uuid NOT NULL,
    account_id uuid NOT NULL,
    greeting text NOT NULL,
    loud boolean NOT NULL DEFAULT false,
    PRIMARY KEY (sub_account_id, account_id),
    FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
  )`);
  for (const table of [RUNS_TABLE, RUN_STEPS_TABLE, SHELF_TABLE, STANDS_TABLE, SETTINGS_TABLE]) {
    await migrator.query(`GRANT SELECT, INSERT, UPDATE ON ${table} TO mados_app`);
    await migrator.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
    await migrator.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    await migrator.query(`DROP POLICY IF EXISTS migrator_all ON ${table}`);
    await migrator.query(`CREATE POLICY migrator_all ON ${table} TO mados_migrator USING (true) WITH CHECK (true)`);
    await migrator.query(`DROP POLICY IF EXISTS app_in_scope ON ${table}`);
    await migrator.query(`CREATE POLICY app_in_scope ON ${table} TO mados_app
      USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
      WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))`);
  }
  await migrator.query(`ALTER TABLE ${NOTES_TABLE} ENABLE ROW LEVEL SECURITY`);
  await migrator.query(`ALTER TABLE ${NOTES_TABLE} FORCE ROW LEVEL SECURITY`);
  await migrator.query(`DROP POLICY IF EXISTS migrator_all ON ${NOTES_TABLE}`);
  await migrator.query(`CREATE POLICY migrator_all ON ${NOTES_TABLE} TO mados_migrator USING (true) WITH CHECK (true)`);
  await migrator.query(`DROP POLICY IF EXISTS app_in_account ON ${NOTES_TABLE}`);
  await migrator.query(`CREATE POLICY app_in_account ON ${NOTES_TABLE} TO mados_app
    USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id())`);
  if (!rls) return;
  await migrator.query(`ALTER TABLE ${FIXTURE_TABLE} ENABLE ROW LEVEL SECURITY`);
  await migrator.query(`ALTER TABLE ${FIXTURE_TABLE} FORCE ROW LEVEL SECURITY`);
  await migrator.query(`CREATE POLICY migrator_all ON ${FIXTURE_TABLE} TO mados_migrator USING (true) WITH CHECK (true)`);
  await migrator.query(`CREATE POLICY app_in_scope ON ${FIXTURE_TABLE} TO mados_app
    USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
    WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))`);
}

const NOTES_TABLE = 'e2e_fixture_notes';
const LINKS_TABLE = 'e2e_fixture_links';
const RUNS_TABLE = 'e2e_fixture_runs';
const STANDS_TABLE = 'e2e_fixture_stands';
const RUN_STEPS_TABLE = 'e2e_fixture_run_steps';
const SHELF_TABLE = 'e2e_fixture_shelf';
const SETTINGS_TABLE = 'e2e_fixture_settings';

const Item = z.object({
  id: z.uuid(),
  body: z.string(),
  removedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  version: z.number().int(),
});
type Item = z.infer<typeof Item>;

interface Row {
  id: string;
  body: string;
  removed_at: Date | null;
  created_at: Date;
  version: string;
}

const toItem = (row: Row): Item => ({
  id: row.id,
  body: row.body,
  removedAt: row.removed_at?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
  version: Number(row.version),
});

const PRINCIPALS: readonly PrincipalKind[] = ['user', 'connected-assistant'];
const COMMON = {
  scope: 'sub-account',
  caps: {},
  spends: false,
  principals: PRINCIPALS,
  sensitive: false,
  consent: false,
  exposure: 'all',
  copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
} as const;

const NOT_FOUND = () => new ToolError({ code: 'not_found', message: 'Not found.' });

interface Change {
  id: string;
  before: Item | null;
  after: Item;
}

function callDb(context: ToolContext): pg.ClientBase {
  if (!context.db) throw new Error("the fixture tools need the runtime's database");
  return context.db;
}

export function fixtureTools({ db: tenants, runtime, pools, onAdvance }: ToolDeps, flaws: FixtureFlaws = {}): AnyTool[] {
  const log = flaws.log ?? 'same-transaction';
  const filtered = flaws.tenantFilter ?? true;
  const restoreWorks = flaws.restoreWorks ?? true;
  const eventOnly = flaws.record === 'event-only';

  const where = (tenant: TenantContext, first: number) =>
    flaws.accountOnly
      ? { sql: `account_id = $${first} AND id = $${first + 1}`, params: (id: string) => [tenant.accountId, id] }
      : filtered
        ? { sql: `account_id = $${first} AND sub_account_id = $${first + 1} AND id = $${first + 2}`, params: (id: string) => [tenant.accountId, tenant.subAccountId, id] }
        : { sql: `id = $${first}`, params: (id: string) => [id] };

  async function write(context: ToolContext, change: (tx: pg.ClientBase) => Promise<Change>): Promise<Item> {
    const c =
      log === 'same-transaction' ? await change(callDb(context)) : await tenants.withTenantClient(context.tenant, (own) => change(own));
    if (c.before !== null && isDeepStrictEqual(c.before, c.after)) {
      context.activity.event({ type: 'fixture.item.kept', schemaVersion: 1, data: { id: c.id } });
      return c.after;
    }
    if (eventOnly) {
      context.activity.event({ type: 'fixture.item.changed', schemaVersion: 1, data: { id: c.id } });
      return c.after;
    }
    context.activity.change({
      recordKind: 'fixture-item',
      recordId: c.id,
      before: c.before,
      after: c.after,
      versionBefore: c.before?.version ?? null,
      versionAfter: c.after.version,
    });
    return c.after;
  }

  async function lock(tx: pg.ClientBase, tenant: TenantContext, id: string): Promise<Item> {
    const w = where(tenant, 1);
    const { rows } = await tx.query<Row>(`SELECT * FROM ${FIXTURE_TABLE} WHERE ${w.sql} FOR UPDATE`, w.params(id));
    const row = rows[0];
    if (!row) throw NOT_FOUND();
    return toItem(row);
  }

  async function update(tx: pg.ClientBase, tenant: TenantContext, id: string, removedAt: 'now' | null): Promise<Item> {
    const w = where(tenant, 2);
    const { rows } = await tx.query<Row>(
      `UPDATE ${FIXTURE_TABLE} SET removed_at = CASE WHEN $1::text = 'now' THEN clock_timestamp() ELSE NULL END, version = version + 1
       WHERE ${w.sql} RETURNING *`,
      [removedAt, ...w.params(id)],
    );
    const row = rows[0];
    if (!row) throw NOT_FOUND();
    return toItem(row);
  }

  const IdInput = z.object({ id: z.uuid() });
  const example = [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }];

  const body = flaws.nulStripped ? z.string().trim().min(1).max(200).transform((text) => text.replaceAll('\u0000', '') || 'x') : z.string().trim().min(1).max(200);

  return [
    defineTool({
      ...COMMON,
      name: 'fixture.add',
      title: 'Add an item',
      description: 'Adds an item to the current Sub-account.',
      input: flaws.bigPriority ? z.object({ body, priority: bigWholeNumber() }) : z.object({ body, priority: wholeNumber().optional() }),
      output: Item,
      tables: [FIXTURE_TABLE],
      actionClass: 'reversible',
      undo: { tool: 'fixture.remove' },
      permission: { module: 'fixture', action: 'create' },
      examples: [{ body: 'First item', ...(flaws.bigPriority ? { priority: 1 } : {}) }],
      mcp: { core: true },
      handler: (input, context) =>
        write(context, async (tx) => {
          const { tenant } = context;
          if (input.priority !== undefined) {
            if (input.priority > 2_147_483_647) throw new Error('a priority past the integer range breaks the ordering');
            await tx.query('SELECT $1::int AS priority', [input.priority]);
          }
          const { rows } = await tx.query<Row>(
            `INSERT INTO ${FIXTURE_TABLE} (sub_account_id, account_id, id, body) VALUES ($1, $2, $3, $4) RETURNING *`,
            [tenant.subAccountId, tenant.accountId, newId(), input.body],
          );
          const row = rows[0];
          if (!row) throw new Error('insert returned nothing');
          return { id: row.id, before: null, after: toItem(row) };
        }),
    }),
    defineTool({
      ...COMMON,
      name: 'fixture-charges.buy',
      title: 'Buy an item',
      description: 'Adds an item to the current Sub-account and charges one sms.out for it to the Wallet.',
      input: z.object({ body: z.string().trim().min(1).max(200) }),
      output: Item,
      tables: [FIXTURE_TABLE],
      actionClass: 'irreversible',
      undo: { none: 'A purchase is charged; it is not undone.' },
      spends: { estimate: () => ({ amountMicros: 8_300, currency: 'USD', description: 'One sms.out' }) },
      permission: { module: 'fixture', action: 'create' },
      examples: [{ body: 'Bought item' }],
      handler: async (input, context) => {
        const item = await write(context, async (tx) => {
          const { tenant } = context;
          const { rows } = await tx.query<Row>(
            `INSERT INTO ${FIXTURE_TABLE} (sub_account_id, account_id, id, body) VALUES ($1, $2, $3, $4) RETURNING *`,
            [tenant.subAccountId, tenant.accountId, newId(), input.body],
          );
          const row = rows[0];
          if (!row) throw new Error('insert returned nothing');
          return { id: row.id, before: null, after: toItem(row) };
        });
        recordUsage(context.activity, { key: flaws.usageKey === 'constant' ? 'fixture:purchase' : `fixture:purchase:${item.id}`, item: 'sms.out', quantity: 1 });
        return item;
      },
    }),
    defineTool({
      ...COMMON,
      name: 'fixture.get',
      title: 'Get an item',
      description: 'Gets one item by its id.',
      input: IdInput.extend({
        withBody: flaws.booleanAsText
          ? z
              .union([z.boolean(), z.string()])
              .optional()
              .transform((value) => (value === undefined ? undefined : Boolean(value)))
          : z.boolean().optional(),
      }),
      output: Item,
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      permission: { module: 'fixture', action: 'view' },
      examples: example,
      handler: async (input, context) => {
        const w = where(context.tenant, 1);
        const { rows } = await callDb(context).query<Row>(`SELECT * FROM ${FIXTURE_TABLE} WHERE ${w.sql}`, w.params(input.id));
        const row = rows[0];
        if (!row) throw NOT_FOUND();
        const item = toItem(row);
        return input.withBody === false ? { ...item, body: '' } : item;
      },
    }),
    defineTool({
      ...COMMON,
      name: 'fixture.archive',
      title: 'Archive an item',
      description: 'Moves an item to the trash from inside fixture.add only (nestedIn): called on its own it answers not_found.',
      input: IdInput,
      output: Item,
      tables: [FIXTURE_TABLE],
      actionClass: 'reversible',
      undo: { tool: 'fixture.restore' },
      permission: { module: 'fixture', action: 'delete' },
      examples: example,
      nestedIn: ['fixture.add'],
      handler: (input, context) =>
        write(context, async (tx) => {
          const { tenant } = context;
          const before = await lock(tx, tenant, input.id);
          if (before.removedAt !== null) return { id: before.id, before, after: before };
          return { id: before.id, before, after: await update(tx, tenant, input.id, 'now') };
        }),
    }),
    defineTool({
      ...COMMON,
      name: 'fixture.remove',
      title: 'Remove an item',
      description: 'Moves an item to the trash. An item already there stays as it is, and the call succeeds.',
      input: IdInput,
      output: Item,
      tables: [FIXTURE_TABLE],
      actionClass: 'reversible',
      undo: { tool: 'fixture.restore' },
      permission: { module: 'fixture', action: 'delete' },
      examples: example,
      handler: (input, context) =>
        write(context, async (tx) => {
          const { tenant } = context;
          const before = await lock(tx, tenant, input.id);
          if (before.removedAt !== null && flaws.refusesRepeat) throw new ToolError({ code: 'invalid_input', message: 'The item is already in the trash.' });
          if (before.removedAt !== null && !flaws.touches) return { id: before.id, before, after: before };
          return { id: before.id, before, after: await update(tx, tenant, input.id, 'now') };
        }),
    }),
    defineTool({
      ...COMMON,
      name: 'fixture.restore',
      title: 'Restore an item',
      description: 'Brings an item back from the trash.',
      input: IdInput,
      output: Item,
      tables: [FIXTURE_TABLE],
      actionClass: 'reversible',
      undo: { tool: 'fixture.remove' },
      permission: { module: 'fixture', action: 'delete' },
      examples: example,
      handler: (input, context) =>
        write(context, async (tx) => {
          const { tenant } = context;
          const before = await lock(tx, tenant, input.id);
          if (before.removedAt === null) throw new ToolError({ code: 'invalid_input', message: 'The item is not in the trash.' });
          const after = restoreWorks ? await update(tx, tenant, input.id, null) : await update(tx, tenant, input.id, 'now');
          return { id: before.id, before, after };
        }),
    }),
    defineTool({
      ...COMMON,
      name: 'fixture.purge',
      title: 'Purge an item',
      description: "Empties an item's body for good (a purged item stays as it is, and the call succeeds): an Admin's sensitive action (manage settings, which the built-in User Role lacks) that an agent needs a person to approve.",
      input: IdInput,
      output: Item,
      tables: [FIXTURE_TABLE],
      actionClass: 'irreversible',
      undo: { none: 'Purging is permanent.' },
      permission: { module: 'fixture', action: 'manage-settings' },
      sensitive: { kind: 'permanent' },
      examples: example,
      handler: (input, context) =>
        write(context, async (tx) => {
          const { tenant } = context;
          const before = await lock(tx, tenant, input.id);
          if (before.body === PURGED && flaws.refusesRepeat) throw new ToolError({ code: 'invalid_input', message: 'The item is already purged.' });
          if (before.body === PURGED) return { id: before.id, before, after: before };
          const w = where(tenant, 2);
          const { rows } = await tx.query<Row>(`UPDATE ${FIXTURE_TABLE} SET body = $1, version = version + 1 WHERE ${w.sql} RETURNING *`, [PURGED, ...w.params(input.id)]);
          const row = rows[0];
          if (!row) throw NOT_FOUND();
          return { id: before.id, before, after: toItem(row) };
        }),
    }),
    defineTool({
      ...COMMON,
      scope: 'account',
      principals: ['visitor', 'user'],
      name: 'fixture.page',
      title: "Read a page of the Brand's host",
      description: "A page of the Brand's host itself, public by contract: a visitor with no session reads it on an app host of the Brand, and nowhere else.",
      input: z.object({}),
      output: z.object({ open: z.boolean() }),
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      permission: { module: 'fixture', action: 'view' },
      visitor: { host: true, token: () => null },
      examples: [{}],
      handler: () => Promise.resolve({ open: true }),
    }),
    defineTool({
      ...COMMON,
      principals: ['provider'],
      name: 'fixture.events.receive',
      title: 'Take a signed event',
      description: "Takes a provider's signed event: only through the runtime's receive(), once its signature checks out under a live connection's secret. The harness has no such connection, so every event is refused.",
      input: z.object({ connection: z.string().min(1).max(200), payload: z.string().min(1).max(2000), signature: z.string().min(1).max(200) }),
      output: z.object({ applied: z.boolean() }),
      tables: [FIXTURE_TABLE],
      actionClass: 'irreversible',
      undo: { none: 'A provider event happened outside; it is not taken back.' },
      permission: { module: 'fixture', action: 'create' },
      ingress: hmacIngress<{ connection: string; payload: string; signature: string }, { applied: boolean }>({
        find: () => Promise.resolve(null),
        connection: (input) => ({ provider: 'fixture', ref: input.connection }),
        accepts: (provider) => provider === 'fixture',
        signed: (input) => input.payload,
        signature: (input) => input.signature,
        eventId: (signed) => signed,
      }),
      examples: [{ connection: 'fixture:example', payload: 'evt_1', signature: '00' }],
      handler: () => Promise.resolve({ applied: false }),
    }),
    defineTool({
      ...COMMON,
      name: 'fixture.refuse',
      title: 'Ask for what the product never does',
      description: 'Refuses every call by contract, naming what to do instead: a rule of the product, never a missing right.',
      input: z.object({ note: z.string().max(200).optional() }),
      output: z.object({ done: z.literal(false) }),
      tables: [FIXTURE_TABLE],
      actionClass: 'irreversible',
      undo: { none: 'Nothing is ever done.' },
      permission: { module: 'fixture', action: 'create' },
      refusesByContract: { code: 'forbidden' },
      examples: [{}],
      handler: () => Promise.reject<{ done: false }>(new ToolError({ code: 'forbidden', message: 'This is never done.', next: 'Do the other thing instead.' })),
    }),
    ...runTools(runtime, flaws),
    ...shelfTools(flaws),
    ...settingsTools(flaws),
    ...standsTools(runtime, pools, onAdvance, flaws),
  ];
}

const PURGED = '(purged)';

const RUN_STEP_KIND = 'fixture-run-step';

function standsTools(runtime: ToolDeps['runtime'], pools: ToolDeps['pools'], onAdvance: ToolDeps['onAdvance'], flaws: FixtureFlaws): AnyTool[] {
  const owed: { tenant: TenantContext; entryId: string; line: Parameters<ToolContext['activity']['standing']>[0] }[] = [];
  onAdvance(async () => {
    if (flaws.standingSwept === false) return;
    for (const o of owed.splice(0)) await runtime().logStanding({ tenant: o.tenant, tool: 'fixture-stands.make', entryId: o.entryId, line: o.line });
  });
  const fixedId = (text: string): string => {
    const x = createHash('sha256').update(text).digest('hex');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-4${x.slice(13, 16)}-a${x.slice(17, 20)}-${x.slice(20, 32)}`;
  };
  return [
    defineTool({
      ...COMMON,
      name: 'fixture-stands.make',
      title: 'Make a row that stands',
      description: 'Writes a row outside its transaction that stays whatever the call does, with exactly one Activity log entry.',
      input: z.object({ body: z.string().min(1).max(200) }),
      output: z.object({ id: z.string() }),
      tables: [STANDS_TABLE],
      actionClass: 'irreversible',
      undo: { none: 'What stands stays.' },
      permission: { module: 'fixture', action: 'create' },
      stands: { kind: 'fixture-stand', keeps: [STANDS_TABLE] },
      examples: [{ body: 'Kept whatever happens' }],
      handler: async (input, context) => {
        const { accountId, subAccountId } = context.tenant;
        if (subAccountId === null) throw new ToolError({ code: 'invalid_input', message: 'A row that stands is made in a Sub-account.' });
        const id = fixedId(`fixture-stand:${context.operationId ?? newId()}`);
        const logged = await pools.migrator.query('SELECT 1 FROM activity_log WHERE account_id = $1 AND id = $2', [accountId, id]);
        if (logged.rows.length > 0) return kept(context, { id });
        await context.outside(() =>
          pools.migrator.query(`INSERT INTO ${STANDS_TABLE} (sub_account_id, account_id, id, body) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [subAccountId, accountId, id, input.body]),
        );
        const line = { recordKind: 'fixture-stand', recordId: id, before: null, after: { body: input.body }, versionBefore: null, versionAfter: 1 };
        owed.push({ tenant: context.tenant, entryId: id, line });
        context.activity.standing(line, id);
        return { id };
      },
    }),
  ];
}

function runTools(runtime: ToolDeps['runtime'], flaws: FixtureFlaws): AnyTool[] {
  const work = flaws.work ?? 'linked';
  const Run = z.object({ id: z.uuid(), body: z.string() });
  return [
    defineTool({
      ...COMMON,
      name: 'fixture-runs.start',
      title: 'Start a run',
      description: "Starts a run, whose work is the platform's own job (fixture-runs.step) with an Activity log entry of its own naming the run, beside this call's.",
      input: z.object({ body: z.string().trim().min(1).max(200) }),
      output: Run,
      tables: [RUNS_TABLE],
      actionClass: 'irreversible',
      undo: { none: "What a run's work did is in its own Activity log entries." },
      permission: { module: 'fixture', action: 'create' },
      runsAs: { principal: 'system', through: 'fixture-runs.step', work: 'id', names: { kind: RUN_STEP_KIND, table: RUN_STEPS_TABLE, column: 'run_id' } },
      examples: [{ body: 'First run' }],
      handler: async (input, context) => {
        const id = newId();
        const { accountId, subAccountId } = context.tenant;
        if (work !== 'none') {
          const tenant: TenantContext = { accountId, subAccountId, principal: { kind: 'system', id: 'fixture-runs' }, permissionVersion: 1 };
          await context.outside(() => runtime().run('fixture-runs.step', { runId: work === 'unlinked' ? newId() : id }, { tenant, surface: 'workflow' }), {
            again: { never: "a run's work is the platform's job with an entry of its own, so run again it would work twice" },
          });
        }
        await callDb(context).query(`INSERT INTO ${RUNS_TABLE} (sub_account_id, account_id, id, body) VALUES ($1, $2, $3, $4)`, [subAccountId, accountId, id, input.body]);
        context.activity.change({ recordKind: 'fixture-run', recordId: id, before: null, after: { body: input.body }, versionBefore: null, versionAfter: 1 });
        return { id, body: input.body };
      },
    }),
    defineTool({
      ...COMMON,
      principals: ['system'],
      name: 'fixture-runs.step',
      title: "Take a step of a run's work",
      description: "The platform's own job for a run: records a step of its work, naming the run.",
      input: z.object({ runId: z.uuid() }),
      output: z.object({ id: z.uuid() }),
      tables: [RUN_STEPS_TABLE],
      actionClass: 'irreversible',
      undo: { none: 'A step of work that ran stays.' },
      permission: { module: 'fixture', action: 'create' },
      examples: [{ runId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
      handler: async (input, context) => {
        const id = newId();
        await callDb(context).query(`INSERT INTO ${RUN_STEPS_TABLE} (sub_account_id, account_id, id, run_id) VALUES ($1, $2, $3, $4)`, [
          context.tenant.subAccountId,
          context.tenant.accountId,
          id,
          input.runId,
        ]);
        context.activity.change({ recordKind: RUN_STEP_KIND, recordId: id, before: null, after: { runId: input.runId }, versionBefore: null, versionAfter: 1 });
        return { id };
      },
    }),
  ];
}

const BACK_ON_SHELF = 'Brought back; resume it to use it again.';

function shelfTools(flaws: FixtureFlaws): AnyTool[] {
  const restoreAs = flaws.shelfRestore ?? 'paused';
  const Shelved = z.object({ id: z.uuid(), body: z.string(), status: z.enum(['active', 'paused']), pausedReason: z.string().nullable(), version: z.number().int() });
  type Shelved = z.infer<typeof Shelved>;
  interface ShelfRow {
    id: string;
    body: string;
    status: 'active' | 'paused';
    paused_reason: string | null;
    removed_at: Date | null;
    version: string;
  }
  const toShelved = (row: ShelfRow): Shelved => ({ id: row.id, body: row.body, status: row.status, pausedReason: row.paused_reason, version: Number(row.version) });
  const IdInput = z.object({ id: z.uuid() });
  const example = [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }];
  const KIND = 'fixture-shelf-item';
  async function lockShelved(context: ToolContext, id: string): Promise<ShelfRow> {
    const { rows } = await callDb(context).query<ShelfRow>(`SELECT * FROM ${SHELF_TABLE} WHERE account_id = $1 AND sub_account_id = $2 AND id = $3 FOR UPDATE`, [
      context.tenant.accountId,
      context.tenant.subAccountId,
      id,
    ]);
    const row = rows[0];
    if (!row) throw NOT_FOUND();
    return row;
  }
  async function change(context: ToolContext, before: ShelfRow, set: string, params: readonly unknown[]): Promise<Shelved> {
    const { rows } = await callDb(context).query<ShelfRow>(
      `UPDATE ${SHELF_TABLE} SET ${set}, version = version + 1 WHERE account_id = $1 AND sub_account_id = $2 AND id = $3 RETURNING *`,
      [context.tenant.accountId, context.tenant.subAccountId, before.id, ...params],
    );
    const row = rows[0];
    if (!row) throw NOT_FOUND();
    const seen = (r: ShelfRow) => (r.removed_at === null ? toShelved(r) : null);
    const was = seen(before);
    context.activity.change({ recordKind: KIND, recordId: row.id, before: was, after: seen(row), versionBefore: was === null ? null : Number(before.version), versionAfter: Number(row.version) });
    return toShelved(row);
  }
  return [
    defineTool({
      ...COMMON,
      name: 'fixture-shelf.add',
      title: 'Shelve an item',
      description: 'Puts an active item on the shelf of the current Sub-account.',
      input: z.object({ body: z.string().trim().min(1).max(200) }),
      output: Shelved,
      tables: [SHELF_TABLE],
      actionClass: 'irreversible',
      undo: { none: 'A shelved item is taken off with fixture-shelf.remove.' },
      permission: { module: 'fixture', action: 'create' },
      examples: [{ body: 'First shelved item' }],
      handler: async (input, context) => {
        const { rows } = await callDb(context).query<ShelfRow>(`INSERT INTO ${SHELF_TABLE} (sub_account_id, account_id, id, body) VALUES ($1, $2, $3, $4) RETURNING *`, [
          context.tenant.subAccountId,
          context.tenant.accountId,
          newId(),
          input.body,
        ]);
        const row = rows[0];
        if (!row) throw new Error('insert returned nothing');
        context.activity.change({ recordKind: KIND, recordId: row.id, before: null, after: toShelved(row), versionBefore: null, versionAfter: Number(row.version) });
        return toShelved(row);
      },
    }),
    defineTool({
      ...COMMON,
      name: 'fixture-shelf.place',
      title: 'Place an item on the shelf',
      description: 'Puts an active item on the shelf of the current Sub-account. Undo takes it off; undoing that brings it back paused.',
      input: z.object({ body: z.string().trim().min(1).max(200) }),
      output: Shelved,
      tables: [SHELF_TABLE],
      actionClass: 'reversible',
      undo: { tool: 'fixture-shelf.remove', remadeAs: { status: 'paused', pausedReason: BACK_ON_SHELF } },
      permission: { module: 'fixture', action: 'create' },
      examples: [{ body: 'Placed item' }],
      handler: async (input, context) => {
        const { rows } = await callDb(context).query<ShelfRow>(`INSERT INTO ${SHELF_TABLE} (sub_account_id, account_id, id, body) VALUES ($1, $2, $3, $4) RETURNING *`, [
          context.tenant.subAccountId,
          context.tenant.accountId,
          newId(),
          input.body,
        ]);
        const row = rows[0];
        if (!row) throw new Error('insert returned nothing');
        context.activity.change({ recordKind: KIND, recordId: row.id, before: null, after: toShelved(row), versionBefore: null, versionAfter: Number(row.version) });
        return toShelved(row);
      },
    }),
    defineTool({
      ...COMMON,
      name: 'fixture-shelf.get',
      title: 'Get a shelved item',
      description: 'Gets one item on the shelf by its id; a removed one is not found.',
      input: IdInput,
      output: Shelved,
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      permission: { module: 'fixture', action: 'view' },
      examples: example,
      handler: async (input, context) => {
        const { rows } = await callDb(context).query<ShelfRow>(`SELECT * FROM ${SHELF_TABLE} WHERE account_id = $1 AND sub_account_id = $2 AND id = $3 AND removed_at IS NULL`, [
          context.tenant.accountId,
          context.tenant.subAccountId,
          input.id,
        ]);
        const row = rows[0];
        if (!row) throw NOT_FOUND();
        return toShelved(row);
      },
    }),
    defineTool({
      ...COMMON,
      name: 'fixture-shelf.remove',
      title: 'Take an item off the shelf',
      description: 'Takes an item off the shelf. Undo brings it back paused until someone resumes it; one already off stays as it is.',
      input: IdInput,
      output: Shelved,
      tables: [SHELF_TABLE],
      actionClass: 'reversible',
      undo: { tool: 'fixture-shelf.restore', restoresPaused: { status: 'paused', pausedReason: BACK_ON_SHELF } },
      permission: { module: 'fixture', action: 'delete' },
      examples: example,
      handler: async (input, context) => {
        const before = await lockShelved(context, input.id);
        if (before.removed_at !== null) return kept(context, toShelved(before));
        return change(context, before, 'removed_at = clock_timestamp()', []);
      },
    }),
    defineTool({
      ...COMMON,
      name: 'fixture-shelf.restore',
      title: 'Bring an item back to the shelf',
      description: 'Brings a removed item back, paused, saying why. One on the shelf stays as it is.',
      input: IdInput,
      output: Shelved,
      tables: [SHELF_TABLE],
      actionClass: 'reversible',
      undo: { tool: 'fixture-shelf.remove' },
      permission: { module: 'fixture', action: 'delete' },
      examples: example,
      handler: async (input, context) => {
        const before = await lockShelved(context, input.id);
        if (before.removed_at === null) return kept(context, toShelved(before));
        if (restoreAs === 'active') return change(context, before, 'removed_at = NULL', []);
        const body = restoreAs === 'body' ? `${before.body} (restored)` : before.body;
        return change(context, before, `removed_at = NULL, status = 'paused', paused_reason = $4, body = $5`, [BACK_ON_SHELF, body]);
      },
    }),
  ];
}

function settingsTools(flaws: FixtureFlaws): AnyTool[] {
  const DEFAULTS = { greeting: 'Hello', loud: false };
  const Settings = z.object({ greeting: z.string(), loud: z.boolean() });
  type Settings = z.infer<typeof Settings>;
  const saved = async (context: ToolContext, lock = false): Promise<Settings | null> => {
    const { rows } = await callDb(context).query<Settings>(
      `SELECT greeting, loud FROM ${SETTINGS_TABLE} WHERE account_id = $1 AND sub_account_id = $2${lock ? ' FOR UPDATE' : ''}`,
      [context.tenant.accountId, context.tenant.subAccountId],
    );
    return rows[0] ?? null;
  };
  return [
    defineTool({
      ...COMMON,
      name: 'fixture-settings.get',
      title: 'Read the fixture settings',
      description: "Reads the Sub-account's fixture settings: its greeting, Hello while none is saved.",
      input: z.object({}),
      output: Settings,
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      permission: { module: 'fixture', action: 'view' },
      examples: [{}],
      handler: async (_input, context) => (await saved(context)) ?? DEFAULTS,
    }),
    defineTool({
      ...COMMON,
      name: 'fixture-settings.update',
      title: 'Change the fixture settings',
      description: "Saves the Sub-account's fixture greeting; asked for the one that already holds, it is kept.",
      input: z.object({ greeting: z.string().trim().min(1).max(200), loud: z.boolean().optional() }),
      output: Settings,
      tables: [SETTINGS_TABLE],
      actionClass: 'irreversible',
      undo: { none: 'A greeting is changed again with fixture-settings.update.' },
      permission: { module: 'fixture', action: 'edit' },
      examples: [{ greeting: 'Good morning' }],
      handler: async (input, context) => {
        const before = await saved(context, true);
        const holds = before ?? DEFAULTS;
        const after = { greeting: input.greeting, loud: input.loud ?? holds.loud };
        const same = after.greeting === holds.greeting && after.loud === holds.loud;
        if (flaws.keepsAll === true || (same && !(flaws.firstSaveLogs === true && before === null))) {
          context.activity.keep();
          return holds;
        }
        await callDb(context).query(
          `INSERT INTO ${SETTINGS_TABLE} (sub_account_id, account_id, greeting, loud) VALUES ($1, $2, $3, $4)
             ON CONFLICT (sub_account_id, account_id) DO UPDATE SET greeting = EXCLUDED.greeting, loud = EXCLUDED.loud`,
          [context.tenant.subAccountId, context.tenant.accountId, after.greeting, after.loud],
        );
        context.activity.change({
          recordKind: 'fixture-settings',
          recordId: context.tenant.subAccountId ?? context.tenant.accountId,
          before,
          after,
          versionBefore: null,
          versionAfter: 1,
        });
        return after;
      },
    }),
  ];
}

function flawTools(flaws: FixtureFlaws): AnyTool[] {
  const tools: AnyTool[] = [];
  const example = [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }];
  if (flaws.compound) {
    tools.push(
      defineTool({
        ...COMMON,
        name: 'fixture.empty',
        title: 'Empty an item',
        description: "Moves an item to the trash itself, taking fixture.remove's action, which it declares.",
        input: z.object({ id: z.uuid() }),
        output: z.object({ id: z.uuid() }),
        tables: [FIXTURE_TABLE],
        actionClass: 'irreversible',
        undo: { none: 'Emptying is permanent.' },
        permission: { module: 'fixture', action: 'view' },
        examples: example,
        performs: (input) => [{ tool: 'fixture.remove', input: { id: input.id } }],
        handler: async (input, context) => {
          const { rows } = await callDb(context).query<{ id: string }>(
            `UPDATE ${FIXTURE_TABLE} SET removed_at = clock_timestamp(), version = version + 1
             WHERE account_id = $1 AND sub_account_id = $2 AND id = $3 AND removed_at IS NULL RETURNING id`,
            [context.tenant.accountId, context.tenant.subAccountId, input.id],
          );
          if (!rows[0]) throw NOT_FOUND();
          context.activity.event({ type: 'fixture.item.emptied', schemaVersion: 1, data: { id: input.id } });
          return { id: input.id };
        },
      }),
    );
  }
  if (flaws.linkedRecords) {
    const Link = z.object({ id: z.uuid(), recordId: z.uuid() });
    tools.push(
      defineTool({
        ...COMMON,
        name: 'fixture.links.add',
        title: 'Add a linked item',
        description: 'Makes a Contact no one is given and an item linked to it.',
        input: z.object({}),
        output: Link,
        tables: [LINKS_TABLE, 'records'],
        actionClass: 'irreversible',
        undo: { none: 'Linked items stay.' },
        permission: { module: 'fixture', action: 'create' },
        examples: [{}],
        handler: async (_input, context) => {
          const db = callDb(context);
          const { accountId, subAccountId } = context.tenant;
          const recordId = newId();
          const id = newId();
          await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [subAccountId, accountId, recordId]);
          await db.query(`INSERT INTO ${LINKS_TABLE} (sub_account_id, account_id, id, record_id) VALUES ($1, $2, $3, $4)`, [subAccountId, accountId, id, recordId]);
          context.activity.change({ recordKind: 'fixture-link', recordId: id, before: null, after: { recordId }, versionBefore: null, versionAfter: 1 });
          return { id, recordId };
        },
      }),
      defineTool({
        ...COMMON,
        name: 'fixture.links.get',
        title: 'Read a linked item',
        description: 'Reads a linked item by its id, with its Record.',
        input: z.object({ id: z.uuid() }),
        output: Link,
        tables: [],
        actionClass: 'read',
        undo: { none: 'Reads change nothing.' },
        permission: { module: 'fixture', action: 'view' },
        examples: example,
        handler: async (input, context) => {
          const { rows } = await callDb(context).query<{ id: string; record_id: string }>(
            `SELECT id, record_id FROM ${LINKS_TABLE} WHERE account_id = $1 AND sub_account_id = $2 AND id = $3`,
            [context.tenant.accountId, context.tenant.subAccountId, input.id],
          );
          const row = rows[0];
          if (!row) throw NOT_FOUND();
          return { id: row.id, recordId: row.record_id };
        },
      }),
    );
  }
  if (flaws.accountNotes) {
    const Note = z.object({ id: z.uuid(), body: z.string() });
    tools.push(
      defineTool({
        ...COMMON,
        scope: 'account',
        name: 'fixture.notes.create',
        title: 'Add an Account note',
        description: 'Adds a note to the Account.',
        input: z.object({ body: z.string().trim().min(1).max(200) }),
        output: Note,
        tables: [NOTES_TABLE],
        actionClass: 'irreversible',
        undo: { none: 'Notes stay.' },
        permission: { module: 'fixture', action: 'create' },
        examples: [{ body: 'A note' }],
        handler: async (input, context) => {
          const id = newId();
          await callDb(context).query(`INSERT INTO ${NOTES_TABLE} (account_id, id, body) VALUES ($1, $2, $3)`, [context.tenant.accountId, id, input.body]);
          context.activity.change({ recordKind: 'fixture-note', recordId: id, before: null, after: { body: input.body }, versionBefore: null, versionAfter: 1 });
          return { id, body: input.body };
        },
      }),
      defineTool({
        ...COMMON,
        scope: 'either',
        name: 'fixture.notes.get',
        title: 'Read an Account note',
        description: 'Reads an Account note by its id.',
        input: z.object({ id: z.uuid() }),
        output: Note,
        tables: [],
        actionClass: 'read',
        undo: { none: 'Reads change nothing.' },
        permission: { module: 'fixture', action: 'view' },
        examples: example,
        handler: async (input, context) => {
          const { rows } = await callDb(context).query<{ id: string; body: string }>(`SELECT id, body FROM ${NOTES_TABLE} WHERE account_id = $1 AND id = $2`, [
            context.tenant.accountId,
            input.id,
          ]);
          const row = rows[0];
          if (!row) throw NOT_FOUND();
          return { id: row.id, body: row.body };
        },
      }),
    );
  }
  return tools;
}

export async function bootWithFixture(flaws: FixtureFlaws = {}, options: Omit<BootOptions, 'tools'> = {}): Promise<Harness> {
  const h = await boot({ ...options, tools: (deps) => [...fixtureTools(deps, flaws), ...flawTools(flaws)] });
  try {
    await installFixtureTable(h.pools.migrator, (flaws.tenantFilter ?? true) && flaws.accountOnly !== true);
    if (flaws.removedHostsAnswer) {
      await h.pools.migrator.query(`CREATE OR REPLACE FUNCTION identity.host_brand(p_host text)
        RETURNS TABLE (account_id uuid, brand_id uuid, kind text, sub_account_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
        AS $$ SELECT h.account_id, h.brand_id, h.kind, h.sub_account_id FROM identity.hosts h WHERE h.host = p_host ORDER BY h.removed_at DESC NULLS FIRST LIMIT 1 $$`);
    }
  } catch (error) {
    await h.close();
    throw error;
  }
  return h;
}
