// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { textSegments } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver, Outcome } from '../src/drivers.ts';
import { LOGO, b64, png } from '../src/images.ts';
import { boot, type Harness } from '../src/index.ts';
import { HARNESS_PRICES, withEmptyWallet } from '../src/modules/wallet.ts';
import { OWNER, asRole, code, ok, rest } from './attack-records.ts';
import { STAFF_ACTIONS, customObject, objectRecord } from './attack-companies.ts';
import { draft, key, live, manual, must, type Step } from './attack-workflows.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { fund } from './attack-email.ts';

let h: Harness;
let numberId = '';
let idle = 0;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h, 'Acme');
  numberId = (await connectNumber(h, 'Acme')).id;
  await h.engine?.settle();
  idle = (await wallet()).reserved;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const MINUTE = 60_000;
const WALLET_RETRY_MS = 10 * MINUTE;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const owner = (subAccount: string | null = 'Acme'): Driver => rest(h, OWNER, subAccount);
const said = (o: Outcome) => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const internals = (since: number) =>
  h.unexpectedErrors.slice(since).map((e) => `${e.tool}: ${typeof e.error === 'object' && e.error !== null && !(e.error instanceof Error) ? JSON.stringify(e.error).slice(0, 600) : String(e.error)}`);
const every = (modules: string[]) => Object.fromEntries(modules.map((m) => [m, ROLE_ACTIONS]));

function priced(item: string, units: number): number {
  const line = HARNESS_PRICES[item];
  must(line !== undefined, `the harness's price book has no ${item}`);
  const per = BigInt(line.per ?? 1);
  return Number((BigInt(units) * line.price + per - 1n) / per);
}
const SMS = priced('sms.out', 1);
const MMS = priced('mms.out', 1);
const LOOKUP = priced('lookup', 1);

interface Entry {
  stepId: string | null;
  outcome: string;
  reason: string | null;
  input?: unknown;
  output?: unknown;
}
interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string; until: string | null; reason?: string | null } | null;
  log: Entry[];
}

async function wallet(): Promise<{ balance: number; reserved: number }> {
  const { account } = ok<{ account: { balance: { amountMicros: number }; reserved: { amountMicros: number } } | null }>(await owner(null).call('wallet.get', {}), "reading Harbor's Wallet");
  must(account !== null, "Harbor's Owner reads no Account Wallet");
  return { balance: account.balance.amountMicros, reserved: account.reserved.amountMicros };
}

async function quiet(): Promise<number> {
  let reserved = Number.NaN;
  for (let i = 0; i < 120; i++) {
    await h.engine?.settle();
    reserved = (await wallet()).reserved;
    if (reserved === idle) break;
    await pause(250);
  }
  return reserved;
}

async function usageOf(messageId: string): Promise<{ item: string; quantity: number; outcome: string; held: number | null }[]> {
  const { rows } = await h.pools.migrator.query<{ item: string; quantity: string; outcome: string; held: string | null }>(
    `SELECT u.item, u.quantity::text, u.outcome, r.units::text AS held FROM wallet.usage_event u LEFT JOIN wallet.reservation r ON r.id = u.reservation_id
      WHERE u.op_id LIKE '%' || $1 ORDER BY u.created_at`,
    [messageId],
  );
  return rows.map((r) => ({ item: r.item, quantity: Number(r.quantity), outcome: r.outcome, held: r.held === null ? null : Number(r.held) }));
}

async function chargedFor(messageId: string) {
  for (let i = 0; i < 60; i++) {
    if ((await usageOf(messageId)).some((u) => u.quantity > 0)) break;
    await pause(250);
  }
  return usageOf(messageId);
}

let abroadPhones = 0;
async function person(firstName: string, lastName: string, abroad = false, extra: Record<string, unknown> = {}): Promise<{ id: string; phone: string }> {
  const cell = abroad ? `+49151${String(20_000_000 + (Date.now() % 50_000_000) + ++abroadPhones).padStart(8, '0').slice(-8)}` : phone();
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  const id = ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email, phone: cell, ...extra }), `adding ${firstName} ${lastName}`).id;
  return { id, phone: cell };
}

let pictures = 0;
async function picture(name: string): Promise<{ id: string }> {
  const bytes = ++pictures % 2 === 0 ? png(3 + pictures, 2) : LOGO;
  return ok<{ id: string }>(await owner().call('media.files.upload', { name, contentType: 'image/png', contentBase64: b64(bytes) }), `uploading ${name}`);
}

