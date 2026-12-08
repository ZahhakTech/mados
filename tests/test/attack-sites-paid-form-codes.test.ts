// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { connectNumber } from './attack-conversations.ts';
import { CARD, OWNER, code, ok, payAccount, rest } from './attack-payments.ts';

let h: Harness;
const LONG = 8 * 60_000;
const TAG = randomUUID().slice(0, 6);
const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);

let formId = '';
let visits = 0;
const base = 2000 + (Date.now() % 7000);
let numbers = 0;
const freshPhone = () => `+1415555${String((base + numbers++) % 10_000).padStart(4, '0')}`;
const freshEmail = (who: string) => `${who}.${TAG}${numbers++}@example.com`.toLowerCase();

const visitorDriver = (): Driver => h.visitor({ address: `203.0.113.${(visits++ % 200) + 20}`, brand: 'Harbor Digital', subAccount: 'Acme' }).driver;

async function member(firstName: string, lastName: string, values: { email?: string; phone?: string }, subAccount = 'Acme'): Promise<string> {
  return ok<{ id: string }>(await owner(subAccount).call('contacts.create', { firstName, lastName, ...values }), `adding ${firstName} ${lastName}`).id;
}

interface Bought {
  codesTo: string[];
  codeContacts: string[];
  textedByReport: string[];
  codesByReport: number;
  submit: string;
  paid: string;
  buyer: string | null;
  submission: string | null;
}

interface Answers {
  email: string;
  phone: string;
  emergency?: string;
}

