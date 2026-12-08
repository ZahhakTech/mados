// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { download, phone } from './attack-contacts.ts';
import {
  OWNER,
  asAssigned,
  code,
  contact,
  email,
  fresh,
  getOpportunity,
  ok,
  openOf,
  opportunity,
  pipeline,
  rest,
  said,
  stage,
  undo,
  userId,
  type ContactOut,
  type OpportunityOut,
  type PipelineOut,
} from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole, b64, bootRecords, entryOf, loggedBy, serverAhead, type RoleSpec } from './attack-records.ts';
import { company } from './attack-companies.ts';
import { waitingBehind } from './attack-send-hold.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h);
const kim = () => rest(h, 'Kim');
const cli = () => h.as(OWNER, { subAccount: 'Acme' }).driver('cli');
const mcp = () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const DEALS: RoleSpec = { rights: { opportunities: STAFF_ACTIONS, contacts: STAFF_ACTIONS } };

const STANDARD = ['name', 'pipelineId', 'stageId', 'status', 'lostReason', 'value', 'currency', 'expectedCloseDate', 'closedOn', 'source', 'contactId', 'companyId', 'ownerId', 'followerIds', 'tags', 'createdAt', 'stageEnteredAt', 'statusChangedAt', 'updatedAt'] as const;

interface ImportResult {
  row: number;
  outcome: 'added' | 'updated' | 'rejected';
  opportunityId: string | null;
  contactId: string | null;
  reason: string | null;
}

interface ImportJob {
  id: string;
  status: string;
  rows: number;
  added: number;
  updated: number;
  rejected: number;
  contactsAdded: number;
  rejectedFileId: string | null;
  results?: ImportResult[];
}

interface ExportJob {
  id: string;
  status: string;
  count: number;
  fileId: string | null;
}

interface Board {
  opportunities: (OpportunityOut & { fields: Record<string, unknown> })[];
  count: number;
  stages?: { stageId: string; count: number; total?: { amountMicros: number; currency: string } }[];
}

function csv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map((cell) => (/[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join(',')).join('\r\n') + '\r\n';
}

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? '';
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell.replace(/\r$/, ''));
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => v !== ''));
}

function csvObjects(text: string): Record<string, string>[] {
  const [header, ...rows] = csvRows(text);
  return rows.map((r) => Object.fromEntries((header ?? []).map((column, i) => [column, r[i] ?? ''])));
}

const startInput = (p: { id: string }, text: string, mapping: Record<string, string | null>, fileName = 'deals.csv') => ({
  fileName,
  contentBase64: b64(text),
  pipelineId: p.id,
  mapping,
});

async function imported(d: Driver, p: { id: string }, text: string, mapping: Record<string, string | null>, fileName = 'deals.csv'): Promise<ImportJob> {
  const started = ok<ImportJob>(await d.call('opportunities.import.start', startInput(p, text, mapping, fileName)), `importing ${fileName} over ${d.surface}`);
  return finished(d, started.id);
}

async function finished(d: Driver, id: string, ms = 10 * 60_000): Promise<ImportJob> {
  const until = Date.now() + ms;
  for (;;) {
    const job = ok<ImportJob>(await d.call('opportunities.import.get', { id, results: true }), 'reading the import');
    if (job.status === 'finished') return job;
    if (Date.now() > until) throw new Error(`the import is still ${job.status}`);
    await sleep(250);
  }
}

it('reserves a later CSV row’s email before an earlier row waits on its existing Contact', async () => {
  const p = await pipeline(h);
  const first = email('firstdeal');
  const later = email('laterdeal');
  const existing = await contact(h, { email: first });
  const previous = ok<{ duplicates: string }>(await owner().call('contacts.settings.get', {}), 'reading the duplicate rule');
  const held = await h.pools.admin.connect();
  try {
    ok(await owner().call('contacts.settings.update', { duplicates: 'not-allowed' }), 'requiring unique email addresses');
    await held.query('BEGIN');
    await held.query('SELECT id FROM records WHERE id = $1 FOR UPDATE', [existing.id]);
    const pid = (await held.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
    if (pid === undefined) throw new Error('Missing fixture session');
    const text = csv([['name', 'email'], ['First visit', first], ['Return visit', later]]);
    const job = imported(owner(), p, text, { name: 'name', email: 'email' });
    const waitFor = async (count: number) => {
      const until = Date.now() + 20_000;
      while (await waitingBehind(h, pid) < count) {
        if (Date.now() >= until) throw new Error(`Expected ${count} waiting operations`);
        await sleep(50);
      }
    };
    await waitFor(1);
    const probe = await h.pools.admin.query<{ available: boolean }>(
      `SELECT pg_try_advisory_xact_lock_shared(hashtextextended('contact-values:' || $1::text, 0))
         AND pg_try_advisory_xact_lock(hashtextextended('contact-value:' || $1::text || ':email:' || $2::text, 0)) AS available`,
      [h.world.subAccount('Acme').id, later],
    );
    const edit = owner().call('contacts.update', { id: existing.id, emails: [{ value: first, primary: true }, { value: later }] });
    await waitFor(2);
    await held.query('COMMIT');
    const [done, edited] = await Promise.all([job, edit]);
    expect(probe.rows[0]?.available, 'the later email is reserved before the first Contact').toBe(false);
    expect(done.results?.map((row) => row.outcome)).toEqual(['added', 'added']);
    expect(rowOf(done, 1).contactId).toBe(existing.id);
    expect(rowOf(done, 2).contactId).not.toBe(existing.id);
    expect(edited.ok).toBe(false);
    const holder = ok<ContactOut>(await owner().call('contacts.get', { id: rowOf(done, 2).contactId }), 'the later Contact');
    expect(holder.email).toBe(later);
  } finally {
    await held.query('ROLLBACK');
    held.release();
    ok(await owner().call('contacts.settings.update', { duplicates: previous.duplicates }), 'restoring the duplicate rule');
  }
}, 3 * 60_000);

function rowOf(job: ImportJob, n: number): ImportResult {
  const found = (job.results ?? []).find((r) => r.row === n);
  if (!found) throw new Error(`no result for row ${n}: ${JSON.stringify(job.results)}`);
  return found;
}

function dealOf(job: ImportJob, n: number): string {
  const id = rowOf(job, n).opportunityId;
  if (id === null) throw new Error(`row ${n} added no Opportunity: ${JSON.stringify(rowOf(job, n))}`);
  return id;
}

async function liveIn(pipelineId: string): Promise<{ id: string; name: string; stage_id: string; status: string; amount: string; contact_id: string | null }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; name: string; stage_id: string; status: string; amount: string; contact_id: string | null }>(
    `SELECT o.id, o.name, o.stage_id, o.status, o.amount_micros::text AS amount, o.contact_id
     FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id
     WHERE o.pipeline_id = $1 AND r.deleted_at IS NULL ORDER BY o.name, o.id`,
    [pipelineId],
  );
  return rows;
}

async function holders(value: string): Promise<{ id: string; sub_account_id: string; deleted: boolean }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; sub_account_id: string; deleted: boolean }>(
    `SELECT c.id, c.sub_account_id, r.deleted_at IS NOT NULL AS deleted FROM contacts c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.id = c.id
     WHERE c.emails @> $1::jsonb ORDER BY c.id`,
    [JSON.stringify([{ value }])],
  );
  return rows;
}

async function dealsOfContact(contactId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM opportunities WHERE contact_id = $1', [contactId]);
  return Number(rows[0]?.n ?? 0);
}

async function dealField(name: string, d: Driver = owner()): Promise<{ id: string; key: string }> {
  return ok(await d.call('custom-fields.create', { kind: 'opportunity', name, type: 'text' }), `adding the field ${name}`);
}

async function freshPlace(name: string, currency = 'USD', country = 'US', timeZone = 'America/New_York'): Promise<{ id: string; d: Driver }> {
  const made = ok<{ id: string }>(await rest(h, OWNER, null).call('clients.create', { name: fresh(name), timeZone, country, currency }), `adding the Sub-account ${name}`);
  const d = (await h.signedIn(h.world.user(OWNER).email, { subAccountId: made.id })).driver('rest');
  return { id: made.id, d };
}

async function placePipeline(d: Driver, stages: string[] = ['New', 'Proposal', 'Won'], name = fresh('Sales')): Promise<PipelineOut> {
  return ok<PipelineOut>(await d.call('pipelines.create', { name, stages: stages.map((s) => ({ name: s })) }), `making the pipeline ${name}`);
}