const sendStep = (mediaFileIds: string[], body = 'Hi {{contact.first_name}}, here is your aftercare sheet from Bayside Dental.'): Step => ({
  id: key('send'),
  kind: 'send',
  channel: 'sms',
  channelAccountId: numberId,
  body,
  mediaFileIds,
});
const tagStep = (name: string): Step => ({ id: key('tag'), kind: 'tags', action: 'add', tags: [name] });

async function settled(id: string, until: (e: Enrollment) => boolean = (e) => e.status !== 'active' || e.waitingOn !== null): Promise<Enrollment> {
  let e: Enrollment | null = null;
  for (let i = 0; i < 60; i++) {
    await h.engine?.settle();
    e = ok<Enrollment>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    if (until(e)) break;
    await pause(250);
  }
  must(e !== null, 'no Enrollment read');
  return e;
}

async function enrolled(workflowId: string, recordId: string): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [recordId] }), 'enrolling');
  const id = out.enrollments[0]?.id;
  must(id !== undefined, 'no Enrollment made');
  return settled(id);
}

const entryOf = (e: Enrollment, step: Step): Entry | undefined => e.log.filter((x) => x.stepId === step.id).at(-1);
const shown = (e: Enrollment) => JSON.stringify({ status: e.status, waitingOn: e.waitingOn, log: e.log.map((x) => [x.stepId, x.outcome, x.reason]) });

const textsTo = (to: string) => h.fakes.sms.sent.filter((m) => m.to === to).map((m) => ({ files: m.media?.length ?? 0, body: m.body, segments: textSegments(m.body).segments }));

async function messagesOf(contactId: string): Promise<{ id: string; status: string }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; status: string }>(
    `SELECT m.id, m.status FROM messages m JOIN conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
      WHERE c.contact_id = $1 AND m.direction = 'outbound' ORDER BY m.at, m.id`,
    [contactId],
  );
  return rows;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 60; i++) {
    await h.engine?.settle();
    if (await check()) return;
    await pause(250);
  }
}

async function talkedTo(who: { id: string; phone: string }): Promise<void> {
  const first = ok<{ id: string }>(await owner().call('conversations.send', { contactId: who.id, channel: 'sms', channelAccountId: numberId, body: 'Hello from Bayside Dental.' }), 'a first text');
  await until(() => Promise.resolve(textsTo(who.phone).length > 0));
  await chargedFor(first.id);
  await quiet();
}