async function buy(answers: Answers, between: () => Promise<void> = () => Promise.resolve()): Promise<Bought> {
  const visitor = visitorDriver();
  const gift = { amountMicros: 25_000_000, currency: 'USD' };
  const mark = h.fakes.sms.sent.length;
  const asked = await visitor.call('sites.forms.submit', { formId, answers: { ...answers, gift } });
  await h.engine?.settle();
  const texts = h.fakes.sms.sent.slice(mark);
  const codeText = texts.find((m) => /is your code/.test(m.body));
  const typed = /(\d{6}) is your code/.exec(codeText?.body ?? '')?.[1] ?? '';
  const codeRows = await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id::text FROM sites_phone_codes WHERE form_id = $1 AND phone = $2 ORDER BY created_at', [formId, answers.phone.replace(/[^0-9+]/g, '')]);
  const afterCode = h.fakes.sms.sent.length;
  const codesBefore = (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM sites_phone_codes WHERE form_id = $1', [formId])).rows[0]?.n ?? 0;
  const submitted = await visitor.call('sites.forms.submit', { formId, answers: { ...answers, gift }, phoneCode: typed });
  const checkoutId = submitted.ok ? (submitted.data as { checkoutId: string | null }).checkoutId : null;
  await between();
  const paid = checkoutId === null ? null : await visitor.call('payments.checkouts.complete', { id: checkoutId, card: CARD });
  await h.engine?.settle();
  const buyer = checkoutId === null ? null : ((await h.pools.admin.query<{ c: string | null }>('SELECT contact_id::text AS c FROM payments.checkouts WHERE id = $1', [checkoutId])).rows[0]?.c ?? null);
  const submission =
    checkoutId === null
      ? null
      : ((await h.pools.admin.query<{ c: string | null }>('SELECT s.contact_id::text AS c FROM sites_form_checkouts w JOIN sites_submissions s ON s.sub_account_id = w.sub_account_id AND s.id = w.id WHERE w.checkout_id = $1', [checkoutId])).rows[0]?.c ?? null);
  return {
    codesTo: texts.filter((m) => /is your code/.test(m.body)).map((m) => m.to),
    codeContacts: codeRows.rows.map((r) => r.contact_id),
    textedByReport: h.fakes.sms.sent.slice(afterCode).map((m) => m.to),
    codesByReport: ((await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM sites_phone_codes WHERE form_id = $1', [formId])).rows[0]?.n ?? 0) - codesBefore,
    submit: `${code(asked)} then ${submitted.ok ? (submitted.data as { status: string }).status : code(submitted)}`,
    paid: paid === null ? 'no checkout' : paid.ok ? ((paid.data as { order: { status: string } | null }).order?.status ?? 'no order') : code(paid),
    buyer,
    submission,
  };
}

const seen = {
  plain: { b: '', phone: '', x: '', xPhone: '', got: null as Bought | null },
  named: { x: '', xPhone: '', phone: '', got: null as Bought | null },
  birch: { theirs: '', phone: '', got: null as Bought | null, codeOnAcme: false },
  merged: { gone: '', kept: '', phone: '', got: null as Bought | null },
  mergedBetween: { b: '', k: '', phone: '', got: null as Bought | null },
};

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await connectNumber(h, 'Acme');
  const account = await payAccount(h);
  const made = ok<{ id: string }>(
    await rest(h, 'Sam').call('sites.forms.create', {
      name: `Class pass ${TAG}`,
      paymentAccountId: account.id,
      fields: [
        { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
        { key: 'phone', label: 'Mobile', type: 'phone', required: true, verify: true, mapTo: 'contact.phone' },
        { key: 'emergency', label: 'Emergency contact phone', type: 'phone' },
        { key: 'gift', label: 'Class pass', type: 'payment', payment: { donation: { minimum: { amountMicros: 5_000_000, currency: 'USD' } } } },
      ],
    }),
    'a class pass form that checks the mobile by text',
  );
  formId = made.id;
  ok(await rest(h, 'Sam').call('sites.forms.update', { id: formId, publish: true }), 'publishing it');

  const phone = freshPhone();
  const xPhone = freshPhone();
  const bEmail = freshEmail('beatrix');
  const b = await member('Beatrix', 'Holm', { email: bEmail, phone });
  const x = await member('Xavier', 'Lund', { email: freshEmail('xavier'), phone: xPhone });
  seen.plain = { b, phone, x, xPhone, got: await buy({ email: bEmail, phone, emergency: xPhone }) };

  const namedPhone = freshPhone();
  const xEmail = freshEmail('xenia');
  const xenia = await member('Xenia', 'Moss', { email: xEmail, phone: freshPhone() });
  const xeniaPhone = (await h.pools.admin.query<{ p: string }>('SELECT phone AS p FROM contacts WHERE id = $1', [xenia])).rows[0]?.p ?? '';
  seen.named = { x: xenia, xPhone: xeniaPhone, phone: namedPhone, got: await buy({ email: xEmail, phone: namedPhone }) };

  const shared = freshPhone();
  const theirs = await member('Torvald', 'Nygaard', { email: freshEmail('torvald'), phone: shared }, 'Birch');
  const got = await buy({ email: freshEmail('tamsin'), phone: shared });
  const codeOn = got.codeContacts[0];
  seen.birch = {
    theirs,
    phone: shared,
    got,
    codeOnAcme: codeOn !== undefined && (await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM records r JOIN sub_accounts s ON s.id = r.sub_account_id WHERE r.id = $1 AND s.name = 'Acme'", [codeOn])).rows[0]?.n === 1,
  };

  const oldPhone = freshPhone();
  const gone = await member('Ottilie', 'Vance', { email: freshEmail('ottilie'), phone: oldPhone });
  const kept = await member('Ottilie', 'Vance-Reid', { email: freshEmail('ottilie.reid') });
  ok(await owner().call('contacts.merge.apply', { keepId: kept, mergeId: gone }), 'merging her old record into her new one');
  seen.merged = { gone, kept, phone: oldPhone, got: await buy({ email: freshEmail('ottilie.new'), phone: oldPhone }) };

  const betweenPhone = freshPhone();
  const bEmail2 = freshEmail('greta');
  const greta = await member('Greta', 'Sorensen', { email: bEmail2, phone: betweenPhone });
  const gretaKept = await member('Greta', 'Sorensen-Hale', { email: freshEmail('greta.hale') });
  seen.mergedBetween = {
    b: greta,
    k: gretaKept,
    phone: betweenPhone,
    got: await buy({ email: bEmail2, phone: betweenPhone }, async () => {
      ok(await owner().call('contacts.merge.apply', { keepId: gretaKept, mergeId: greta }), 'merging Greta into her other record before she pays');
    }),
  };
}, LONG);

afterAll(async () => {
  await h?.close();
});

describe('a paid form that checks the mobile by a texted code, through the report of its payment', () => {
  it('the scenes: each asked for a code, took it, and its checkout was paid', () => {
    const scene = (g: Bought | null) => g && { submit: g.submit, paid: g.paid };
    const fine = { submit: 'ok then awaiting-payment', paid: 'paid' };
    expect({
      plain: scene(seen.plain.got),
      named: scene(seen.named.got),
      birch: scene(seen.birch.got),
      merged: scene(seen.merged.got),
      mergedBetween: scene(seen.mergedBetween.got),
    }).toEqual({ plain: fine, named: fine, birch: fine, merged: fine, mergedBetween: fine });
  });

  it("the buyer's code goes only to her mobile, logged on her, never to the member her emergency field names; the checkout and the submission are hers", () => {
    const g = seen.plain.got;
    expect({ to: g?.codesTo, on: g?.codeContacts, buyer: g?.buyer, submission: g?.submission }).toEqual({ to: [seen.plain.phone], on: [seen.plain.b], buyer: seen.plain.b, submission: seen.plain.b });
  });

  it('a code goes to the mobile typed, never to the member whose email the form names nor to her number, and is not logged on her', () => {
    const g = seen.named.got;
    expect({ to: g?.codesTo, toHer: g?.codesTo.includes(seen.named.xPhone), onHer: g?.codeContacts.includes(seen.named.x) }).toEqual({ to: [seen.named.phone], toHer: false, onHer: false });
  });

  it("a code to a number another Sub-account's Contact holds is logged on an Acme Contact, never on Birch's", () => {
    const g = seen.birch.got;
    expect({ onBirch: g?.codeContacts.includes(seen.birch.theirs), onAcme: seen.birch.codeOnAcme, to: g?.codesTo }).toEqual({ onBirch: false, onAcme: true, to: [seen.birch.phone] });
  });

  it('a code to the old mobile of a member merged away is never logged on the record merged away', () => {
    const g = seen.merged.got;
    expect({ onGone: g?.codeContacts.includes(seen.merged.gone), to: g?.codesTo }).toEqual({ onGone: false, to: [seen.merged.phone] });
  });

  it('the report of each payment texts no code and sends nothing to any phone', () => {
    const quiet = (g: Bought | null) => g && { texted: g.textedByReport, codes: g.codesByReport };
    const none = { texted: [], codes: 0 };
    expect({
      plain: quiet(seen.plain.got),
      named: quiet(seen.named.got),
      birch: quiet(seen.birch.got),
      merged: quiet(seen.merged.got),
      mergedBetween: quiet(seen.mergedBetween.got),
    }).toEqual({ plain: none, named: none, birch: none, merged: none, mergedBetween: none });
  });

  it('a buyer merged away between her code and her payment: the checkout follows her to the kept member', () => {
    expect(seen.mergedBetween.got?.buyer).toBe(seen.mergedBetween.k);
  });

  it('regression: a buyer merged away between her code and her payment: the submission the report saves names the kept member, never her', () => {
    expect(seen.mergedBetween.got?.submission).toBe(seen.mergedBetween.k);
  });
});