async function exported(d: Driver, selection: Record<string, unknown>, columns: readonly string[]): Promise<{ job: ExportJob; text: string }> {
  const job = ok<ExportJob>(await d.call('opportunities.export.start', { selection, columns }), `exporting over ${d.surface}`);
  return { job, text: await download(h, d, job.fileId ?? '') };
}

async function board(d: Driver, pipelineId: string): Promise<Board> {
  return ok<Board>(await d.call('opportunities.list', { pipelineId, limit: 500 }), 'reading the board');
}

const lower = (s: string | null | undefined) => (s ?? '').toLowerCase();
const localOf = (e164: string) => e164.slice(2);
const typedPhone = (e164: string) => `+1 ${localOf(e164).slice(0, 3)}-${localOf(e164).slice(3, 6)}-${localOf(e164).slice(6)}`;

describe('the mapping', () => {
  it('maps the columns of a CRM export over REST, the CLI and MCP: name, stage by name in any case, status, value, owner by email, a custom field, and each Contact by email, then phone, or added', async () => {
    const notes = await dealField(fresh('Install notes'));
    const samEmail = h.world.user('Sam').email;
    for (const d of [owner(), cli(), mcp()]) {
      const p = await pipeline(h, ['New Lead', 'Site Visit', 'Quote Sent']);
      const byEmail = await contact(h, { firstName: 'Priya', lastName: 'Raman' });
      const byPhone = await contact(h, { firstName: 'Tomas', lastName: 'Novak', email: undefined, phone: phone() });
      const newEmail = email('okafor');
      const header = ['Opportunity Name', 'Pipeline Stage', 'Status', 'Lead Value', 'Opportunity Owner', 'Email', 'Phone', 'First Name', 'Last Name', 'Install Notes'];
      const text = csv([
        header,
        ['Raman kitchen refit', 'site visit', 'Open', '1,234.56', samEmail.toUpperCase(), (byEmail.email ?? '').toUpperCase(), '', '', '', 'Island with sink'],
        ['Novak bathroom', 'Quote Sent', 'won', '1234.5', '', '', typedPhone(byPhone.phone ?? ''), '', '', ''],
        ['Okafor loft conversion', 'NEW LEAD', 'LOST', '', '', newEmail, '', 'Chidi', 'Okafor', ''],
        ['Raman garden room', 'Quote Sent', 'abandoned', '800', '', byEmail.email ?? '', byPhone.phone ?? '', '', '', ''],
      ]);
      const job = await imported(d, p, text, {
        'Opportunity Name': 'name',
        'Pipeline Stage': 'stage',
        Status: 'status',
        'Lead Value': 'value',
        'Opportunity Owner': 'ownerEmail',
        Email: 'email',
        Phone: 'phone',
        'First Name': 'firstName',
        'Last Name': 'lastName',
        'Install Notes': notes.key,
      });
      expect({ rows: job.rows, added: job.added, updated: job.updated, rejected: job.rejected, contactsAdded: job.contactsAdded }, d.surface).toEqual({ rows: 4, added: 4, updated: 0, rejected: 0, contactsAdded: 1 });
      const [a, b, c, e] = [await getOpportunity(h, dealOf(job, 1)), await getOpportunity(h, dealOf(job, 2)), await getOpportunity(h, dealOf(job, 3)), await getOpportunity(h, dealOf(job, 4))];
      const got = (o: OpportunityOut & { fields?: Record<string, unknown> }) => ({ name: o.name, stageId: o.stageId, status: o.status, value: o.value, ownerId: o.ownerId, contactId: o.contactId });
      expect([got(a), got(b), got(c), got(e)], d.surface).toEqual([
        { name: 'Raman kitchen refit', stageId: stage(p, 'Site Visit'), status: 'open', value: { amountMicros: 1_234_560_000, currency: 'USD' }, ownerId: userId(h, 'Sam'), contactId: byEmail.id },
        { name: 'Novak bathroom', stageId: stage(p, 'Quote Sent'), status: 'won', value: { amountMicros: 1_234_500_000, currency: 'USD' }, ownerId: null, contactId: byPhone.id },
        { name: 'Okafor loft conversion', stageId: stage(p, 'New Lead'), status: 'lost', value: { amountMicros: 0, currency: 'USD' }, ownerId: null, contactId: rowOf(job, 3).contactId },
        { name: 'Raman garden room', stageId: stage(p, 'Quote Sent'), status: 'abandoned', value: { amountMicros: 800_000_000, currency: 'USD' }, ownerId: null, contactId: byEmail.id },
      ]);
      expect((a as OpportunityOut & { fields: Record<string, unknown> }).fields[notes.key], `${d.surface} custom field`).toBe('Island with sink');
      expect(b.closedOn, `${d.surface}: a won row is closed`).not.toBeNull();
      const added = ok<ContactOut>(await owner().call('contacts.get', { id: rowOf(job, 3).contactId }), 'reading the Contact the import added');
      expect({ firstName: added.firstName, lastName: added.lastName, email: lower(added.email) }, d.surface).toEqual({ firstName: 'Chidi', lastName: 'Okafor', email: newEmail });
    }
  });

  it('a file saved with a byte order mark and quoted cells holding commas and line breaks maps by its header', async () => {
    const p = await pipeline(h);
    const who = email('bom');
    const text = '﻿' + csv([['Deal', 'Email', 'Notes'], ['Whitfield, porch and steps', who, 'Two quotes:\nfront and back']]);
    const notes = await dealField(fresh('Porch notes'));
    const job = await imported(owner(), p, text, { Deal: 'name', Email: 'email', Notes: notes.key });
    const deal = (await getOpportunity(h, dealOf(job, 1))) as OpportunityOut & { fields: Record<string, unknown> };
    expect({ name: deal.name, notes: deal.fields[notes.key] }).toEqual({ name: 'Whitfield, porch and steps', notes: 'Two quotes:\nfront and back' });
  });

  it('values written 1234.5, 1,234.56 and 2400 land to the micro in a USD Sub-account', async () => {
    const p = await pipeline(h);
    const job = await imported(
      owner(),
      p,
      csv([
        ['name', 'value', 'email'],
        ['Porter deck', '1234.5', email('v')],
        ['Hale fence', '1,234.56', email('v')],
        ['Ibarra patio', '2400', email('v')],
      ]),
      { name: 'name', value: 'value', email: 'email' },
    );
    expect([1, 2, 3].map((n) => (job.results ?? []).find((r) => r.row === n)?.outcome)).toEqual(['added', 'added', 'added']);
    expect((await liveIn(p.id)).map((o) => [o.name, o.amount])).toEqual([
      ['Hale fence', '1234560000'],
      ['Ibarra patio', '2400000000'],
      ['Porter deck', '1234500000'],
    ]);
  });

  it('regression: a value written $1,234.56 in a USD Sub-account imports as 1234.56 to the micro', async () => {
    const p = await pipeline(h);
    const job = await imported(owner(), p, csv([['name', 'value', 'email'], ['Morrow kitchen', '$1,234.56', email('usd')], ['Plain value', '10', email('usd')]]), { name: 'name', value: 'value', email: 'email' });
    expect(job.results?.map((r) => [r.outcome, r.reason])).toEqual([
      ['added', null],
      ['added', null],
    ]);
    expect((await getOpportunity(h, dealOf(job, 1))).value).toEqual({ amountMicros: 1_234_560_000, currency: 'USD' });
    expect((await liveIn(p.id)).map((o) => [o.name, o.amount])).toEqual([
      ['Morrow kitchen', '1234560000'],
      ['Plain value', '10000000'],
    ]);
  });

  it("regression: a German Sub-account's 1.234,56 and 1234,56 import as 1234.56 EUR to the micro", async () => {
    const { d } = await freshPlace('Holzbau Becker', 'EUR', 'DE', 'Europe/Berlin');
    const p = await placePipeline(d, ['Neu', 'Angebot']);
    const job = await imported(d, p, csv([['name', 'value', 'email'], ['Dachstuhl Weber', '1.234,56', email('de')], ['Carport Schulz', '1234,56', email('de')], ['Zaun Wagner', '950', email('de')]]), { name: 'name', value: 'value', email: 'email' });
    expect(job.results?.map((r) => [r.outcome, r.reason])).toEqual([
      ['added', null],
      ['added', null],
      ['added', null],
    ]);
    expect((await liveIn(p.id)).map((o) => [o.name, o.amount])).toEqual([
      ['Carport Schulz', '1234560000'],
      ['Dachstuhl Weber', '1234560000'],
      ['Zaun Wagner', '950000000'],
    ]);
    expect((await getOpportunity(h, dealOf(job, 1), d)).value).toEqual({ amountMicros: 1_234_560_000, currency: 'EUR' });
  });

  it('regression: 1.234,56 in a USD Sub-account imports as 1234.56 to the micro, never 1.23456, and the other row lands', async () => {
    const p = await pipeline(h);
    const job = await imported(owner(), p, csv([['name', 'value', 'email'], ['Lindqvist sauna', '1.234,56', email('eu')], ['Plain value', '10', email('eu')]]), { name: 'name', value: 'value', email: 'email' });
    expect(job.results?.map((r) => [r.outcome, r.reason])).toEqual([
      ['added', null],
      ['added', null],
    ]);
    expect((await liveIn(p.id)).map((o) => [o.name, o.amount])).toEqual([
      ['Lindqvist sauna', '1234560000'],
      ['Plain value', '10000000'],
    ]);
  });

  const missing: { target: string; column: string; cell: string; status?: string; check: (o: OpportunityOut & Record<string, unknown>) => unknown; want: unknown }[] = [
    { target: 'lostReason', column: 'Lost Reason', cell: 'Price', status: 'lost', check: (o) => o['lostReason'], want: 'Price' },
    { target: 'source', column: 'Source', cell: 'Spring home show', check: (o) => o['source'], want: 'Spring home show' },
    { target: 'expectedCloseDate', column: 'Expected Close Date', cell: '2027-03-31', check: (o) => o['expectedCloseDate'], want: '2027-03-31' },
    { target: 'closedOn', column: 'Closed Date', cell: '2025-06-14', status: 'won', check: (o) => o['closedOn'], want: '2025-06-14' },
    { target: 'tags', column: 'Tags', cell: 'Kitchen; Referral', check: (o) => o.tags.map((t) => t.name).sort(), want: ['Kitchen', 'Referral'] },
  ];
  for (const m of missing) {
    it(`regression: a "${m.column}" column fills ${m.target}`, async () => {
      const p = await pipeline(h);
      const header = ['name', 'email', 'status', m.column];
      const job = await imported(owner(), p, csv([header, [`Carter ${m.target}`, email('col'), m.status ?? 'open', m.cell]]), { name: 'name', email: 'email', status: 'status', [m.column]: m.target });
      expect(job.results?.map((r) => [r.outcome, r.reason])).toEqual([['added', null]]);
      const deal = (await getOpportunity(h, dealOf(job, 1))) as OpportunityOut & Record<string, unknown>;
      expect({ value: m.check(deal), status: deal.status }).toEqual({ value: m.want, status: m.status ?? 'open' });
    });
  }

  it('regression: a Followers column (followerEmails) makes Kim a follower of 30 rows, with one summary for her', async () => {
    const p = await pipeline(h);
    const kimEmail = h.world.user('Kim').email;
    const rows = Array.from({ length: 30 }, (_, i) => [`Follow-up deal ${i}`, email('fol'), kimEmail]);
    const { outcome } = await loggedBy(h, 'opportunities.import.start', () => owner().call('opportunities.import.start', startInput(p, csv([['name', 'email', 'Followers'], ...rows]), { name: 'name', email: 'email', Followers: 'followerEmails' })));
    const job = await finished(owner(), ok<ImportJob>(outcome, 'importing followers').id);
    expect({ added: job.added, rejected: job.rejected }).toEqual({ added: 30, rejected: 0 });
    for (const r of job.results ?? []) expect((await getOpportunity(h, r.opportunityId ?? '')) as OpportunityOut & { followerIds: string[] }).toMatchObject({ followerIds: [userId(h, 'Kim')] });
    const entry = await entryOf(h, 'opportunities.import.start');
    const { rows: events } = await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM outbox_events WHERE activity_id = $1 AND event_type = 'records.follower.added'", [entry]);
    expect(Number(events[0]?.n ?? 0), 'one notice for Kim, not one per row').toBe(1);
  });

  it('regression: a "Pipeline" column sends each row to its pipeline, and rows naming an unknown pipeline or one in the trash are rejected one by one', async () => {
    const sales = await pipeline(h, ['New', 'Won'], 'Acme', fresh('Residential'));
    const trade = await pipeline(h, ['New', 'Won'], 'Acme', fresh('Trade'));
    const gone = await pipeline(h, ['New', 'Won'], 'Acme', fresh('Old leads'));
    ok(await owner().call('pipelines.delete', { id: gone.id }), 'deleting a pipeline');
    const job = await imported(
      owner(),
      sales,
      csv([
        ['name', 'email', 'Pipeline', 'stage'],
        ['Avery bathroom', email('pipe'), sales.name, 'New'],
        ['Brook office fit-out', email('pipe'), trade.name, 'Won'],
        ['Crane shed', email('pipe'), 'Nowhere pipeline', 'New'],
        ['Dunn porch', email('pipe'), gone.name, 'New'],
      ]),
      { name: 'name', email: 'email', Pipeline: 'pipeline', stage: 'stage' },
    );
    expect(job.results?.map((r) => [r.outcome, r.reason])).toEqual([
      ['added', null],
      ['added', null],
      ['rejected', 'There is no pipeline "Nowhere pipeline" to import into; one in the trash takes no rows.'],
      ['rejected', `There is no pipeline "${gone.name}" to import into; one in the trash takes no rows.`],
    ]);
    expect((await liveIn(sales.id)).map((o) => [o.name, o.stage_id])).toEqual([['Avery bathroom', stage(sales, 'New')]]);
    expect((await liveIn(trade.id)).map((o) => [o.name, o.stage_id])).toEqual([['Brook office fit-out', stage(trade, 'Won')]]);
    const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM opportunities WHERE pipeline_id = $1', [gone.id]);
    expect(Number(rows[0]?.n)).toBe(0);
  });
});