describe('a workflow text with a file and the Wallet', () => {
  it('on an empty Wallet two Enrollments wait holding nothing, and once it holds money each text goes once and each is charged one MMS', async () => {
    const errors = h.unexpectedErrors.length;
    const sheet = await picture('whitening-aftercare.png');
    const send = sendStep([sheet.id]);
    const after = tagStep('whitening-sheet-sent');
    const wf = await live(h, manual([send, after]));
    const rosa = await person('Rosa', 'Delgado');
    const omar = await person('Omar', 'Haddad');
    const before = await wallet();
    const since = (await h.pools.migrator.query<{ t: string }>('SELECT now()::text AS t')).rows[0]?.t ?? '';
    const empty = await withEmptyWallet(h.pools.migrator, h.world.account('Harbor').id, async () => {
      const a = await enrolled(wf.id, rosa.id);
      const b = await enrolled(wf.id, omar.id);
      await pause(1_000);
      return {
        waiting: [entryOf(a, send)?.outcome, entryOf(b, send)?.outcome],
        held: (await wallet()).reserved - idle,
        carrier: textsTo(rosa.phone).length + textsTo(omar.phone).length,
        messages: (await messagesOf(rosa.id)).length + (await messagesOf(omar.id)).length,
        ids: [a.id, b.id],
        shown: `${shown(a)} ${shown(b)}`,
      };
    });
    await h.clock.advance(WALLET_RETRY_MS + MINUTE);
    const ended = [];
    for (const id of empty.ids) ended.push(await settled(id, (x) => x.status !== 'active'));
    const charged = [];
    for (const who of [rosa, omar]) {
      const messages = await messagesOf(who.id);
      charged.push(...(await Promise.all(messages.map((m) => chargedFor(m.id)))).flat().map((u) => `${u.item} ${u.quantity} ${u.outcome}`));
    }
    const held = await quiet();
    const spent = before.balance - (await wallet()).balance;
    expect(
      {
        empty: { waiting: empty.waiting, held: empty.held, carrier: empty.carrier, messages: empty.messages },
        statuses: ended.map((e) => e.status),
        carrier: [...textsTo(rosa.phone), ...textsTo(omar.phone)].map((t) => t.files),
        charged,
        spent,
        held: held - idle,
      },
      `${JSON.stringify((await h.pools.migrator.query('SELECT op_id, item, quantity::text, outcome, over_estimate::text FROM wallet.usage_event WHERE sub_account_id = $1 AND created_at >= $2', [h.world.subAccount('Acme').id, since])).rows)} ${empty.shown} then ${ended.map(shown).join(' ')}`,
    ).toEqual({
      empty: { waiting: ['waiting', 'waiting'], held: 0, carrier: 0, messages: 0 },
      statuses: ['finished', 'finished'],
      carrier: [1, 1],
      charged: ['mms.out 1 settled', 'mms.out 1 settled'],
      spent: 2 * (MMS + LOOKUP),
      held: 0,
    });
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);

  it("a file to a phone abroad goes as a text with a link; when the real link makes it a segment longer than the hold's guess, the Wallet charges the segments that went, and holds nothing after", async () => {
    const errors = h.unexpectedErrors.length;
    const sheet = await picture('implant-aftercare.png');
    const filler = 'Your aftercare sheet from Bayside Dental is linked below, please read it tonight and call us with questions. '.repeat(6);
    let body = '';
    for (let n = 20; n < 400 && body === ''; n++) {
      const words = filler.slice(0, n).trimEnd();
      const guess = (extra: number) => textSegments(`${words}\n${'x'.repeat(260 + extra)}`).segments;
      if (guess(0) < guess(1)) body = words;
    }
    must(body !== '', 'no words fill the guessed text to a segment edge');
    const ines = await person('Ines', 'Moreau', true);
    await talkedTo(ines);
    const before = await wallet();
    const send = sendStep([sheet.id], body);
    const wf = await live(h, manual([send, tagStep('aftercare-linked')]));
    const e = await enrolled(wf.id, ines.id);
    await settled(e.id, (x) => x.status !== 'active');
    const message = (await messagesOf(ines.id)).at(-1);
    must(message !== undefined, 'no message kept');
    const usage = await chargedFor(message.id);
    const went = textsTo(ines.phone).at(-1);
    must(went !== undefined, 'nothing reached the carrier');
    const link = went.body.split('\n').at(-1) ?? '';
    const held = usage[0]?.held ?? null;
    const { rows: guessed } = await h.pools.migrator.query<{ units: string; state: string; charged: string }>(
      `SELECT g.units::text AS units, g.state, (SELECT coalesce(sum(c.quantity), 0)::text FROM wallet.usage_event c WHERE c.reservation_id = g.id) AS charged
         FROM wallet.usage_event u JOIN wallet.reservation r ON r.id = u.reservation_id
         JOIN wallet.reservation g ON g.sub_account_id = r.sub_account_id AND r.op_id LIKE '%:' || g.id::text
        WHERE u.op_id LIKE '%' || $1 AND u.quantity > 0`,
      [message.id],
    );
    const guess = guessed[0];
    expect(
      {
        files: went.files,
        linkLonger: link.length > 260,
        guessBelow: guess !== undefined && Number(guess.units) < went.segments,
        guessGivenBack: guess !== undefined && guess.charged === '0' && guess.state !== 'held' && guess.state !== 'unknown',
        heldWhole: held === went.segments,
      },
      `link ${link.length} characters, guessed ${JSON.stringify(guessed)}, held ${String(held)}, went ${went.segments}`,
    ).toEqual({ files: 0, linkLonger: true, guessBelow: true, guessGivenBack: true, heldWhole: true });
    const reserved = await quiet();
    const spent = before.balance - (await wallet()).balance;
    expect({ charged: usage.map((u) => `${u.item} ${u.quantity}`), spent, held: reserved - idle }, JSON.stringify(usage)).toEqual({
      charged: [`sms.out.de ${went.segments}`],
      spent: went.segments * priced('sms.out.de', 1),
      held: 0,
    });
    const after = ok<{ id: string }>(await owner().call('conversations.send', { contactId: ines.id, channel: 'sms', channelAccountId: numberId, body: 'See you on Tuesday.' }), 'a plain text after');
    await until(() => Promise.resolve(textsTo(ines.phone).length === 3));
    expect({ carrier: textsTo(ines.phone).length, charged: (await chargedFor(after.id)).map((u) => `${u.item} ${u.quantity}`) }).toEqual({ carrier: 3, charged: ['sms.out.de 1'] });
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);

  it('a text with a file consent stops (Do Not Disturb) sends nothing, gives its hold back and charges nothing; the run goes on', async () => {
    const errors = h.unexpectedErrors.length;
    const sheet = await picture('crown-aftercare.png');
    const omar = await person('Omar', 'Haddad');
    ok(await owner().call('contacts.dnd.set', { id: omar.id, channels: 'all', on: true }), 'turning on Do Not Disturb');
    const send = sendStep([sheet.id]);
    const after = tagStep('crown-checked');
    const wf = await live(h, manual([send, after]));
    const before = await wallet();
    const e = await enrolled(wf.id, omar.id);
    const ended = await settled(e.id, (x) => x.status !== 'active');
    const reserved = await quiet();
    const messages = await messagesOf(omar.id);
    const kept = (await Promise.all(messages.map((m) => usageOf(m.id)))).flat();
    expect(
      { status: ended.status, send: entryOf(ended, send)?.outcome, after: entryOf(ended, after)?.outcome, carrier: textsTo(omar.phone).length, messages: messages.map((m) => m.status), held: reserved - idle, spent: before.balance - (await wallet()).balance, charged: kept.filter((u) => u.quantity > 0).length },
      shown(ended),
    ).toEqual({ status: 'finished', send: 'skipped', after: 'done', carrier: 0, messages: ['blocked'], held: 0, spent: 0, charged: 0 });
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

describe('a text the Wallet stopped, sent again', () => {
  async function stoppedThenAgain(who: { id: string; phone: string }, input: Record<string, unknown>, scheduled: boolean) {
    const errors = h.unexpectedErrors.length;
    const before = await wallet();
    const carrierBefore = textsTo(who.phone).length;
    const { id, stopped, againEmpty } = await withEmptyWallet(h.pools.migrator, h.world.account('Harbor').id, async () => {
      const earlier = new Set((await messagesOf(who.id)).map((m) => m.id));
      const sent = await owner().call('conversations.send', { contactId: who.id, channel: 'sms', channelAccountId: numberId, ...input, ...(scheduled ? { scheduledAt: new Date(h.clock.now() + 5 * MINUTE).toISOString() } : {}) });
      const messageId = sent.ok ? (sent.data as { id: string }).id : ((await messagesOf(who.id)).find((m) => !earlier.has(m.id))?.id ?? '');
      if (scheduled) await h.clock.advance(6 * MINUTE);
      await until(async () => (await messagesOf(who.id)).find((m) => m.id === messageId)?.status === 'blocked');
      const status = (await messagesOf(who.id)).find((m) => m.id === messageId)?.status;
      const again = await owner().call('conversations.messages.retry', { id: messageId });
      await until(async () => (await messagesOf(who.id)).find((m) => m.id === messageId)?.status === 'blocked');
      return { id: messageId, stopped: { send: said(sent), status }, againEmpty: { said: said(again), status: (await messagesOf(who.id)).find((m) => m.id === messageId)?.status, carrier: textsTo(who.phone).length - carrierBefore } };
    });
    must(id !== '', 'no message kept');
    const again = await owner().call('conversations.messages.retry', { id });
    await until(() => Promise.resolve(textsTo(who.phone).length > carrierBefore));
    const usage = await chargedFor(id);
    const twice = await owner().call('conversations.messages.retry', { id });
    await h.engine?.settle();
    await pause(500);
    await h.engine?.settle();
    const reserved = await quiet();
    const went = textsTo(who.phone).slice(carrierBefore);
    return {
      stopped,
      againEmpty,
      funded: { again: code(again), carrier: went.map((t) => t.files), twice: textsTo(who.phone).length - carrierBefore },
      went,
      usage: (await usageOf(id)).map((u) => `${u.item} ${u.quantity}`),
      firstUsage: usage,
      spent: before.balance - (await wallet()).balance,
      held: reserved - idle,
      said: `${said(again)} | ${said(twice)}`,
      internals: internals(errors),
    };
  }

  it('a scheduled text with no file the Wallet stopped as it was due, sent again once funded: it goes once, is charged its segments once, and nothing unexpected is logged', async () => {
    const lena = await person('Lena', 'Fischer');
    await talkedTo(lena);
    const run = await stoppedThenAgain(lena, { body: 'Your hygiene visit is tomorrow at 9:00.' }, true);
    const segments = run.went[0]?.segments ?? 0;
    expect({ stopped: run.stopped.status, funded: run.funded, usage: run.usage, spent: run.spent, held: run.held, internals: run.internals }, `${JSON.stringify(run.againEmpty)} ${run.said}`).toEqual({
      stopped: 'blocked',
      funded: { again: 'ok', carrier: [0], twice: 1 },
      usage: [`sms.out ${segments}`],
      spent: segments * SMS,
      held: 0,
      internals: [],
    });
  }, 4 * 60_000);

  for (const withFile of [false, true]) {
    it(`a text ${withFile ? 'with a library file' : 'with no file'} the Wallet stopped, sent again while still empty, then again once funded: it goes once, is charged once, and a further send-again sends nothing`, async () => {
      const ben = await person('Ben', 'Okafor');
      await talkedTo(ben);
      const input: Record<string, unknown> = { body: 'Your night guard is ready to collect.', ...(withFile ? { mediaFileIds: [(await picture('night-guard-care.png')).id] } : {}) };
      const run = await stoppedThenAgain(ben, input, false);
      const segments = run.went[0]?.segments ?? 0;
      expect(
        { stopped: run.stopped.status, againEmpty: { status: run.againEmpty.status, carrier: run.againEmpty.carrier }, funded: run.funded, usage: run.usage, spent: run.spent, held: run.held, internals: run.internals },
        `${JSON.stringify(run.stopped)} ${JSON.stringify(run.againEmpty)} ${run.said}`,
      ).toEqual({
        stopped: 'blocked',
        againEmpty: { status: 'blocked', carrier: 0 },
        funded: { again: 'ok', carrier: [withFile ? 1 : 0], twice: 1 },
        usage: [withFile ? 'mms.out 1' : `sms.out ${segments}`],
        spent: withFile ? MMS : segments * SMS,
        held: 0,
        internals: [],
      });
    }, 4 * 60_000);
  }
});

describe('a linked Record the reader may not see, in the step log', () => {
  it("regression: Kim, with no right in the object, finds neither the plan's name, its fee nor its id in the step log's list or export, nor through a later router that read the fee", async () => {
    const o = await customObject(h, { fields: [{ name: 'Stage', type: 'text' }, { name: 'Quoted fee', type: 'text' }] });
    const stage = o.fields.find((f) => f.name === 'Stage')?.key;
    const fee = o.fields.find((f) => f.name === 'Quoted fee')?.key;
    must(stage !== undefined && fee !== undefined, 'the fields');
    const label = ok<{ id: string }>(await owner().call('records.link-labels.create', { name: `treatment plan ${key('l')}`, fromKind: 'contact', toKind: o.kind }), 'a label');
    const rosa = await person('Rosa', 'Delgado');
    const plan = await objectRecord(h, o, { [stage]: 'Draft', [fee]: 'USD 8815.40 for six veneers' });
    ok(await owner().call('records.links.add', { fromId: rosa.id, toId: plan.id, labelId: label.id }), 'linking the plan');
    const update: Step = { id: key('update'), kind: 'update', target: { linked: { labelId: label.id, kind: o.kind } }, changes: [{ field: stage, op: 'set', value: 'Approved' }] };
    const router: Step = { id: key('router'), kind: 'router', value: `{{steps.${update.id}.fields.${fee}}}`, branches: [{ id: 'gold', name: 'Gold plan', values: ['Gold plan'], next: null }] };
    const wf = await live(h, manual([update, router]));
    const e = await enrolled(wf.id, rosa.id);
    const ownerSees = JSON.stringify(e.log);
    expect({ update: entryOf(e, update)?.outcome, router: entryOf(e, router)?.outcome, feeInLog: ownerSees.includes('8815.40') }, shown(e)).toEqual({ update: 'done', router: 'skipped', feeInLog: true });
    const rights = { ...every(['contacts', 'notes', 'workflows']), 'custom-objects': [...STAFF_ACTIONS] };
    await asRole(h, 'Kim', { rights }, async () => {
      const kim = rest(h, 'Kim');
      expect(code(await kim.call('custom-objects.records.get', { id: plan.id })), 'guard: Kim may not read the plan').not.toBe('ok');
      const reads = {
        enrollment: JSON.stringify(await kim.call('workflows.enrollments.get', { id: e.id })),
        list: JSON.stringify(await kim.call('workflows.logs.list', { workflowId: wf.id })),
        export: JSON.stringify(await kim.call('workflows.logs.export', { workflowId: wf.id })),
      };
      expect(reads.export, 'guard: the export answered').toContain('Executed on');
      const found = Object.fromEntries(Object.entries(reads).map(([read, text]) => [read, { name: text.includes(plan.name), fee: text.includes('8815.40'), id: text.includes(plan.id) }]));
      const none = { name: false, fee: false, id: false };
      expect(found, JSON.stringify(reads).slice(0, 2_000)).toEqual({ enrollment: none, list: none, export: none });
    });
  }, 3 * 60_000);
});

describe('a Task a workflow step gives, to an "assigned to me only" reader', () => {
  it("Kim, who owns Rosa, finds nothing of the Task given to Sam in the Enrollment, the step log's list and export, or Rosa's Activity; the Task given to her shows", async () => {
    const kimId = h.world.user('Kim').id;
    const samId = h.world.user('Sam').id;
    const rosa = await person('Rosa', 'Delgado');
    ok(await owner().call('records.owner.set', { recordId: rosa.id, ownerId: kimId }), 'Kim owns Rosa');
    const toSam: Step = { id: key('task'), kind: 'task', title: 'Review the veneer quote with the lab', description: 'Lab quote reference VQ-55821, margin 41 percent', assignee: { userId: samId } };
    const toKim: Step = { id: key('task'), kind: 'task', title: 'Confirm the X-ray appointment', assignee: { userId: kimId } };
    const wf = await live(h, manual([toSam, toKim]));
    const e = await enrolled(wf.id, rosa.id);
    const idOf = (step: Step) => (entryOf(e, step)?.output as { id?: string } | null | undefined)?.id ?? '';
    const [samTask, kimTask] = [idOf(toSam), idOf(toKim)];
    expect({ sam: entryOf(e, toSam)?.outcome, kim: entryOf(e, toKim)?.outcome, ids: samTask !== '' && kimTask !== '' }, shown(e)).toEqual({ sam: 'done', kim: 'done', ids: true });
    await asRole(h, 'Kim', { rights: every(['contacts', 'notes', 'workflows', 'tasks']), onlyAssigned: true }, async () => {
      const kim = rest(h, 'Kim');
      expect({ sam: code(await kim.call('tasks.get', { id: samTask })), kim: code(await kim.call('tasks.get', { id: kimTask })), rosa: code(await kim.call('contacts.get', { id: rosa.id })) }, 'guard: what Kim may read').toEqual({
        sam: 'not_found',
        kim: 'ok',
        rosa: 'ok',
      });
      const reads = {
        enrollment: JSON.stringify(await kim.call('workflows.enrollments.get', { id: e.id })),
        list: JSON.stringify(await kim.call('workflows.logs.list', { workflowId: wf.id })),
        export: JSON.stringify(await kim.call('workflows.logs.export', { workflowId: wf.id })),
        activity: JSON.stringify(await kim.call('activity-log.list', { recordId: rosa.id })),
      };
      const found = Object.fromEntries(Object.entries(reads).map(([read, text]) => [read, { samTask: text.includes(samTask) || text.includes('VQ-55821') }]));
      expect(found, JSON.stringify(reads).slice(0, 2_000)).toEqual({ enrollment: { samTask: false }, list: { samTask: false }, export: { samTask: false }, activity: { samTask: false } });
      expect({ enrollment: reads.enrollment.includes(kimTask), list: reads.list.includes(kimTask) }, 'the Task given to Kim shows her').toEqual({ enrollment: true, list: true });
    });
  }, 3 * 60_000);
});

async function fakeAdAccount(subAccount: string): Promise<string> {
  const { code: grant } = h.fakes.marketing.ads.code({ accounts: 1 });
  const out = ok<{ adAccount: { id: string } | null }>(await rest(h, `${subAccount} Admin`, subAccount).call('ad-accounts.connect', { network: 'fake-ads', code: grant }), 'connecting the fake ad account');
  must(out.adAccount !== null, 'an ad account was connected');
  return out.adAccount.id;
}

async function objectsOf(subAccount: string, staff: string) {
  const d = owner(subAccount);
  const contact = ok<{ id: string }>(await d.call('contacts.create', { firstName: 'Ines', lastName: 'Moreau', email: `ines.${key('p')}@harbourdental.example` }), 'a Contact').id;
  const label = ok<{ id: string }>(await d.call('records.link-labels.create', { name: `referred by ${key('l')}`, fromKind: 'contact', toKind: 'contact' }), 'a label').id;
  const value = ok<{ id: string }>(await d.call('custom-values.create', { name: `Front desk hours ${key('v')}`, value: '8 to 6' }), 'a custom value').id;
  const pipeline = ok<{ id: string; stages: { id: string }[] }>(await d.call('pipelines.create', { name: `Veneers ${key('p')}`, stages: [{ name: 'Consultation' }] }), 'a pipeline');
  const opportunity = ok<{ id: string }>(await d.call('opportunities.create', { name: 'Ines Moreau veneers', pipelineId: pipeline.id, stageId: pipeline.stages[0]?.id, contactId: contact }), 'an Opportunity').id;
  return { contact, label, value, opportunity, adAccount: await fakeAdAccount(subAccount), user: h.world.user(staff).id };
}
type Objects = Awaited<ReturnType<typeof objectsOf>>;

const tool = (name: string, input: Record<string, unknown>): Step => ({ id: key('tool'), kind: 'tool', tool: name, input });

function marked(own: Objects, x: Objects): Record<string, { step: Step; field: string }> {
  const out: Record<string, { step: Step; field: string }> = {};
  const add = (name: string, toolName: string, input: Record<string, unknown>, field: string) => {
    out[name] = { step: tool(toolName, input), field };
  };
  add('records.owner.set recordId', 'records.owner.set', { recordId: x.contact, ownerId: own.user }, 'recordId');
  add('records.owner.set ownerId', 'records.owner.set', { recordId: own.contact, ownerId: x.user }, 'ownerId');
  add('records.followers.add userIds', 'records.followers.add', { recordId: own.contact, userIds: [own.user, x.user] }, 'userIds.1');
  add('records.followers.remove userIds', 'records.followers.remove', { recordId: own.contact, userIds: [x.user] }, 'userIds.0');
  add('records.followers.add recordId', 'records.followers.add', { recordId: x.contact, userIds: [own.user] }, 'recordId');
  add('opportunities.owner.set recordId', 'opportunities.owner.set', { recordId: x.opportunity, ownerId: own.user }, 'recordId');
  add('opportunities.owner.set ownerId', 'opportunities.owner.set', { recordId: own.opportunity, ownerId: x.user }, 'ownerId');
  add('opportunities.followers.add userIds', 'opportunities.followers.add', { recordId: own.opportunity, userIds: [x.user] }, 'userIds.0');
  add('opportunities.followers.remove recordId', 'opportunities.followers.remove', { recordId: x.opportunity, userIds: [own.user] }, 'recordId');
  add('records.links.add fromId', 'records.links.add', { fromId: x.contact, toId: own.contact, labelId: own.label }, 'fromId');
  add('records.links.add toId', 'records.links.add', { fromId: '{{record.id}}', toId: x.contact, labelId: own.label }, 'toId');
  add('records.links.add labelId', 'records.links.add', { fromId: '{{record.id}}', toId: own.contact, labelId: x.label }, 'labelId');
  add('custom-values.update id', 'custom-values.update', { id: x.value, value: 'Closed for the holiday' }, 'id');
  add('ad-conversions.send adAccountId', 'ad-conversions.send', { adAccountId: x.adAccount, contactId: own.contact, name: 'Lead' }, 'adAccountId');
  add('ad-conversions.send contactId', 'ad-conversions.send', { adAccountId: own.adAccount, contactId: x.contact, name: 'Lead' }, 'contactId');
  return out;
}

const ownSteps = (own: Objects): Step[] => [
  tool('records.owner.set', { recordId: own.contact, ownerId: own.user }),
  tool('records.followers.add', { recordId: own.contact, userIds: [own.user] }),
  tool('records.followers.remove', { recordId: own.contact, userIds: [own.user] }),
  tool('opportunities.owner.set', { recordId: own.opportunity, ownerId: own.user }),
  tool('opportunities.followers.add', { recordId: own.opportunity, userIds: [own.user] }),
  tool('records.links.add', { fromId: '{{record.id}}', toId: own.contact, labelId: own.label }),
  tool('custom-values.update', { id: own.value, value: 'Open late on Thursdays' }),
  tool('ad-conversions.send', { adAccountId: own.adAccount, contactId: own.contact, name: 'Lead' }),
];

describe("another Sub-account's ids in a tool step's input", () => {
  let acme: Objects;
  let birch: Objects;
  beforeAll(async () => {
    acme = await objectsOf('Acme', 'Kim');
    birch = await objectsOf('Birch', 'Birch Admin');
  }, 5 * 60_000);

  it("each newly marked field naming Birch's object is refused at the publish with that field named, and nothing else", async () => {
    const got: Record<string, string> = {};
    for (const [name, { step, field }] of Object.entries(marked(acme, birch))) {
      const wf = await draft(h, manual([step]));
      const published = await owner().call('workflows.publish', { id: wf.id });
      const fields = published.ok ? 'published' : (published.error.fields ?? []).map((f) => f.path).join(' ');
      got[name] = fields === `steps.${step.id}.input.${field}` ? 'refused at its field' : `${fields} (${said(published).slice(0, 200)})`;
    }
    expect(Object.entries(got).filter(([, v]) => v !== 'refused at its field'), JSON.stringify(got)).toEqual([]);
  }, 8 * 60_000);

  it("the same fields naming Acme's own objects publish, and run done on a Contact", async () => {
    const errors = h.unexpectedErrors.length;
    const steps = ownSteps(acme);
    const wf = await draft(h, manual(steps));
    const published = await owner().call('workflows.publish', { id: wf.id });
    expect(said(published)).toBe('ok');
    const rosa = await person('Rosa', 'Delgado');
    const e = await enrolled(wf.id, rosa.id);
    const notDone = steps.map((s) => [typeof s['tool'] === 'string' ? s['tool'] : s.kind, entryOf(e, s)?.outcome, entryOf(e, s)?.reason]).filter(([, outcome]) => outcome !== 'done');
    expect(notDone, shown(e)).toEqual([]);
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);

  it('a Contact of Acme in the trash, named as a link\'s other side, is refused at the publish as deleted', async () => {
    const gone = await person('Omar', 'Haddad');
    ok(await owner().call('contacts.delete', { id: gone.id }), 'moving Omar to the trash');
    const step = tool('records.links.add', { fromId: '{{record.id}}', toId: gone.id, labelId: acme.label });
    const wf = await draft(h, manual([step]));
    const published = await owner().call('workflows.publish', { id: wf.id });
    expect({ code: code(published), fields: published.ok ? [] : (published.error.fields ?? []).map((f) => f.path), deleted: said(published).includes('deleted') }, said(published)).toEqual({
      code: 'invalid_input',
      fields: [`steps.${step.id}.input.toId`],
      deleted: true,
    });
  }, 3 * 60_000);

  it("a workflow naming Acme's objects in its tool steps, copied into Birch, does not go live there naming them", async () => {
    const steps = ownSteps(acme);
    const wf = await draft(h, manual(steps));
    const copy = await owner(null).call('workflows.copy', { id: wf.id, toSubAccountId: h.world.subAccount('Birch').id });
    must(copy.ok, `copying into Birch: ${said(copy)}`);
    const copied = (copy.data as { id: string }).id;
    const published = await owner('Birch').call('workflows.publish', { id: copied });
    const text = said(published);
    const named = [acme.contact, acme.label, acme.value, acme.opportunity, acme.adAccount, acme.user].filter((id) => JSON.stringify(published).includes(id) || text.includes(id));
    expect({ published: published.ok, problems: published.ok ? 0 : (published.error.fields ?? []).length >= steps.length }, `${text.slice(0, 600)} names ${named.length}`).toEqual({ published: false, problems: true });
  }, 3 * 60_000);
});
