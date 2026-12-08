// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { CARD, OWNER, ok, payAccount, rest } from './attack-payments.ts';

let h: Harness;
const LONG = 8 * 60_000;
const TAG = randomUUID().slice(0, 6);
const owner = () => rest(h, OWNER, 'Acme');
let formId = '';
let visits = 0;
let made = 0;
const freshEmail = (who: string) => `${who}.${TAG}${made++}@example.com`.toLowerCase();
const visitorDriver = (): Driver => h.visitor({ address: `198.51.100.${(visits++ % 200) + 20}`, brand: 'Harbor Digital', subAccount: 'Acme' }).driver;
const said = (o: Outcome) => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const account = await payAccount(h);
  formId = ok<{ id: string }>(
    await rest(h, 'Sam').call('sites.forms.create', {
      name: `Drop-in class ${TAG}`,
      paymentAccountId: account.id,
      fields: [
        { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
        { key: 'gift', label: 'Drop-in class', type: 'payment', payment: { donation: { minimum: { amountMicros: 5_000_000, currency: 'USD' } } } },
      ],
    }),
    'a drop-in class form that takes a payment',
  ).id;
  ok(await rest(h, 'Sam').call('sites.forms.update', { id: formId, publish: true }), 'publishing it');
}, LONG);
afterAll(async () => {
  await h?.close();
});

async function twoRecords(first: string): Promise<{ b: string; k: string; email: string }> {
  const email = freshEmail(first.toLowerCase());
  const b = ok<{ id: string }>(await owner().call('contacts.create', { firstName: first, lastName: 'Lindgren', email }), `adding ${first}`).id;
  const k = ok<{ id: string }>(await owner().call('contacts.create', { firstName: first, lastName: 'Lindgren-Aho', email: freshEmail(`${first.toLowerCase()}.aho`) }), `adding ${first}'s other record`).id;
  return { b, k, email };
}

async function submitted(email: string): Promise<{ checkoutId: string; rowId: string; visitor: Driver }> {
  const visitor = visitorDriver();
  const out = ok<{ checkoutId: string | null; status: string }>(await visitor.call('sites.forms.submit', { formId, answers: { email, gift: { amountMicros: 20_000_000, currency: 'USD' } } }), 'submitting the form');
  if (out.checkoutId === null) throw new Error(`the form answered no checkout (${out.status})`);
  const row = (await h.pools.admin.query<{ id: string }>('SELECT id::text FROM sites_form_checkouts WHERE checkout_id = $1', [out.checkoutId])).rows[0];
  if (!row) throw new Error('the form kept no waiting row');
  return { checkoutId: out.checkoutId, rowId: row.id, visitor };
}

async function where(rowId: string): Promise<{ row: string | null; version: number; submission: string | null }> {
  const { rows } = await h.pools.admin.query<{ row: string | null; version: string; submission: string | null }>(
    `SELECT w.contact_id::text AS row, w.version::text AS version, s.contact_id::text AS submission
       FROM sites_form_checkouts w LEFT JOIN sites_submissions s ON s.sub_account_id = w.sub_account_id AND s.id = w.id WHERE w.id = $1`,
    [rowId],
  );
  const r = rows[0];
  return { row: r?.row ?? null, version: Number(r?.version ?? -1), submission: r?.submission ?? null };
}

async function pay(visitor: Driver, checkoutId: string): Promise<string> {
  const paid = await visitor.call('payments.checkouts.complete', { id: checkoutId, card: CARD });
  await h.engine?.settle();
  return paid.ok ? ((paid.data as { order: { status: string } | null }).order?.status ?? 'no order') : said(paid);
}

async function merged(k: string, b: string): Promise<string> {
  const out = await owner().call('contacts.merge.apply', { keepId: k, mergeId: b });
  const entryId = out.ok ? out.operation?.entryId : undefined;
  if (entryId === undefined) throw new Error(`the merge answered no entry: ${said(out)}`);
  return entryId;
}

async function checkoutLines(entryId: string): Promise<{ recordId: string; before: unknown; after: unknown }[]> {
  const { rows } = await h.pools.admin.query<{ recordId: string; before: unknown; after: unknown }>(
    "SELECT record_id::text AS \"recordId\", before, after FROM activity_log_lines WHERE entry_id = $1 AND record_kind = 'sites-form-checkout' ORDER BY line",
    [entryId],
  );
  return rows;
}

async function undo(entryId: string): Promise<{ conflicts: { recordId?: string; reason?: string }[] } | string> {
  const out = await owner().call('activity-log.undo', { entryId });
  return out.ok ? { conflicts: (out.data as { conflicts: { recordId?: string; reason?: string }[] }).conflicts } : said(out);
}