describe('duplicates', () => {
  it('importing the same file of open deals again updates them, never doubles them, and takes the new values', async () => {
    const p = await pipeline(h);
    const people = [email('again'), email('again'), email('again')];
    const file = (value: string) =>
      csv([
        ['name', 'stage', 'value', 'email'],
        ['Ashby roof', 'New', value, people[0] ?? ''],
        ['Booth gutters', 'Proposal', value, people[1] ?? ''],
        ['Cobb chimney', 'New', value, people[2] ?? ''],
      ]);
    const first = await imported(owner(), p, file('1000'), { name: 'name', stage: 'stage', value: 'value', email: 'email' });
    expect([first.added, first.updated, first.contactsAdded]).toEqual([3, 0, 3]);
    const second = await imported(owner(), p, file('1500'), { name: 'name', stage: 'stage', value: 'value', email: 'email' });
    expect([second.added, second.updated, second.contactsAdded]).toEqual([0, 3, 0]);
    expect((await liveIn(p.id)).map((o) => [o.name, o.amount])).toEqual([
      ['Ashby roof', '1500000000'],
      ['Booth gutters', '1500000000'],
      ['Cobb chimney', '1500000000'],
    ]);
    for (const e of people) expect((await holders(e)).filter((c) => !c.deleted)).toHaveLength(1);
  });

  it('regression: importing the same file of won and lost deals again updates each one, never adds it twice', async () => {
    const p = await pipeline(h);
    const file = csv([
      ['name', 'status', 'value', 'email'],
      ['Dalton extension', 'won', '18000', email('closed')],
      ['Ellis conservatory', 'lost', '9000', email('closed')],
    ]);
    const mapping = { name: 'name', status: 'status', value: 'value', email: 'email' };
    const first = await imported(owner(), p, file, mapping);
    const second = await imported(owner(), p, file, mapping);
    expect(first.results?.map((r) => r.outcome)).toEqual(['added', 'added']);
    expect(second.results?.map((r) => [r.outcome, r.opportunityId, r.reason])).toEqual([
      ['updated', dealOf(first, 1), null],
      ['updated', dealOf(first, 2), null],
    ]);
    expect(second.contactsAdded).toBe(0);
    expect((await liveIn(p.id)).map((o) => [o.name, o.status, o.amount])).toEqual([
      ['Dalton extension', 'won', '18000000000'],
      ['Ellis conservatory', 'lost', '9000000000'],
    ]);
  });

  it('regression: with several open allowed, importing the same file again updates each deal, never adds it twice', async () => {
    const { d } = await freshPlace('Fairbanks Glazing');
    ok(await d.call('opportunities.settings.update', { severalOpen: true }), 'allowing several open');
    const p = await placePipeline(d);
    const file = csv([['name', 'email'], ['Fairbanks shopfront', email('several')], ['Gale skylights', email('several')]]);
    const first = await imported(d, p, file, { name: 'name', email: 'email' });
    const second = await imported(d, p, file, { name: 'name', email: 'email' });
    expect(first.results?.map((r) => r.outcome)).toEqual(['added', 'added']);
    expect(second.results?.map((r) => [r.outcome, r.opportunityId, r.reason])).toEqual([
      ['updated', dealOf(first, 1), null],
      ['updated', dealOf(first, 2), null],
    ]);
    expect((await liveIn(p.id)).map((o) => o.name)).toEqual(['Fairbanks shopfront', 'Gale skylights']);
  });

  it('with one open per Contact: a row for a Contact with an open deal updates it, two open rows for one new Contact make one deal, and a won row is added beside it', async () => {
    const p = await pipeline(h);
    const c = await contact(h, { firstName: 'Harriet', lastName: 'Ives' });
    const deal = await opportunity(h, p, { contactId: c.id, name: 'Ives attic', value: { amount: 300 } });
    const newcomer = email('twice');
    const job = await imported(
      owner(),
      p,
      csv([
        ['name', 'stage', 'status', 'value', 'email'],
        ['Ives attic insulation', 'Proposal', 'open', '450', c.email ?? ''],
        ['Jarvis driveway', 'New', 'open', '2000', newcomer],
        ['Jarvis driveway and kerb', 'Proposal', 'open', '2600', newcomer],
        ['Ives porch', 'New', 'won', '700', c.email ?? ''],
      ]),
      { name: 'name', stage: 'stage', status: 'status', value: 'value', email: 'email' },
    );
    expect(job.results?.map((r) => r.outcome)).toEqual(['updated', 'added', 'updated', 'added']);
    expect(rowOf(job, 1).opportunityId).toBe(deal.id);
    expect(await openOf(h, c.id, p.id)).toEqual([deal.id]);
    expect(await openOf(h, rowOf(job, 2).contactId ?? '', p.id)).toHaveLength(1);
    expect((await liveIn(p.id)).map((o) => [o.name, o.stage_id, o.status, o.amount])).toEqual([
      ['Ives attic insulation', stage(p, 'Proposal'), 'open', '450000000'],
      ['Ives porch', stage(p, 'New'), 'won', '700000000'],
      ['Jarvis driveway and kerb', stage(p, 'Proposal'), 'open', '2600000000'],
    ]);
  });

  it('with several open allowed, two open rows for one Contact make two open deals, and a Contact with one gains another', async () => {
    const { d } = await freshPlace('Kendall Builders');
    ok(await d.call('opportunities.settings.update', { severalOpen: true }), 'allowing several open');
    const p = await placePipeline(d);
    const person = ok<ContactOut>(await d.call('contacts.create', { firstName: 'Lena', lastName: 'Kendall', email: email('several') }), 'adding a Contact');
    ok(await d.call('opportunities.create', { name: 'Kendall basement', pipelineId: p.id, stageId: p.stages[0]?.id, contactId: person.id }), 'an open deal');
    const job = await imported(d, p, csv([['name', 'email'], ['Kendall kitchen', person.email ?? ''], ['Kendall loft', person.email ?? '']]), { name: 'name', email: 'email' });
    expect([job.added, job.updated]).toEqual([2, 0]);
    expect(await openOf(h, person.id, p.id)).toHaveLength(3);
  });

  it('two imports at once over the same Contacts, rows in opposite order, both finish and leave each Contact one open deal', async () => {
    const p = await pipeline(h);
    const people = [await contact(h), await contact(h), await contact(h), await contact(h)];
    const rows = people.map((c, i) => [`Mason job ${i}`, c.email ?? '']);
    const forward = csv([['name', 'email'], ...rows]);
    const backward = csv([['name', 'email'], ...[...rows].reverse()]);
    const [a, b] = await Promise.all([
      owner().call('opportunities.import.start', startInput(p, forward, { name: 'name', email: 'email' }, 'forward.csv')),
      rest(h, 'Acme Admin').call('opportunities.import.start', startInput(p, backward, { name: 'name', email: 'email' }, 'backward.csv')),
    ]);
    expect([code(a), code(b)], `${said(a)} ${said(b)}`).toEqual(['ok', 'ok']);
    for (const c of people) expect(await openOf(h, c.id, p.id), c.email ?? '').toHaveLength(1);
  });

  it('rows naming a missing stage, a removed stage, a bad status, a bad value, an unknown owner or no Contact are rejected, each with its reason in a rejected-rows file only the importer opens', async () => {
    const p = await pipeline(h, ['New', 'Survey', 'Proposal']);
    ok(await owner().call('pipelines.update', { id: p.id, stages: [{ id: stage(p, 'New'), name: 'New' }, { id: stage(p, 'Proposal'), name: 'Proposal' }] }), 'removing the Survey stage');
    const header = ['name', 'stage', 'status', 'value', 'owner', 'email', 'phone'];
    const bad = [
      ['Norris survey', 'Survey', 'open', '100', '', email('bad'), ''],
      ['Oakley garage', 'Planning', 'open', '100', '', email('bad'), ''],
      ['Pike fence', 'New', 'pending', '100', '', email('bad'), ''],
      ['Quinn patio', 'New', 'open', 'about 5k', '', email('bad'), ''],
      ['Reyes deck', 'New', 'open', '100', 'nobody.here@example.com', email('bad'), ''],
      ['Shaw pergola', 'New', 'open', '100', '', '', ''],
    ];
    const job = await imported(owner(), p, csv([header, ['Norris kitchen', 'New', 'open', '100', '', email('good'), ''], ...bad]), {
      name: 'name',
      stage: 'stage',
      status: 'status',
      value: 'value',
      owner: 'ownerEmail',
      email: 'email',
      phone: 'phone',
    });
    expect([job.added, job.rejected]).toEqual([1, 6]);
    expect((await liveIn(p.id)).map((o) => o.name)).toEqual(['Norris kitchen']);
    const reasons = (job.results ?? []).filter((r) => r.outcome === 'rejected').map((r) => r.reason ?? '');
    expect(reasons.every((r) => r.length > 0)).toBe(true);
    expect(reasons[0]).toContain('Survey');
    expect(reasons[1]).toContain('Planning');
    expect(reasons[2]).toContain('pending');
    expect(reasons[3]).toContain('about 5k');
    expect(reasons[4]).toContain('nobody.here@example.com');
    expect(job.rejectedFileId).not.toBeNull();
    const file = csvRows(await download(h, owner(), job.rejectedFileId ?? ''));
    expect(file[0]).toEqual([...header, 'reason']);
    expect(file.slice(1).map((r) => r.slice(0, header.length))).toEqual(bad);
    expect(file.slice(1).map((r) => r[header.length])).toEqual(reasons);
    for (const who of ['Sam', 'Acme Admin']) {
      const link = await rest(h, who).call('records.files.link', { fileId: job.rejectedFileId });
      expect(code(link), `${who}: ${said(link)}`).not.toBe('ok');
      expect(code(await rest(h, who).call('opportunities.import.get', { id: job.id })), who).toBe('not_found');
    }
  });

  it('an import into a pipeline in the trash is refused whole and adds no Opportunity or Contact', async () => {
    const p = await pipeline(h);
    ok(await owner().call('pipelines.delete', { id: p.id }), 'deleting the pipeline');
    const who = email('trash');
    const outcome = await owner().call('opportunities.import.start', startInput(p, csv([['name', 'email'], ['Tate stairs', who]]), { name: 'name', email: 'email' }));
    expect(code(outcome), said(outcome)).toBe('not_found');
    expect(await holders(who)).toEqual([]);
    const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM opportunities WHERE pipeline_id = $1', [p.id]);
    expect(Number(rows[0]?.n)).toBe(0);
  });

  it('regression: a file whose every row is bad finishes with each row rejected with its reason and a rejected-rows file listing them all', async () => {
    const p = await pipeline(h);
    const rows = [
      ['Underwood deck', 'Planning', email('allbad')],
      ['Vance fence', 'Quoted', email('allbad')],
      ['Ward patio', 'Booked', email('allbad')],
      ['Xu shed', 'Measured', email('allbad')],
    ];
    const outcome = await owner().call('opportunities.import.start', startInput(p, csv([['name', 'stage', 'email'], ...rows]), { name: 'name', stage: 'stage', email: 'email' }));
    const job = ok<ImportJob>(outcome, 'importing a file of bad rows');
    const done = await finished(owner(), job.id);
    const reasons = rows.map((r) => `There is no stage "${r[1] ?? ''}" in "${p.name}".`);
    expect({ status: done.status, rows: done.rows, added: done.added, updated: done.updated, rejected: done.rejected, contactsAdded: done.contactsAdded }).toEqual({ status: 'finished', rows: 4, added: 0, updated: 0, rejected: 4, contactsAdded: 0 });
    expect(done.results?.map((r) => [r.outcome, r.reason])).toEqual(reasons.map((reason) => ['rejected', reason]));
    const file = csvRows(await download(h, owner(), done.rejectedFileId ?? ''));
    expect(file).toEqual([['name', 'stage', 'email', 'reason'], ...rows.map((r, i) => [...r, reasons[i] ?? ''])]);
    expect(await liveIn(p.id)).toEqual([]);
    for (const r of rows) expect(await holders(r[2] ?? '')).toEqual([]);
  });
});

