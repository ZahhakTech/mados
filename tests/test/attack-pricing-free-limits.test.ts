// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { readyToText } from './attack-bulk-send.ts';
import { allDay, freshDay, instant, userId } from './attack-calendars.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';
const ADMIN = 'Admin of Harbor';
const ACME_MAIN = '+12025550100';
const CONTACTS = 1_000;
const WORKFLOWS = 5;

let h: Harness;

const rest = (who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);
const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
function ok<T = { id: string }>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${said(outcome)}`);
  return outcome.data as T;
}
const sub = (name: string): string => h.world.subAccount(name).id;
const tag = () => randomUUID().slice(0, 6);
const email = (who: string) => `${who.toLowerCase()}-${tag()}@baysidedental.example`;
function entryOf(outcome: Outcome, what: string): string {
  if (!outcome.ok) throw new Error(`${what}: ${said(outcome)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: no Activity log entry`);
  return id;
}

function upgradeWords(outcome: Outcome): string {
  if (outcome.ok) return 'ok';
  const m = outcome.error.message;
  return outcome.error.code === 'invalid_input' && m.includes('Free Plan allows') && m.includes('Studio') ? 'refused: Free limit, upgrade to Studio' : said(outcome);
}

const count = async (sql: string, values: unknown[]): Promise<number> => (await h.pools.admin.query<{ n: number }>(sql, values)).rows[0]?.n ?? 0;
const liveContacts = (name: string) => count("SELECT count(*)::int AS n FROM records WHERE sub_account_id = $1 AND kind = 'contact' AND deleted_at IS NULL", [sub(name)]);
const runningWorkflows = (name: string) =>
  count("SELECT count(*)::int AS n FROM workflows WHERE sub_account_id = $1 AND deleted_at IS NULL AND live_version IS NOT NULL AND status IN ('published', 'paused')", [sub(name)]);
const liveSites = (name: string) => count("SELECT count(*)::int AS n FROM sites_projects WHERE sub_account_id = $1 AND deleted_at IS NULL AND type IN ('website', 'funnel', 'store')", [sub(name)]);
const liveCalendars = (name: string) => count("SELECT count(*)::int AS n FROM calendar_objects WHERE sub_account_id = $1 AND kind = 'calendar' AND deleted_at IS NULL", [sub(name)]);
const openSubAccounts = (account: string) => count('SELECT count(*)::int AS n FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL AND paused_at IS NULL', [h.world.account(account).id]);

async function fillContacts(name: string, upTo: number): Promise<void> {
  const n = upTo - (await liveContacts(name));
  if (n <= 0) return;
  const { accountId } = h.world.subAccount(name);
  const ids = Array.from({ length: n }, () => newId());
  const client = await h.pools.admin.connect();
  try {
    await client.query('BEGIN');
    await client.query("INSERT INTO records (sub_account_id, account_id, kind, id) SELECT $1, $2, 'contact', unnest($3::uuid[])", [sub(name), accountId, ids]);
    await client.query("INSERT INTO contacts (sub_account_id, account_id, id, first_name) SELECT $1, $2, i, 'Filled ' || left(i::text, 8) FROM unnest($3::uuid[]) i", [sub(name), accountId, ids]);
    await client.query("INSERT INTO record_state (sub_account_id, account_id, record_id, kind) SELECT $1, $2, unnest($3::uuid[]), 'contact'", [sub(name), accountId, ids]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  expect(await liveContacts(name), `${name} filled to ${upTo} Contacts`).toBe(upTo);
}

async function contactsAt(name: string, n: number): Promise<void> {
  const have = await liveContacts(name);
  if (have < n) return fillContacts(name, n);
  if (have > n) {
    await h.pools.admin.query(
      "UPDATE records SET deleted_at = now() WHERE id IN (SELECT id FROM records WHERE sub_account_id = $1 AND kind = 'contact' AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT $2)",
      [sub(name), have - n],
    );
  }
  expect(await liveContacts(name), `${name} at ${n} Contacts`).toBe(n);
}

const WORKFLOW = { format: 1, triggers: [], steps: [{ id: 'tag', kind: 'tags', action: 'add', tags: ['free-limit'], next: null }], settings: {} };
const draftWorkflow = async (who: string, name: string): Promise<string> =>
  ok(await rest(who, name).call('workflows.create', { name: `Bayside recall ${tag()}`, type: 'marketing', from: WORKFLOW }), `a workflow in ${name}`).id;
const newCalendar = (who: string, name: string) => rest(who, name).call('calendars.create', { name: `Check-up ${tag()}`, timeZone: 'UTC', durationMinutes: 30 });
const newSite = (who: string, name: string, type: 'website' | 'funnel' | 'store' = 'website') => rest(who, name).call('sites.projects.create', { type, name: `Bayside ${type} ${tag()}` });

let snapshotId = '';
let kestrelAnnexId = '';

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await readyToText(h);
  for (let i = 0; i < 3; i++) ok(await newCalendar(OWNER, 'Birch'), `Calendar ${i + 1} in Birch`);
  for (let i = 0; i < 2; i++) ok(await newSite(OWNER, 'Birch'), `website ${i + 1} in Birch`);
  snapshotId = ok(
    await rest(OWNER).call('snapshots.create', { name: `Bayside full ${tag()}`, fromSubAccountId: sub('Birch'), items: [{ kind: 'calendar', all: true }, { kind: 'site', all: true }] }),
    "Harbor's Snapshot of Birch",
  ).id;
  kestrelAnnexId = ok<{ id: string }>(await rest(KESTREL).call('clients.create', { name: 'Kestrel Annex', timeZone: 'America/New_York' }), 'Kestrel opens its annex before choosing Free').id;
  ok(await rest(KESTREL).call('billing.subscription.start', { planId: 'free', keepActive: [sub('Kestrel')] }), 'Kestrel starts Free keeping its original business');
  ok(await rest(OWNER).call('billing.subscription.start', { planId: 'free', keepActive: [sub('Acme')] }), 'Harbor starts Free keeping Acme');
  const plans = await h.pools.admin.query<{ plan_id: string; status: string }>('SELECT plan_id, status FROM billing.accounts WHERE account_id = ANY ($1::uuid[]) ORDER BY plan_id', [
    [h.world.account('Kestrel').id, h.world.account('Harbor').id],
  ]);
  expect(plans.rows.map((r) => [r.plan_id, r.status])).toEqual([
    ['free', 'active'],
    ['free', 'active'],
  ]);
  expect(await openSubAccounts('Harbor'), "Harbor's open Sub-accounts on Free").toBe(1);
}, 10 * 60_000);

afterAll(async () => {
  await h?.close();
});

describe('many adds at once at each Free limit', () => {
  it('eight Contacts added at once in a Sub-account holding 999 (contacts.create and contacts.upsert of new people): one lands, the rest are refused naming Free and Studio', async () => {
    const rounds: string[] = [];
    const refusals = new Set<string>();
    for (let round = 0; round < 4; round++) {
      await contactsAt('Kestrel', CONTACTS - 1);
      const d = rest(KESTREL, 'Kestrel');
      const outs = await Promise.all([
        ...Array.from({ length: 6 }, (_, i) => d.call('contacts.create', { firstName: `Racer${round}x${i}`, email: email(`racer${round}x${i}`) })),
        ...Array.from({ length: 2 }, (_, i) => d.call('contacts.upsert', { firstName: `Upsert${round}x${i}`, email: email(`upsert${round}x${i}`) })),
      ]);
      for (const o of outs) if (!o.ok) refusals.add(upgradeWords(o));
      rounds.push(`${(await liveContacts('Kestrel')) - (CONTACTS - 1)}/${outs.filter((o) => o.ok).length}`);
    }
    expect({ rounds, refusals: [...refusals] }).toEqual({ rounds: ['1/1', '1/1', '1/1', '1/1'], refusals: ['refused: Free limit, upgrade to Studio'] });
  }, 5 * 60_000);

  it('four workflows published at once with 4 running: one starts running, the rest are refused naming Free and Studio; an unpublished one rolled back races the same', async () => {
    const running: string[] = [];
    for (let i = 0; i < WORKFLOWS - 1; i++) {
      const id = await draftWorkflow(KESTREL, 'Kestrel');
      ok(await rest(KESTREL, 'Kestrel').call('workflows.publish', { id }), `publishing workflow ${i + 1}`);
      running.push(id);
    }
    expect(await runningWorkflows('Kestrel'), '4 running').toBe(WORKFLOWS - 1);
    const drafts = await Promise.all(Array.from({ length: 4 }, () => draftWorkflow(KESTREL, 'Kestrel')));
    const outs = await Promise.all(drafts.map((id) => rest(KESTREL, 'Kestrel').call('workflows.publish', { id })));
    const first = { landed: outs.filter((o) => o.ok).length, refusals: [...new Set(outs.filter((o) => !o.ok).map(upgradeWords))], running: await runningWorkflows('Kestrel') };
    const landed = drafts[outs.findIndex((o) => o.ok)] ?? '';
    const v2 = { ...WORKFLOW, steps: [{ ...WORKFLOW.steps[0], tags: ['free-limit-v2'] }] };
    ok(await rest(KESTREL, 'Kestrel').call('workflows.update', { id: landed, definition: v2 }), 'a second version of the one that landed');
    ok(await rest(KESTREL, 'Kestrel').call('workflows.publish', { id: landed }), 'publishing it while running');
    expect(await runningWorkflows('Kestrel'), 'still 5 running').toBe(WORKFLOWS);
    ok(await rest(KESTREL, 'Kestrel').call('workflows.unpublish', { id: landed }), 'unpublishing the one that landed');
    expect(await runningWorkflows('Kestrel'), '4 running again').toBe(WORKFLOWS - 1);
    const others = drafts.filter((id) => id !== landed).slice(0, 2);
    const raced = await Promise.all([
      rest(KESTREL, 'Kestrel').call('workflows.rollback', { workflowId: landed, number: 1 }),
      ...others.map((id) => rest(KESTREL, 'Kestrel').call('workflows.publish', { id })),
    ]);
    const second = { landed: raced.filter((o) => o.ok).length, refusals: [...new Set(raced.filter((o) => !o.ok).map(upgradeWords))], running: await runningWorkflows('Kestrel') };
    expect({ first, second }, `${raced.map(said).join(' | ')} ${JSON.stringify({ first, second })}`).toEqual({
      first: { landed: 1, refusals: ['refused: Free limit, upgrade to Studio'], running: WORKFLOWS },
      second: { landed: 1, refusals: ['refused: Free limit, upgrade to Studio'], running: WORKFLOWS },
    });
  }, 5 * 60_000);

  it('a website, a funnel, a store and a template copy made at once in a Sub-account with no Site: one lands, the rest are refused naming Free and Studio', async () => {
    expect(await liveSites('Kestrel'), 'no Site yet').toBe(0);
    const d = rest(KESTREL, 'Kestrel');
    const outs = await Promise.all([newSite(KESTREL, 'Kestrel', 'website'), newSite(KESTREL, 'Kestrel', 'funnel'), newSite(KESTREL, 'Kestrel', 'store'), d.call('sites.projects.copy', { templateId: 'local-business', name: `Bayside copy ${tag()}` })]);
    expect({ landed: outs.filter((o) => o.ok).length, refusals: [...new Set(outs.filter((o) => !o.ok).map(upgradeWords))], sites: await liveSites('Kestrel') }, outs.map(said).join(' | ')).toEqual({
      landed: 1,
      refusals: ['refused: Free limit, upgrade to Studio'],
      sites: 1,
    });
    expect(code(await d.call('sites.projects.create', { type: 'form', name: `Bayside intake ${tag()}` })), 'a form beside the Site').toBe('ok');
  }, 5 * 60_000);

  it('four Calendars made at once in a Sub-account with none: one lands, the rest are refused naming Free and Studio; a duplicate of it is refused', async () => {
    expect(await liveCalendars('Kestrel'), 'no Calendar yet').toBe(0);
    const outs = await Promise.all(Array.from({ length: 4 }, () => newCalendar(KESTREL, 'Kestrel')));
    const made = outs.find((o) => o.ok);
    const duplicate = made ? await rest(KESTREL, 'Kestrel').call('calendars.duplicate', { id: (made.data as { id: string }).id }) : null;
    expect(
      { landed: outs.filter((o) => o.ok).length, refusals: [...new Set(outs.filter((o) => !o.ok).map(upgradeWords))], duplicate: duplicate ? upgradeWords(duplicate) : 'none made', calendars: await liveCalendars('Kestrel') },
      outs.map(said).join(' | '),
    ).toEqual({ landed: 1, refusals: ['refused: Free limit, upgrade to Studio'], duplicate: 'refused: Free limit, upgrade to Studio', calendars: 1 });
  }, 5 * 60_000);

  it("with Kestrel's one Sub-account paused, three clients.create, its resume and a handover's accept at once: one Sub-account ends open", async () => {
    const handover = ok(await rest(OWNER).call('handovers.start', { subAccountId: sub('Cedar'), toAccountId: h.world.account('Kestrel').id }), 'Harbor offers Cedar to Kestrel');
    ok(await rest(KESTREL).call('clients.pause', { id: sub('Kestrel') }), "pausing Kestrel's Sub-account");
    expect(await openSubAccounts('Kestrel'), 'none open').toBe(0);
    const d = rest(KESTREL);
    const outs = await Promise.all([
      ...Array.from({ length: 3 }, (_, i) => d.call('clients.create', { name: `Bayside branch ${i} ${tag()}`, timeZone: 'America/New_York' })),
      d.call('clients.resume', { id: sub('Kestrel') }),
      d.call('handovers.accept', { id: handover.id }),
    ]);
    const open = await openSubAccounts('Kestrel');
    expect({ landed: outs.filter((o) => o.ok).length, open }, outs.map(said).join(' | ')).toEqual({ landed: 1, open: 1 });
    expect(outs.filter((o) => !o.ok).map((o) => code(o)), 'each other one refused as invalid input').toEqual(['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input']);
    if (!outs[3]?.ok) {
      const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL AND paused_at IS NULL', [h.world.account('Kestrel').id]);
      for (const r of rows) ok(await d.call('clients.pause', { id: r.id }), 'pausing the one that landed');
      ok(await d.call('clients.resume', { id: sub('Kestrel') }), "resuming Kestrel's own");
    }
  }, 5 * 60_000);
});

describe('bringing back what Free counts, once its room is taken again', () => {
  const kestrel = () => rest(KESTREL, 'Kestrel');

  it('a trashed Calendar, once another took its room, is refused by calendars.restore and by the undo of its delete', async () => {
    const live = ok<{ calendars: { id: string }[] }>(await kestrel().call('calendars.list', {}), "Kestrel's Calendars").calendars;
    const old = live[0]?.id ?? ok(await newCalendar(KESTREL, 'Kestrel'), 'a Calendar').id;
    const entry = entryOf(await kestrel().call('calendars.delete', { id: old }), 'trashing it');
    ok(await newCalendar(KESTREL, 'Kestrel'), 'a new Calendar takes the room');
    const restored = await kestrel().call('calendars.restore', { id: old });
    const undone = await kestrel().call('activity-log.undo', { entryId: entry });
    const seen = { restore: upgradeWords(restored), undo: code(undone), calendars: await liveCalendars('Kestrel') };
    expect(seen, `${said(undone)} ${JSON.stringify(seen)}`).toEqual({ restore: 'refused: Free limit, upgrade to Studio', undo: 'invalid_input', calendars: 1 });
  }, 5 * 60_000);

  it('a trashed website, once another took its room, is refused by sites.projects.restore and by the undo of its delete', async () => {
    const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id::text FROM sites_projects WHERE sub_account_id = $1 AND deleted_at IS NULL AND type IN ('website', 'funnel', 'store')", [sub('Kestrel')]);
    const old = rows[0]?.id ?? ok(await newSite(KESTREL, 'Kestrel'), 'a website').id;
    const entry = entryOf(await kestrel().call('sites.projects.delete', { id: old }), 'trashing it');
    ok(await newSite(KESTREL, 'Kestrel'), 'a new website takes the room');
    const restored = await kestrel().call('sites.projects.restore', { id: old });
    const undone = await kestrel().call('activity-log.undo', { entryId: entry });
    const seen = { restore: upgradeWords(restored), undo: code(undone), sites: await liveSites('Kestrel') };
    expect(seen, `${said(undone)} ${JSON.stringify(seen)}`).toEqual({ restore: 'refused: Free limit, upgrade to Studio', undo: 'invalid_input', sites: 1 });
  }, 5 * 60_000);

  async function undoPausePastRoom(): Promise<{ undo: Outcome; open: number }> {
    const d = rest(KESTREL);
    const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL AND paused_at IS NULL', [h.world.account('Kestrel').id]);
    const was = rows[0]?.id;
    if (was === undefined || rows.length !== 1) throw new Error(`Kestrel should have one open: ${JSON.stringify(rows)}`);
    const entry = entryOf(await d.call('clients.pause', { id: was }), 'pausing the open one');
    ok(await d.call('clients.resume', { id: kestrelAnnexId }), 'the existing annex takes the vacant workspace');
    try {
      const undo = await d.call('activity-log.undo', { entryId: entry });
      return { undo, open: await openSubAccounts('Kestrel') };
    } finally {
      ok(await d.call('clients.pause', { id: kestrelAnnexId }), 'return the annex to its original paused state');
      ok(await d.call('clients.resume', { id: was }), 'restore the original active business for the next case');
    }
  }

  it("the undo of a pause, once another Sub-account took Free's one room, is refused and leaves one open", async () => {
    const { undo, open } = await undoPausePastRoom();
    const seen = { undone: undo.ok, open };
    expect(seen, `${said(undo)} ${JSON.stringify(seen)}`).toEqual({ undone: false, open: 1 });
  }, 5 * 60_000);

  it("regression: the undo of a pause past Free's one Sub-account answers internal, not the refusal naming the limit", async () => {
    const { undo, open } = await undoPausePastRoom();
    expect({ undone: undo.ok, open }, 'the undo is refused and one stays open, so only its words are in question').toEqual({ undone: false, open: 1 });
    expect({ code: code(undo), limit: undo.ok ? false : /Free Plan allows 1 Sub-account/.test(undo.error.message) }, said(undo)).toEqual({ code: 'invalid_input', limit: true });
  }, 5 * 60_000);

  it("the undo of Harbor's start of Free, which paused Birch and Cedar, opens neither", async () => {
    const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id::text FROM activity_log WHERE account_id = $1 AND action = 'billing.subscription.start' ORDER BY at DESC, id DESC LIMIT 1", [h.world.account('Harbor').id]);
    const entry = rows[0]?.id;
    if (entry === undefined) throw new Error("no entry of Harbor's start of Free");
    const undone = await rest(OWNER).call('activity-log.undo', { entryId: entry });
    const seen = { undo: code(undone), open: await openSubAccounts('Harbor') };
    expect(seen, `${said(undone)} ${JSON.stringify(seen)}`).toEqual({ undo: seen.undo === 'ok' ? 'refused' : seen.undo, open: 1 });
  }, 5 * 60_000);
});

describe('a Contact past 1,000 in a Free Sub-account, by each path that adds one', () => {
  const full = () => contactsAt('Acme', CONTACTS);

  it('contacts.create over REST and MCP, contacts.upsert of a new person, a 2-row import and opportunities.create with a new Contact are each refused naming Free and Studio; Acme stays at 1,000', async () => {
    await full();
    const pipeline = ok<{ id: string; stages: { id: string }[] }>(await rest(OWNER, 'Acme').call('pipelines.create', { name: `Implants ${tag()}`, stages: [{ name: 'New' }, { name: 'Won' }] }), 'a pipeline in Acme');
    const csv = ['first,email', `Ivy,${email('ivy')}`, `Jon,${email('jon')}`].join('\n');
    const outs = {
      rest: upgradeWords(await rest(OWNER, 'Acme').call('contacts.create', { firstName: 'Rest', email: email('rest') })),
      mcp: upgradeWords(await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('contacts.create', { firstName: 'Mcp', email: email('mcp') })),
      upsert: upgradeWords(await rest(OWNER, 'Acme').call('contacts.upsert', { firstName: 'Upsert', email: email('upsert') })),
      opportunity: upgradeWords(await rest(OWNER, 'Acme').call('opportunities.create', { name: `Implant ${tag()}`, pipelineId: pipeline.id, stageId: pipeline.stages[0]?.id ?? '', newContact: { firstName: 'Deal', email: email('deal') } })),
    };
    const imported = await rest(OWNER, 'Acme').call('contacts.import.start', { fileName: 'more.csv', contentBase64: Buffer.from(csv).toString('base64'), mapping: { first: 'firstName', email: 'email' }, mode: 'add', tags: [] });
    await h.engine?.settle();
    const seen = { ...outs, imported: imported.ok ? (imported.data as { added?: number }).added : said(imported), contacts: await liveContacts('Acme') };
    expect(seen, JSON.stringify(seen)).toEqual({
      rest: 'refused: Free limit, upgrade to Studio',
      mcp: 'refused: Free limit, upgrade to Studio',
      upsert: 'refused: Free limit, upgrade to Studio',
      opportunity: 'refused: Free limit, upgrade to Studio',
      imported: 0,
      contacts: CONTACTS,
    });
  }, 5 * 60_000);

  it('an import of 3 rows with 1 room left adds one and refuses the other two naming the limit', async () => {
    await contactsAt('Acme', CONTACTS - 1);
    const csv = ['first,email', `Kit,${email('kit')}`, `Lou,${email('lou')}`, `Max,${email('max')}`].join('\n');
    const imported = ok<{ added: number; rejected?: number; results?: { outcome: string; reason: string | null }[] }>(
      await rest(OWNER, 'Acme').call('contacts.import.start', { fileName: 'three.csv', contentBase64: Buffer.from(csv).toString('base64'), mapping: { first: 'firstName', email: 'email' }, mode: 'add', tags: [] }),
      'the import',
    );
    await h.engine?.settle();
    expect({ added: imported.added, contacts: await liveContacts('Acme') }, JSON.stringify(imported).slice(0, 800)).toEqual({ added: 1, contacts: CONTACTS });
  }, 5 * 60_000);

  it("regression: the undo of a Contact's delete brings it back past Free's 1,000 Contacts", async () => {
    await contactsAt('Acme', CONTACTS - 1);
    const owner = rest(OWNER, 'Acme');
    const kept = ok(await owner.call('contacts.create', { firstName: 'Trashed', email: email('trashed') }), 'a Contact to trash');
    const entry = entryOf(await owner.call('contacts.delete', { id: kept.id }), 'trashing it');
    ok(await owner.call('contacts.create', { firstName: 'Newcomer', email: email('newcomer') }), 'a newcomer takes the room');
    expect(await liveContacts('Acme'), 'back at 1,000').toBe(CONTACTS);
    const undone = await owner.call('activity-log.undo', { entryId: entry });
    const seen = { undo: code(undone), contacts: await liveContacts('Acme') };
    expect(seen, `${said(undone)} ${JSON.stringify(seen)}`).toEqual({ undo: 'invalid_input', contacts: CONTACTS });
  }, 5 * 60_000);

  it("regression: contacts.restore brings a Contact back from the trash past Free's 1,000 Contacts", async () => {
    await contactsAt('Acme', CONTACTS - 1);
    const owner = rest(OWNER, 'Acme');
    const kept = ok(await owner.call('contacts.create', { firstName: 'Trashed', email: email('restored') }), 'a Contact to trash');
    ok(await owner.call('contacts.delete', { id: kept.id }), 'trashing it');
    ok(await owner.call('contacts.create', { firstName: 'Newcomer', email: email('newcomer') }), 'a newcomer takes the room');
    expect(await liveContacts('Acme'), 'back at 1,000').toBe(CONTACTS);
    const restored = await owner.call('contacts.restore', { id: kept.id });
    const seen = { restore: upgradeWords(restored), contacts: await liveContacts('Acme') };
    expect(seen, `${said(restored)} ${JSON.stringify(seen)}`).toEqual({ restore: 'refused: Free limit, upgrade to Studio', contacts: CONTACTS });
  }, 5 * 60_000);

  it("regression: the undo of a merge brings the merged Contact back past Free's 1,000 Contacts", async () => {
    await contactsAt('Acme', CONTACTS - 2);
    const owner = rest(OWNER, 'Acme');
    const keep = ok(await owner.call('contacts.create', { firstName: 'Keep', lastName: 'Merger', email: email('keep') }), 'the Contact kept');
    const gone = ok(await owner.call('contacts.create', { firstName: 'Gone', lastName: 'Merger', email: email('gone') }), 'the Contact merged away');
    const previewId = ok(await owner.call('contacts.merge.preview', { keepId: keep.id, mergeId: gone.id }), 'previewing the merge').id;
    const merged = await owner.call('contacts.merge.apply', { previewId });
    const entry = entryOf(merged, 'merging');
    await h.engine?.settle();
    ok(await owner.call('contacts.create', { firstName: 'Newcomer', email: email('full-suite') }), 'a newcomer takes the room');
    expect(await liveContacts('Acme'), 'back at 1,000').toBe(CONTACTS);
    const undone = await owner.call('activity-log.undo', { entryId: entry });
    const seen = { undo: code(undone), contacts: await liveContacts('Acme'), back: await count('SELECT count(*)::int AS n FROM records WHERE id = $1 AND deleted_at IS NULL', [gone.id]) };
    expect(seen, `${said(undone)} ${JSON.stringify(seen)}`).toEqual({ undo: 'invalid_input', contacts: CONTACTS, back: 0 });
  }, 5 * 60_000);

  it('at 1,000: a Site form submitted by a visitor, an inbound text from an unknown number and a booking on the public page each still add their Contact (a lead is never lost), taking Acme past the limit', async () => {
    await full();
    const owner = rest(OWNER, 'Acme');
    const FORM_EMAIL = { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true };
    const form = ok(await owner.call('sites.forms.create', { name: `Bayside enquiry ${tag()}`, fields: [FORM_EMAIL] }), 'an enquiry form');
    ok(await owner.call('sites.forms.update', { id: form.id, publish: true }), 'publishing it');
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const submitted = await visitor.call('sites.forms.submit', { formId: form.id, answers: { email: email('former') } });
    await h.engine?.settle();
    const afterForm = await liveContacts('Acme');

    const status = (await h.fakes.sms.receive({ from: `+1202555${String(Math.floor(1000 + Math.random() * 8999))}`, to: ACME_MAIN, body: 'Do you have a check-up slot this week?' })).status;
    await h.engine?.settle();
    const afterText = await liveContacts('Acme');

    const calendars = ok<{ calendars: { id: string }[] }>(await owner.call('calendars.list', {}), "Acme's Calendars").calendars;
    let calendarId = calendars[0]?.id;
    if (calendarId === undefined) {
      ok(await rest(ADMIN, 'Acme').call('calendars.schedules.set', { userId: userId(h, ADMIN), hours: allDay('UTC') }), "the Admin's hours");
      calendarId = ok(
        await rest(ADMIN, 'Acme').call('calendars.create', { name: `Check-up ${tag()}`, timeZone: 'UTC', durationMinutes: 60, slotIntervalMinutes: 60, noticeMinutes: 0, windowDays: 1500, hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, ADMIN)], bookerPicks: false } }),
        'a Calendar in Acme',
      ).id;
    }
    const booked = await visitor.call('calendars.bookings.create', { calendarId, start: instant(freshDay(3), '10:00', 'UTC'), person: { firstName: 'Rosa', lastName: 'Delgado', email: email('rosa') } });
    await h.engine?.settle();
    const afterBooking = await liveContacts('Acme');
    const seen = { form: code(submitted), afterForm, text: status, afterText, booking: code(booked), afterBooking };
    expect(seen, `${said(submitted)} | ${said(booked)} ${JSON.stringify(seen)}`).toEqual({
      form: 'ok',
      afterForm: CONTACTS + 1,
      text: 200,
      afterText: CONTACTS + 2,
      booking: 'ok',
      afterBooking: CONTACTS + 3,
    });
  }, 5 * 60_000);
});

describe('a Snapshot or a starter applied to a Free Sub-account', () => {
  async function finished(jobId: string): Promise<{ status: string; error: string | null; copied: { kind: string }[] }> {
    const until = Date.now() + 120_000;
    for (;;) {
      await h.engine?.settle();
      const jobs = ok<{ jobs: { jobId: string; status: string; results: { subAccountId: string; status: string; error: string | null; copied: { kind: string }[] }[] }[] }>(
        await rest(OWNER).call('snapshots.history.get', { jobId }),
        'reading the job',
      ).jobs;
      const job = jobs.find((j) => j.jobId === jobId);
      if (job && job.status !== 'running') return job.results.find((r) => r.subAccountId === sub('Acme')) ?? { status: job.status, error: 'no result for Acme', copied: [] };
      if (Date.now() > until) throw new Error('the Snapshot job is still running after two minutes');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  it("Harbor's Snapshot of 3 Calendars and 2 websites applied to Acme on Free leaves at most 1 of each there", async () => {
    for (const c of ok<{ calendars: { id: string }[] }>(await rest(OWNER, 'Acme').call('calendars.list', {}), "Acme's Calendars").calendars) ok(await rest(OWNER, 'Acme').call('calendars.delete', { id: c.id }), 'trashing a Calendar');
    expect({ calendars: await liveCalendars('Acme'), sites: await liveSites('Acme') }, 'Acme before').toEqual({ calendars: 0, sites: 0 });
    const job = ok<{ jobId: string }>(await rest(OWNER).call('snapshots.apply', { id: snapshotId, subAccountIds: [sub('Acme')] }), 'applying the Snapshot to Acme');
    const result = await finished(job.jobId);
    expect({ calendarsAtMost1: (await liveCalendars('Acme')) <= 1, sitesAtMost1: (await liveSites('Acme')) <= 1, refused: result.status !== 'done' && /Free Plan allows/.test(result.error ?? '') }, JSON.stringify(result).slice(0, 800)).toEqual({
      calendarsAtMost1: true,
      sitesAtMost1: true,
      refused: true,
    });
  }, 5 * 60_000);

  it('one of our starters (its Calendar, form and draft workflows) applied to Acme on Free with a Calendar already leaves 1 Calendar', async () => {
    if ((await liveCalendars('Acme')) === 0) ok(await newCalendar(OWNER, 'Acme'), 'a Calendar in Acme');
    const starters = ok<{ starters: { id: string }[] }>(await rest(OWNER).call('snapshots.starters.list', {}), 'our starters').starters;
    const starter = starters.find((s) => /plumb/.test(s.id)) ?? starters[0];
    if (!starter) throw new Error('no starter on offer');
    const job = ok<{ jobId: string }>(await rest(OWNER).call('snapshots.apply', { starterId: starter.id, subAccountIds: [sub('Acme')] }), 'applying the starter to Acme');
    const result = await finished(job.jobId);
    expect({ calendars: await liveCalendars('Acme'), running: (await runningWorkflows('Acme')) <= WORKFLOWS }, JSON.stringify(result).slice(0, 800)).toEqual({ calendars: 1, running: true });
  }, 5 * 60_000);
});