describe("a member merged while her form's answers wait for their payment", () => {
  it('the merge moves the waiting row on one line holding the Contact alone; undone before the payment, the row goes back and the submission the report saves names her', async () => {
    const { b, k, email } = await twoRecords('Astrid');
    const s = await submitted(email);
    const before = await where(s.rowId);
    const entryId = await merged(k, b);
    const moved = await where(s.rowId);
    const lines = await checkoutLines(entryId);
    const undone = await undo(entryId);
    const back = await where(s.rowId);
    const paid = await pay(s.visitor, s.checkoutId);
    const after = await where(s.rowId);
    expect({
      before: before.row === b,
      moved: moved.row === k,
      lines: lines.map((l) => ({ recordId: l.recordId === s.rowId, before: l.before, after: l.after })),
      undone,
      back: back.row === b,
      paid,
      after: { row: after.row === b, submission: after.submission === b },
    }).toEqual({
      before: true,
      moved: true,
      lines: [{ recordId: true, before: { contactId: b }, after: { contactId: k } }],
      undone: { conflicts: [] },
      back: true,
      paid: 'paid',
      after: { row: true, submission: true },
    });
  }, LONG);

  it('merged, paid (the report saving the submission on the kept member), then undone: the undo is refused whole (a checkout it moved was paid since), nothing goes back, and the row and its submission stay on the kept member', async () => {
    const { b, k, email } = await twoRecords('Britta');
    const s = await submitted(email);
    const entryId = await merged(k, b);
    const paid = await pay(s.visitor, s.checkoutId);
    const afterPay = await where(s.rowId);
    const undone = await undo(entryId);
    const after = await where(s.rowId);
    const refused = typeof undone === 'string' ? [undone.startsWith('invalid_input:'), /checkout moved with it changed since/.test(undone), /Nothing was put back/.test(undone)] : undone;
    expect({ paid, afterPay: { row: afterPay.row === k, submission: afterPay.submission === k }, refused, after: { row: after.row === k, submission: after.submission === k, version: after.version === afterPay.version } }, JSON.stringify(undone)).toEqual({
      paid: 'paid',
      afterPay: { row: true, submission: true },
      refused: [true, true, true],
      after: { row: true, submission: true, version: true },
    });
  }, LONG);

  it('a row paid before the merge moves with its submission, and both go back on undo', async () => {
    const { b, k, email } = await twoRecords('Cecilia');
    const s = await submitted(email);
    const paid = await pay(s.visitor, s.checkoutId);
    const before = await where(s.rowId);
    const entryId = await merged(k, b);
    const moved = await where(s.rowId);
    const lines = await checkoutLines(entryId);
    const undone = await undo(entryId);
    const back = await where(s.rowId);
    expect({
      paid,
      before: { row: before.row === b, submission: before.submission === b },
      moved: { row: moved.row === k, submission: moved.submission === k },
      lines: lines.map((l) => ({ recordId: l.recordId === s.rowId, before: l.before, after: l.after })),
      undone,
      back: { row: back.row === b, submission: back.submission === b },
    }).toEqual({
      paid: 'paid',
      before: { row: true, submission: true },
      moved: { row: true, submission: true },
      lines: [{ recordId: true, before: { contactId: b }, after: { contactId: k } }],
      undone: { conflicts: [] },
      back: { row: true, submission: true },
    });
  }, LONG);

  it('two waiting rows of the merged member: one line each, the Contact alone', async () => {
    const { b, k, email } = await twoRecords('Dagny');
    const first = await submitted(email);
    const second = await submitted(email);
    const entryId = await merged(k, b);
    const lines = await checkoutLines(entryId);
    expect({
      lines: lines.map((l) => ({ before: l.before, after: l.after })),
      records: lines.map((l) => l.recordId).sort(),
      rows: [(await where(first.rowId)).row === k, (await where(second.rowId)).row === k],
    }).toEqual({
      lines: [
        { before: { contactId: b }, after: { contactId: k } },
        { before: { contactId: b }, after: { contactId: k } },
      ],
      records: [first.rowId, second.rowId].sort(),
      rows: [true, true],
    });
  }, LONG);

  it('a merge fired at once with the payment and its report, over rounds: no deadlock broken, the row and its submission each on the kept member', async () => {
    const start = await deadlocksAtStart(h);
    const rounds: unknown[] = [];
    const offsets = [0, 15, 40, 120, 300, 600];
    for (const [i, after] of offsets.entries()) {
      const { b, k, email } = await twoRecords(`Elin${i}`);
      const s = await submitted(email);
      const [paid, merge] = await Promise.all([
        s.visitor.call('payments.checkouts.complete', { id: s.checkoutId, card: CARD }),
        pause(after).then(() => owner().call('contacts.merge.apply', { keepId: k, mergeId: b })),
      ]);
      await h.engine?.settle();
      const end = await where(s.rowId);
      rounds.push({ after, paid: said(paid), merge: said(merge), row: end.row === k ? 'kept' : end.row === b ? 'merged away' : end.row, submission: end.submission === k ? 'kept' : end.submission === b ? 'merged away' : end.submission });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`SITES-FORM-CHECKOUT-MERGE ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds }).toEqual({ deadlocks: 0, rounds: offsets.map((after) => ({ after, paid: 'ok', merge: 'ok', row: 'kept', submission: 'kept' })) });
  }, LONG);
});