describe('scale', () => {
  it('a 300-row import finishes with every row counted, each deal live, one Activity log entry, and at most one notice for the owner of them all', async () => {
    const { id, d } = await freshPlace('Clearview Windows');
    const p = await placePipeline(d);
    const tag = fresh('bulk').replace(/\W+/g, '-').toLowerCase();
    const ownerEmail = h.world.user(OWNER).email;
    const lines: string[][] = [['name', 'stage', 'value', 'owner', 'email']];
    for (let i = 0; i < 300; i++) lines.push([`Window replacement ${i}`, i % 500 === 7 ? 'Measured' : i % 2 ? 'Proposal' : 'New', `${1000 + i}.25`, ownerEmail, `${tag}-${i}@example.com`]);
    const { outcome, entries } = await loggedBy(h, 'opportunities.import.start', () => d.call('opportunities.import.start', startInput(p, csv(lines), { name: 'name', stage: 'stage', value: 'value', owner: 'ownerEmail', email: 'email' }, 'windows.csv')));
    const job = await finished(d, ok<ImportJob>(outcome, 'importing 300 rows').id);
    expect({ rows: job.rows, added: job.added, rejected: job.rejected, contactsAdded: job.contactsAdded, entries }).toEqual({ rows: 300, added: 299, rejected: 1, contactsAdded: 299, entries: 1 });
    const live = await liveIn(p.id);
    expect(live.length).toBe(299);
    const exact = live.reduce((n, o) => n + BigInt(o.amount), 0n);
    let want = 0n;
    for (let i = 0; i < 300; i++) if (i % 500 !== 7) want += BigInt(1000 + i) * 1_000_000n + 250_000n;
    expect(exact).toBe(want);
    expect(csvRows(await download(h, d, job.rejectedFileId ?? '')).length).toBe(2);
    const { rows: entry } = await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE sub_account_id = $1 AND action = 'opportunities.import.start' ORDER BY at DESC, id DESC LIMIT 1", [id]);
    const { rows } = await h.pools.admin.query<{ event_type: string; n: string }>(
      "SELECT event_type, count(*) AS n FROM outbox_events WHERE activity_id = $1 AND event_type IN ('records.owner.assigned', 'records.follower.added') GROUP BY event_type",
      [entry[0]?.id ?? null],
    );
    for (const r of rows) expect(Number(r.n), `${r.event_type} notices to the owner`).toBeLessThanOrEqual(1);
  }, 10 * 60_000);

  it("regression: a 300-row import's progress is read while it runs: 100 rows done when the call answers, then 200, then finished at 300", async () => {
    const p = await pipeline(h);
    const tag = fresh('progress').replace(/\W+/g, '-').toLowerCase();
    const lines: string[][] = [['name', 'email']];
    for (let i = 0; i < 300; i++) lines.push([`Boiler service ${i}`, `${tag}-${i}@example.com`]);
    const answer = ok<ImportJob>(await owner().call('opportunities.import.start', startInput(p, csv(lines), { name: 'name', email: 'email' }, 'boilers.csv')), 'importing');
    expect({ status: answer.status, rows: answer.rows, done: answer.added + answer.updated + answer.rejected }).toEqual({ status: 'running', rows: 300, done: 100 });
    const readings: { status: string; done: number }[] = [];
    for (let waited = 0; waited < 10 * 60_000; waited += 50) {
      const job = ok<ImportJob>(await owner().call('opportunities.import.get', { id: answer.id }), 'reading its progress');
      readings.push({ status: job.status, done: job.added + job.updated + job.rejected });
      if (job.status === 'finished') break;
      await sleep(50);
    }
    const allowed = (r: { status: string; done: number }) => (r.status === 'running' && [100, 200].includes(r.done)) || (r.status === 'finished' && r.done === 300);
    expect(readings.filter((r) => !allowed(r)), 'each reading is a whole batch done').toEqual([]);
    expect(readings.map((r) => r.done), 'it never goes back').toEqual([...readings.map((r) => r.done)].sort((a, b) => a - b));
    expect(readings.some((r) => r.status === 'running'), 'a reading while it ran').toBe(true);
    const done = ok<ImportJob>(await owner().call('opportunities.import.get', { id: answer.id }), 'reading it at the end');
    expect({ status: done.status, added: done.added, updated: done.updated, rejected: done.rejected, contactsAdded: done.contactsAdded, rejectedFileId: done.rejectedFileId }).toEqual({ status: 'finished', added: 300, updated: 0, rejected: 0, contactsAdded: 300, rejectedFileId: null });
    expect((await liveIn(p.id)).length).toBe(300);
  });

  it('regression: an import cancelled midway stops between batches, keeps the rows done and nothing after, and one undo takes them all back', async () => {
    const p = await pipeline(h);
    const tag = fresh('cancel').replace(/\W+/g, '-').toLowerCase();
    const lines: string[][] = [['name', 'email']];
    for (let i = 0; i < 300; i++) lines.push([`Gutter clean ${i}`, `${tag}-${i}@example.com`]);
    const started = ok<ImportJob>(await owner().call('opportunities.import.start', startInput(p, csv(lines), { name: 'name', email: 'email' }, 'gutters.csv')), 'starting');
    expect({ status: started.status, done: started.added }).toEqual({ status: 'running', done: 100 });
    const cancelled = ok<ImportJob>(await owner().call('opportunities.import.cancel', { id: started.id }), 'cancelling');
    expect(cancelled.status).toBe('cancelled');
    expect([100, 200], `the rows done when it stopped: ${cancelled.added}`).toContain(cancelled.added);
    expect({ updated: cancelled.updated, rejected: cancelled.rejected, contactsAdded: cancelled.contactsAdded, rejectedFileId: cancelled.rejectedFileId }).toEqual({ updated: 0, rejected: 0, contactsAdded: cancelled.added, rejectedFileId: null });
    await sleep(1_000);
    const job = ok<ImportJob>(await owner().call('opportunities.import.get', { id: started.id, results: true }), 'reading it');
    expect({ status: job.status, added: job.added, rows: job.rows }, 'no batch runs after the cancel').toEqual({ status: 'cancelled', added: cancelled.added, rows: 300 });
    expect(job.results?.map((r) => r.row)).toEqual(Array.from({ length: cancelled.added }, (_, i) => i + 1));
    expect((await liveIn(p.id)).length).toBe(cancelled.added);
    expect((await holders(`${tag}-0@example.com`)).map((c) => c.deleted)).toEqual([false]);
    expect(await holders(`${tag}-299@example.com`)).toEqual([]);
    const again = ok<ImportJob>(await owner().call('opportunities.import.cancel', { id: started.id }), 'cancelling again');
    expect({ status: again.status, added: again.added }).toEqual({ status: 'cancelled', added: cancelled.added });
    ok(await undo(owner(), await entryOf(h, 'opportunities.import.start')), 'undoing the cancelled import');
    expect(await liveIn(p.id)).toEqual([]);
    expect((await holders(`${tag}-0@example.com`)).map((c) => c.deleted)).toEqual([true]);
    expect((await holders(`${tag}-${cancelled.added - 1}@example.com`)).map((c) => c.deleted)).toEqual([true]);
  });
});

describe('undo', () => {
  it('one undo takes back a whole import: added deals to the trash, the Contacts it added gone, the deal it updated back to its name, stage, value and owner', async () => {
    const p = await pipeline(h);
    const kept = await contact(h, { firstName: 'Yusuf', lastName: 'Hughes' });
    const before = await opportunity(h, p, { contactId: kept.id, name: 'Hughes porch', value: { amount: 100 } });
    const known = await contact(h, { firstName: 'Zara', lastName: 'Lowe' });
    const newcomer = email('undo');
    const job = await imported(
      owner(),
      p,
      csv([
        ['name', 'stage', 'value', 'owner', 'email'],
        ['Hughes porch and steps', 'Proposal', '2,500', h.world.user('Sam').email, kept.email ?? ''],
        ['Lowe sunroom', 'New', '9000', '', known.email ?? ''],
        ['Marsh annex', 'New', '12000', '', newcomer],
      ]),
      { name: 'name', stage: 'stage', value: 'value', owner: 'ownerEmail', email: 'email' },
    );
    expect(job.results?.map((r) => r.outcome)).toEqual(['updated', 'added', 'added']);
    ok(await undo(owner(), await entryOf(h, 'opportunities.import.start')), 'undoing the import');
    const back = await getOpportunity(h, before.id);
    expect({ name: back.name, stageId: back.stageId, value: back.value.amountMicros, ownerId: back.ownerId }).toEqual({ name: 'Hughes porch', stageId: stage(p, 'New'), value: 100_000_000, ownerId: null });
    expect((await liveIn(p.id)).map((o) => o.id)).toEqual([before.id]);
    expect((await holders(newcomer)).map((c) => c.deleted)).toEqual([true]);
    expect((await holders(known.email ?? '')).map((c) => c.deleted)).toEqual([false]);
  });
});

describe('money', () => {
  it('regression: a Currency column is mapped: the USD row lands and the EUR row is rejected with its reason in a USD Sub-account', async () => {
    const p = await pipeline(h);
    const job = await imported(owner(), p, csv([['name', 'value', 'currency', 'email'], ['Quayle conservatory', '500', 'USD', email('cur')], ['Rhodes conservatory', '500', 'EUR', email('cur')]]), { name: 'name', value: 'value', currency: 'currency', email: 'email' });
    expect(job.results?.map((r) => [r.outcome, r.reason])).toEqual([
      ['added', null],
      ['rejected', "This row is in EUR, and values here are in the Sub-account's currency, USD."],
    ]);
    expect((await liveIn(p.id)).map((o) => [o.name, o.amount])).toEqual([['Quayle conservatory', '500000000']]);
  });

  it('a value in another currency is rejected row by row, with its reason, and the other rows land', async () => {
    const p = await pipeline(h);
    const others = ['€500', '500 EUR', '£75', '¥9000'];
    const job = await imported(owner(), p, csv([['name', 'value', 'email'], ['Nash loft', '500', email('fx')], ...others.map((v, i) => [`Foreign deal ${i}`, v, email('fx')])]), { name: 'name', value: 'value', email: 'email' });
    expect([job.added, job.rejected]).toEqual([1, 4]);
    others.forEach((v, i) => expect(rowOf(job, i + 2).reason ?? '', v).toContain(v));
    expect((await liveIn(p.id)).map((o) => [o.name, o.amount])).toEqual([['Nash loft', '500000000']]);
    const { d } = await freshPlace('Thames Roofing', 'GBP', 'GB', 'Europe/London');
    const q = await placePipeline(d);
    const gbp = await imported(d, q, csv([['name', 'value', 'email'], ['Hackney dormer', '750', email('gbp')], ['Dollar deal', '$500', email('gbp')]]), { name: 'name', value: 'value', email: 'email' });
    expect([gbp.added, gbp.rejected]).toEqual([1, 1]);
    expect((await getOpportunity(h, dealOf(gbp, 1), d)).value).toEqual({ amountMicros: 750_000_000, currency: 'GBP' });
  });

  it('three imported values summing past 2^53 micros are each stored exactly, total exactly on the board and export to the micro', async () => {
    const p = await pipeline(h, ['New']);
    const value = '4503599627.370497';
    const job = await imported(owner(), p, csv([['name', 'value', 'email'], ...['Ortiz tower', 'Pryce tower', 'Quill tower'].map((n) => [n, value, email('big')])]), { name: 'name', value: 'value', email: 'email' });
    expect(job.added).toBe(3);
    expect((await liveIn(p.id)).map((o) => o.amount)).toEqual(['4503599627370497', '4503599627370497', '4503599627370497']);
    const total = (await board(owner(), p.id)).stages?.find((s) => s.stageId === stage(p, 'New'))?.total?.amountMicros;
    expect(total).toBe(Number(3n * 4503599627370497n));
    const { text } = await exported(owner(), { filter: { field: 'pipelineId', op: 'is', value: p.id } }, ['name', 'value']);
    expect(csvObjects(text).map((r) => r['value'])).toEqual([value, value, value]);
  });

  it('regression: values are read from their digits: 8999999999.999999 and the largest value, 9007199254.740991, are stored to the micro', async () => {
    const p = await pipeline(h, ['New']);
    const job = await imported(owner(), p, csv([['name', 'value', 'email'], ['Regent block', '8999999999.999999', email('float')], ['Sterling block', '9007199254.740991', email('float')]]), { name: 'name', value: 'value', email: 'email' });
    expect(job.results?.map((r) => [r.outcome, r.reason])).toEqual([
      ['added', null],
      ['added', null],
    ]);
    expect((await liveIn(p.id)).map((o) => [o.name, o.amount])).toEqual([
      ['Regent block', '8999999999999999'],
      ['Sterling block', '9007199254740991'],
    ]);
  });
});

describe('rights', () => {
  it('a Role without Opportunities create is refused, and nothing is written', async () => {
    const p = await pipeline(h);
    const who = email('nocreate');
    await asRole(h, 'Kim', { rights: { opportunities: ['view', 'edit', 'delete', 'export'], contacts: STAFF_ACTIONS } }, async () => {
      const outcome = await kim().call('opportunities.import.start', startInput(p, csv([['name', 'email'], ['Upton garage', who]]), { name: 'name', email: 'email' }));
      expect(code(outcome), said(outcome)).toBe('forbidden');
    });
    expect(await liveIn(p.id)).toEqual([]);
    expect(await holders(who)).toEqual([]);
  });

  it('regression: a Role with Opportunities create but not edit has the row that would update an open deal rejected with its reason, the deal untouched, and the other rows added', async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const deal = await opportunity(h, p, { contactId: c.id, name: 'Vaughn kitchen', value: { amount: 5000 } });
    const job = await asRole(h, 'Kim', { rights: { opportunities: ['view', 'create'], contacts: STAFF_ACTIONS } }, () =>
      imported(kim(), p, csv([['name', 'stage', 'value', 'email'], ['Renamed by Kim', 'Proposal', '1', c.email ?? ''], ['Fresh deal', 'New', '10', email('noedit')]]), { name: 'name', stage: 'stage', value: 'value', email: 'email' }),
    );
    expect({ added: job.added, updated: job.updated, rejected: job.rejected }).toEqual({ added: 1, updated: 0, rejected: 1 });
    expect(rowOf(job, 1)).toEqual({
      row: 1,
      outcome: 'rejected',
      opportunityId: null,
      contactId: c.id,
      reason: 'Its Contact already has an open Opportunity in this pipeline, and your Role does not allow you to edit Opportunities, which updating it needs.',
    });
    expect(rowOf(job, 2).outcome).toBe('added');
    const now = await getOpportunity(h, deal.id);
    expect({ name: now.name, stageId: now.stageId, value: now.value.amountMicros, version: now.version }).toEqual({ name: 'Vaughn kitchen', stageId: stage(p, 'New'), value: 5_000_000_000, version: deal.version });
    expect((await liveIn(p.id)).map((o) => [o.name, o.amount])).toEqual([
      ['Fresh deal', '10000000'],
      ['Vaughn kitchen', '5000000000'],
    ]);
  });

  it('regression: a Role that hides the value is refused a value column as invalid_input at mapping.<column>, and nothing is written', async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const deal = await opportunity(h, p, { contactId: c.id, value: { amount: 7200 } });
    const newcomer = email('hidden');
    const outcome = await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['value'] }, () =>
      kim().call('opportunities.import.start', startInput(p, csv([['name', 'Deal value', 'email'], ['Wren extension', '1', c.email ?? ''], ['Xavier porch', '2', newcomer]]), { name: 'name', 'Deal value': 'value', email: 'email' })),
    );
    expect(code(outcome), said(outcome)).toBe('invalid_input');
    expect(outcome.ok ? [] : (outcome.error.fields ?? []).map((f) => f.path)).toEqual(['mapping.Deal value']);
    const now = await getOpportunity(h, deal.id);
    expect({ name: now.name, value: now.value.amountMicros, version: now.version }).toEqual({ name: deal.name, value: 7_200_000_000, version: deal.version });
    expect((await liveIn(p.id)).map((o) => o.id)).toEqual([deal.id]);
    expect(await holders(newcomer)).toEqual([]);
  });

  it('a Role with Opportunities create but no Contacts create adds no Contact, and leaves nothing half written', async () => {
    const p = await pipeline(h);
    const who = email('nocontacts');
    const outcome = await asRole(h, 'Kim', { rights: { opportunities: STAFF_ACTIONS, contacts: ['view'] } }, () =>
      kim().call('opportunities.import.start', startInput(p, csv([['name', 'email'], ['Yates bathroom', who]]), { name: 'name', email: 'email' })),
    );
    expect(await holders(who)).toEqual([]);
    expect(await liveIn(p.id)).toEqual([]);
    if (outcome.ok) expect((outcome.data as ImportJob).added).toBe(0);
    else expect(['forbidden', 'invalid_input'], said(outcome)).toContain(code(outcome));
  });

  it('under "assigned to me only", Kim imports deals she then sees, and a row naming a Contact she cannot see never links to it or reveals it', async () => {
    const p = await pipeline(h);
    const samsContact = await contact(h, { firstName: 'Abel', lastName: 'Sutton', ownerId: userId(h, 'Sam') });
    const hers = email('kim');
    const job = await asAssigned(h, 'Kim', async () => {
      const done = await imported(kim(), p, csv([['name', 'email'], ['Sutton orangery', samsContact.email ?? ''], ['Baker cellar', hers]]), { name: 'name', email: 'email' });
      for (const r of done.results ?? []) {
        expect(r.contactId, JSON.stringify(r)).not.toBe(samsContact.id);
        expect(r.reason ?? '').not.toContain(samsContact.id);
        if (r.opportunityId !== null) {
          const seen = await kim().call('opportunities.get', { id: r.opportunityId });
          expect(code(seen), `Kim sees what she imported: ${said(seen)}`).toBe('ok');
          expect(code(await kim().call('contacts.get', { id: r.contactId })), 'and its Contact').toBe('ok');
        }
      }
      const listed = await board(kim(), p.id);
      expect(listed.opportunities.map((o) => o.ownerId ?? '').every((id) => id === userId(h, 'Kim')), JSON.stringify(listed.opportunities.map((o) => o.ownerId))).toBe(true);
      return done;
    });
    expect({ outcomes: job.results?.map((r) => r.outcome), contactsAdded: job.contactsAdded }).toEqual({ outcomes: ['added', 'added'], contactsAdded: 2 });
    expect((await holders(samsContact.email ?? '')).filter((c) => !c.deleted && c.sub_account_id === h.world.subAccount('Acme').id)).toHaveLength(2);
    expect(await dealsOfContact(samsContact.id)).toBe(0);
  });

  it("another Sub-account's Contacts never link: Birch's email and phone add Acme Contacts, and a contactId column is refused", async () => {
    const p = await pipeline(h);
    const birch = rest(h, OWNER, 'Birch');
    const byEmail = await contact(h, { firstName: 'Cora', lastName: 'Dent' }, birch);
    const byPhone = await contact(h, { firstName: 'Dev', lastName: 'Patel', email: undefined, phone: phone() }, birch);
    const job = await imported(owner(), p, csv([['name', 'email', 'phone'], ['Dent atrium', byEmail.email ?? '', ''], ['Patel workshop', '', byPhone.phone ?? '']]), { name: 'name', email: 'email', phone: 'phone' });
    expect([job.added, job.contactsAdded]).toEqual([2, 2]);
    for (const r of job.results ?? []) expect([byEmail.id, byPhone.id]).not.toContain(r.contactId);
    expect([await dealsOfContact(byEmail.id), await dealsOfContact(byPhone.id)]).toEqual([0, 0]);
    const byId = await owner().call('opportunities.import.start', startInput(p, csv([['name', 'contactId', 'email'], ['Dent atrium again', byEmail.id, email('acme')]]), { name: 'name', contactId: 'contactId', email: 'email' }));
    expect(code(byId), said(byId)).toBe('invalid_input');
    expect(await dealsOfContact(byEmail.id)).toBe(0);
  });
});

describe('the export', () => {
  async function fullDeal(): Promise<{ p: PipelineOut; deal: OpportunityOut & Record<string, unknown>; key: string }> {
    const p = await pipeline(h);
    const field = await dealField(fresh('Worktop'));
    const co = await company(h, { name: fresh('Elm Street Lettings') });
    const c = await contact(h, { firstName: 'Esme', lastName: 'Fraser' });
    const made = await opportunity(h, p, {
      contactId: c.id,
      companyId: co.id,
      name: fresh('Fraser kitchen'),
      value: { amount: 4800.25 },
      source: 'Spring home show',
      expectedCloseDate: '2027-04-30',
      ownerId: userId(h, 'Sam'),
      followerIds: [userId(h, 'Kim')],
      tags: ['Kitchen', 'Referral'],
      fields: { [field.key]: 'Granite worktop' },
    });
    ok(await owner().call('opportunities.move', { id: made.id, stageId: stage(p, 'Proposal') }), 'moving it');
    ok(await owner().call('opportunities.status.set', { id: made.id, status: 'lost', lostReason: 'Price' }), 'losing it on price');
    return { p, deal: (await getOpportunity(h, made.id)) as OpportunityOut & Record<string, unknown>, key: field.key };
  }

  it('writes every standard column, the three dates and a custom field as opportunities.get answers them, over REST and the CLI', async () => {
    const { p, deal, key } = await fullDeal();
    const fields = deal['fields'] as Record<string, unknown>;
    const want: Record<string, string> = {
      name: deal.name,
      pipelineId: p.name,
      stageId: 'Proposal',
      status: 'lost',
      lostReason: 'Price',
      value: '4800.25',
      currency: 'USD',
      expectedCloseDate: '2027-04-30',
      closedOn: String(deal['closedOn']),
      source: 'Spring home show',
      contactId: deal.contactId ?? '',
      companyId: String(deal['companyId']),
      ownerId: userId(h, 'Sam'),
      followerIds: userId(h, 'Kim'),
      tags: 'Kitchen; Referral',
      createdAt: String(deal['createdAt']),
      stageEnteredAt: String(deal['stageEnteredAt']),
      statusChangedAt: String(deal['statusChangedAt']),
      updatedAt: String(deal['updatedAt']),
      [key]: String(fields[key]),
    };
    for (const d of [owner(), cli()]) {
      const { job, text } = await exported(d, { ids: [deal.id] }, [...STANDARD, key]);
      expect(job.count).toBe(1);
      expect(csvRows(text)[0], d.surface).toEqual([...STANDARD, key]);
      const [row] = csvObjects(text);
      expect({ ...row, tags: (row?.['tags'] ?? '').split('; ').sort().join('; ') }, d.surface).toEqual(want);
    }
    const agent = mcp();
    const input = { selection: { ids: [deal.id] }, columns: [...STANDARD, key] };
    const asked = await agent.call('opportunities.export.start', input);
    expect(code(asked), said(asked)).toBe('approval_required');
    const approval = asked.ok ? undefined : asked.error.approval;
    ok(await owner().call('approvals.decide', { id: approval?.id ?? '', decision: 'approve' }), 'the Owner approves');
    const job = ok<ExportJob>(await agent.call('opportunities.export.start', input, { approvalId: approval?.id ?? '' }), 'the approved export');
    const [row] = csvObjects(await download(h, agent, job.fileId ?? ''));
    expect({ ...row, tags: (row?.['tags'] ?? '').split('; ').sort().join('; ') }, 'mcp').toEqual(want);
  });

  it('a Role that hides the value, the source and a custom field gets no column for them, none of their values, and cannot filter by them', async () => {
    const { p, deal, key } = await fullDeal();
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['value', 'source', key] }, async () => {
      const all = await kim().call('opportunities.export.start', { selection: { ids: [deal.id] }, columns: [...STANDARD, key] });
      if (all.ok) {
        const text = await download(h, kim(), (all.data as ExportJob).fileId ?? '');
        expect(csvRows(text)[0]).not.toContain('value');
        for (const secret of ['4800.25', 'Spring home show', 'Granite worktop', key]) expect(text, secret).not.toContain(secret);
      } else {
        expect(code(all), said(all)).toBe('invalid_input');
        const columns: string[] = [...STANDARD, key];
        const hiddenPaths = ['value', 'source', key].map((c) => `columns.${columns.indexOf(c)}`);
        const paths = (all.error.fields ?? []).map((f) => f.path);
        expect(paths.length, said(all)).toBeGreaterThan(0);
        expect(paths.every((path) => hiddenPaths.includes(path)), `${JSON.stringify(paths)} name only hidden columns`).toBe(true);
      }
      const visible = STANDARD.filter((c) => c !== 'value' && c !== 'source');
      const { text } = await exported(kim(), { filter: { field: 'pipelineId', op: 'is', value: p.id } }, visible);
      expect(csvRows(text)[0]).toEqual(visible);
      for (const secret of ['4800.25', 'Spring home show', 'Granite worktop']) expect(text, secret).not.toContain(secret);
      for (const filter of [
        { field: 'value', op: 'gt', value: 4000 },
        { field: 'source', op: 'is', value: 'Spring home show' },
        { field: key, op: 'is', value: 'Granite worktop' },
      ]) {
        const outcome = await kim().call('opportunities.export.start', { selection: { filter: { all: [{ field: 'pipelineId', op: 'is', value: p.id }, filter] } }, columns: ['name'] });
        expect(code(outcome), `${filter.field}: ${said(outcome)}`).toBe('invalid_input');
      }
    });
  });

  it("a filter and a smart list's filter narrow the export to what the list shows", async () => {
    const p = await pipeline(h);
    const won = await opportunity(h, p, { name: fresh('Gibbs extension') });
    ok(await owner().call('opportunities.status.set', { id: won.id, status: 'won' }), 'winning one');
    const kitchen = await opportunity(h, p, { name: fresh('Holt kitchen'), tags: ['Kitchen'] });
    await opportunity(h, p, { name: fresh('Irwin roof') });
    const inP = (condition: Record<string, unknown>) => ({ all: [{ field: 'pipelineId', op: 'is', value: p.id }, condition] });
    const byStatus = await exported(owner(), { filter: inP({ field: 'status', op: 'is', value: 'won' }) }, ['name', 'status']);
    expect(csvObjects(byStatus.text)).toEqual([{ name: won.name, status: 'won' }]);
    const saved = ok<{ id: string }>(await owner().call('records.smart-lists.save', { name: fresh('Kitchen jobs'), kind: 'opportunity', filter: inP({ field: 'tags', op: 'is', value: 'Kitchen' }), columns: ['name'] }), 'saving a smart list');
    const list = ok<{ filter: Record<string, unknown> }>(await owner().call('records.smart-lists.get', { id: saved.id }), 'reading it');
    const shown = ok<Board>(await owner().call('opportunities.list', { smartListId: saved.id }), 'listing it');
    const bySmartList = await exported(owner(), { filter: list.filter }, ['name']);
    expect(csvObjects(bySmartList.text).map((r) => r['name'])).toEqual(shown.opportunities.map((o) => o.name));
    expect(shown.opportunities.map((o) => o.id)).toEqual([kitchen.id]);
  });

  it("the file's link opens for its maker, stops opening once expired, and is refused to another User", async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { name: fresh('Jensen loft') });
    const { job } = await exported(owner(), { ids: [deal.id] }, ['name']);
    const { url } = ok<{ url: string }>(await owner().call('records.files.link', { fileId: job.fileId }), 'linking the file');
    const now = await h.fetch(url, { method: 'GET', headers: {} });
    expect(now.status).toBe(200);
    expect(await now.text()).toContain(deal.name);
    expect((await serverAhead(h, 16 * 60_000).fetch(new Request(url))).status, 'after it expired').not.toBe(200);
    for (const who of ['Sam', 'Acme Admin']) {
      const link = await rest(h, who).call('records.files.link', { fileId: job.fileId });
      expect(code(link), `${who}: ${said(link)}`).not.toBe('ok');
    }
  });

  async function roundTrip(names: readonly string[]): Promise<{ from: PipelineOut; to: PipelineOut; d: Driver; text: string; key: string; toKey: string; job: ImportJob }> {
    const from = await pipeline(h, ['New', 'Proposal', 'Won']);
    const label = fresh('Finish');
    const field = await dealField(label);
    const statuses = ['open', 'won', 'lost'];
    for (const [i, name] of names.entries()) {
      const c = await contact(h, { firstName: ['Kofi', 'Leah', 'Mateo'][i % 3], lastName: ['Mensah', 'Nolan', 'Ortega'][i % 3], phone: phone() });
      const made = await opportunity(h, from, { contactId: c.id, name, value: { amount: 1250.5 + i }, stageId: from.stages[i % 3]?.id, fields: { [field.key]: `Oak ${i}` } });
      if (statuses[i % 3] !== 'open') ok(await owner().call('opportunities.status.set', { id: made.id, status: statuses[i % 3] }), 'closing it');
    }
    const columns = ['name', 'pipelineId', 'stageId', 'status', 'value', 'currency', 'linked.contact.name', 'linked.contact.email', 'linked.contact.phone', field.key];
    const { text } = await exported(owner(), { filter: { field: 'pipelineId', op: 'is', value: from.id } }, columns);
    const { d } = await freshPlace('Northgate Interiors');
    const to = await placePipeline(d, ['New', 'Proposal', 'Won']);
    const toField = await dealField(label, d);
    const job = await imported(d, to, text, {
      name: 'name',
      pipelineId: null,
      stageId: 'stage',
      status: 'status',
      value: 'value',
      currency: null,
      'linked.contact.name': 'firstName',
      'linked.contact.email': 'email',
      'linked.contact.phone': 'phone',
      [field.key]: toField.key,
    }, 'opportunities-export.csv');
    return { from, to, d, text, key: field.key, toKey: toField.key, job };
  }

  it('an export imported into a fresh Sub-account brings back each name, stage, status, value, custom field and Contact (name, email and phone)', async () => {
    const names = [fresh('Mensah flooring'), fresh('Nolan joinery'), fresh('Ortega tiling')];
    const { from, to, d, key, toKey, job } = await roundTrip(names);
    expect([job.added, job.rejected, job.contactsAdded]).toEqual([3, 0, 3]);
    const source = await board(owner(), from.id);
    const target = await board(d, to.id);
    const stageName = (p: PipelineOut, id: string) => p.stages.find((s) => s.id === id)?.name;
    const shape = async (p: PipelineOut, b: Board, dr: Driver, k: string) =>
      Promise.all(
        [...b.opportunities]
          .sort((x, y) => x.name.localeCompare(y.name))
          .map(async (o) => {
            const c = ok<ContactOut & { name?: string }>(await dr.call('contacts.get', { id: o.contactId }), 'reading its Contact');
            const full = ok<OpportunityOut & { fields: Record<string, unknown> }>(await dr.call('opportunities.get', { id: o.id }), 'reading it');
            return { name: o.name, stage: stageName(p, o.stageId), status: o.status, value: o.value.amountMicros, field: full.fields[k], email: lower(c.email), phone: c.phone, person: [c.firstName, c.lastName].filter(Boolean).join(' ') };
          }),
      );
    expect(await shape(to, target, d, toKey)).toEqual(await shape(from, source, owner(), key));
  });

  it('regression: a name starting with @, + or - comes back from an export imported again exactly as it was', async () => {
    const names = [`@Home Interiors refit ${fresh('n')}`, `-15% winter offer ${fresh('n')}`, `+1 referral bonus ${fresh('n')}`];
    const { to, job } = await roundTrip(names);
    expect(job.results?.map((r) => [r.outcome, r.reason])).toEqual([
      ['added', null],
      ['added', null],
      ['added', null],
    ]);
    expect((await liveIn(to.id)).map((o) => o.name).sort()).toEqual([...names].sort());
  });

  it('regression: owners round trip: the owner the export writes as an id is the owner the import sets', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { name: fresh('Pemberton bay window'), ownerId: userId(h, 'Sam') });
    const { text } = await exported(owner(), { ids: [deal.id] }, ['name', 'ownerId', 'linked.contact.email']);
    const q = await pipeline(h);
    const job = await imported(owner(), q, text, { name: 'name', ownerId: 'ownerEmail', 'linked.contact.email': 'email' });
    expect(job.results?.map((r) => [r.outcome, r.reason])).toEqual([['added', null]]);
    const made = await getOpportunity(h, dealOf(job, 1));
    expect({ name: made.name, ownerId: made.ownerId, contactId: made.contactId }).toEqual({ name: deal.name, ownerId: userId(h, 'Sam'), contactId: deal.contactId });
  });
});
