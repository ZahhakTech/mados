// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, OWNER, code, ok, rest, said, tokenOf, usd, visitor, type Money } from './attack-payments.ts';
import { DAY, bootLifecycle, person, plan, type Person } from './attack-payments-lifecycle.ts';

interface Line {
  description: string;
  taxRateBps: number;
  tax: Money;
  total: Money;
}
interface Attachment {
  fileId: string;
  name: string;
  contentType: string;
  size: number;
}
interface Inv {
  id: string;
  number: string;
  status: string;
  contactId: string;
  lines: Line[];
  tax: Money;
  total: Money;
  amountDue: Money;
  issuedOn: string;
  dueOn: string;
  allowPartial: boolean;
  terms: string | null;
  payUrl: string;
  automaticTax: boolean | null;
  tips: { percentBps: number[] | null; amounts: Money[] | null } | null;
  attachments: Attachment[];
}
interface Invoicing {
  business: { name: string | null; logoUrl: string | null; address: string | null; phone: string | null; website: string | null };
  sender: { fromName: string | null; fromEmail: string | null; fromNumber: string | null };
  invoices: { title: string | null; terms: string | null; prefix: string; dueDays: number };
  estimates: { title: string | null; terms: string | null; prefix: string; expiryDays: number | null };
  partialPayments: { allowed: boolean; minimumBps: number | null };
  tips: { percentBps: number[] | null; amounts: Money[] | null } | null;
  receipts: { title: string | null; prefix: string | null; startNumber: number | null; subject: string | null };
}

let h: Harness;
let who: Person;
let theirs: Person;
beforeAll(async () => {
  h = await bootLifecycle();
  who = await person(h, 'Marguerite', 'Delacroix');
  theirs = await person(h, 'Ansel', 'Brennan', 'Birch');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const mcp = () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
const cli = () => h.as(OWNER, { subAccount: 'Acme' }).driver('cli');
const day = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
const cents = (m: Money | null | undefined) => (m ? m.amountMicros / 10_000 : null);
const line = (description: string, dollars: number, extra: Record<string, unknown> = {}) => ({ description, unitAmount: usd(dollars), quantity: 1, ...extra });
const draft = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}, contactId = who.id, by = owner()): Promise<Outcome> => by.call('payments.invoices.create', { contactId, lines, ...extra });
const read = async (id: string, subAccount = 'Acme') => ok<{ invoices: Inv[] }>(await owner(subAccount).call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices.find((i) => i.id === id) as Inv;
const sendQuiet = async (id: string, subAccount = 'Acme') => ok<{ invoices: { invoice: Inv }[] }>(await owner(subAccount).call('payments.invoices.send', { ids: [id] }), 'marking it sent').invoices[0]?.invoice as Inv;
const entryOf = (outcome: Outcome): string => (outcome.ok ? (outcome.operation?.entryId ?? '') : '');
const digits = (number: string) => Number(/(\d+)$/.exec(number)?.[1] ?? Number.NaN);
const prefixOf = (number: string) => number.replace(/\d+$/, '');
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const file = (name: string, text: string) => ({ name, contentType: 'text/plain', contentBase64: b64(text) });
const invoicing = async (by = owner()) => ok<{ automaticTax: boolean; invoicing: Invoicing }>(await by.call('payments.settings.get', {}), 'reading the settings');

describe("an invoice's own automatic tax", () => {
  it("regression: on, the provider's 8% is charged where the Contact has a country and nothing where she has none; off or left to settings that are off, nothing; a draft switched off is priced again; and Birch, with no Payment account, is refused naming automaticTax", async () => {
    const taxed = ok<{ id: string }>(
      await owner().call('contacts.create', { firstName: 'Henrietta', lastName: 'Moreau', email: 'henrietta.moreau@example.com', address: { lines: ['41 Chestnut Street'], city: 'Boston', region: 'MA', postalCode: '02108', country: 'US' } }),
      'adding a Contact with an address',
    );
    const before = (await invoicing()).automaticTax;
    const lines = [line('Portrait sitting', 100)];
    const tax = (i: Inv) => ({ own: i.automaticTax, tax: cents(i.tax), total: cents(i.total), rate: i.lines.map((l) => l.taxRateBps) });
    const on = ok<Inv>(await draft(lines, { automaticTax: true }, taxed.id), 'on');
    const off = ok<Inv>(await draft(lines, { automaticTax: false }, taxed.id), 'off');
    const asSettings = ok<Inv>(await draft(lines, {}, taxed.id), 'as the settings say');
    const noCountry = ok<Inv>(await draft(lines, { automaticTax: true }), 'on, for a Contact with no address');
    const switched = ok<Inv>(await owner().call('payments.invoices.update', { id: on.id, automaticTax: false }), 'switching the draft off');
    const back = ok<Inv>(await owner().call('payments.invoices.update', { id: on.id, automaticTax: true }), 'switching it on again');
    const overMcp = ok<Inv>(await draft(lines, { automaticTax: true }, taxed.id, mcp()), 'on, over MCP');
    const birch = await owner('Birch').call('payments.invoices.create', { contactId: theirs.id, lines, automaticTax: true });
    expect(
      JSON.stringify({ settings: before, on: tax(on), off: tax(off), asSettings: tax(asSettings), noCountry: tax(noCountry), switched: tax(switched), back: tax(back), overMcp: tax(overMcp), birch: code(birch), named: !birch.ok && (birch.error.fields ?? []).some((f) => f.path === 'automaticTax') }),
      said(birch),
    ).toBe(
      JSON.stringify({
        settings: false,
        on: { own: true, tax: 800, total: 10800, rate: [800] },
        off: { own: false, tax: 0, total: 10000, rate: [0] },
        asSettings: { own: null, tax: 0, total: 10000, rate: [0] },
        noCountry: { own: true, tax: 0, total: 10000, rate: [0] },
        switched: { own: false, tax: 0, total: 10000, rate: [0] },
        back: { own: true, tax: 800, total: 10800, rate: [800] },
        overMcp: { own: true, tax: 800, total: 10800, rate: [800] },
        birch: 'invalid_input',
        named: true,
      }),
    );
  });

  it("regression: with the payment settings' switch on, an invoice left to them is taxed 8%, one switched off bears none whatever the settings say, a copy keeps its own switch, and the tax charged is the tax shown", async () => {
    const taxed = ok<{ id: string }>(
      await owner().call('contacts.create', { firstName: 'Leopold', lastName: 'Vasquez', email: 'leopold.vasquez@example.com', address: { lines: ['9 Larkspur Lane'], city: 'Austin', region: 'TX', postalCode: '78701', country: 'US' } }),
      'adding a Contact with an address',
    );
    const set = await owner().call('payments.settings.update', { automaticTax: true });
    expect(code(set), said(set)).toBe('ok');
    try {
      const lines = [line('Framing', 49.99)];
      const asSettings = ok<Inv>(await draft(lines, {}, taxed.id), 'as the settings say');
      const off = ok<Inv>(await draft(lines, { automaticTax: false }, taxed.id), 'off');
      const copy = ok<Inv>(await cli().call('payments.invoices.duplicate', { id: off.id }), 'copying the one switched off');
      const sent = await sendQuiet(asSettings.id);
      const mark = h.fakes.payments.sent.length;
      const paid = ok<{ invoice: Inv }>(await visitor(h).call('payments.invoices.pay', { token: tokenOf(sent.payUrl), card: CARD }), 'paying it');
      expect(
        JSON.stringify({ asSettings: [asSettings.automaticTax, cents(asSettings.tax), cents(asSettings.total)], off: [off.automaticTax, cents(off.tax), cents(off.total)], copy: [copy.automaticTax, cents(copy.tax), cents(copy.total)], charged: h.fakes.payments.sent.slice(mark).map((c) => c.amountMicros / 10_000), status: paid.invoice.status }),
      ).toBe(JSON.stringify({ asSettings: [null, 400, 5399], off: [false, 0, 4999], copy: [false, 0, 4999], charged: [5399], status: 'paid' }));
    } finally {
      await owner().call('payments.settings.update', { automaticTax: false });
    }
    const after = ok<Inv>(await draft([line('Mounting', 49.99)], {}, taxed.id), 'a draft once the settings are off again');
    expect(cents(after.tax)).toBe(0);
  });
});

describe("an invoice's attached files", () => {
  it("regression: Acme attaches a file to its own invoice over MCP, opens it, sees its name alone on the pay page, and takes it off; from Acme, Birch's invoice and Birch's real file are not found by add, remove or the link, and Birch's file is not taken off through an Acme invoice", async () => {
    const mine = ok<Inv>(await draft([line('Site survey', 320)]), "drafting Acme's invoice");
    const other = ok<Inv>(await draft([line('Site plan', 80)]), "drafting Acme's other invoice");
    const birch = ok<Inv>(await owner('Birch').call('payments.invoices.create', { contactId: theirs.id, lines: [line('Sauna survey', 210)] }), "drafting Birch's invoice");
    const birchWith = ok<Inv>(await owner('Birch').call('payments.invoices.attachments.add', { id: birch.id, ...file('sauna-drawings.txt', 'Bench heights and heater clearances.') }), "attaching Birch's file");
    const birchFile = birchWith.attachments[0]?.fileId ?? '';
    const scope = 'Survey of the north boundary and the outbuilding.';
    const added = ok<Inv>(await mcp().call('payments.invoices.attachments.add', { id: mine.id, ...file('scope-of-work.txt', scope) }), 'attaching over MCP');
    const mineFile = added.attachments[0]?.fileId ?? '';
    const opened = await owner().call('records.files.link', { fileId: mineFile });
    const sent = await sendQuiet(mine.id);
    const page = ok<{ invoice: { attachments: unknown[] } }>(await visitor(h).call('payments.invoice-pages.get', { token: tokenOf(sent.payUrl) }), 'opening the pay page');
    const foreign = [
      await owner().call('payments.invoices.attachments.remove', { id: birch.id, fileId: birchFile }),
      await owner().call('payments.invoices.attachments.add', { id: birch.id, ...file('note.txt', 'Added from another Sub-account.') }),
      await owner().call('records.files.link', { fileId: birchFile }),
      await owner().call('payments.invoices.attachments.remove', { id: mine.id, fileId: birchFile }),
      await owner().call('payments.invoices.attachments.remove', { id: other.id, fileId: mineFile }),
    ];
    const birchOpens = await owner('Birch').call('records.files.link', { fileId: birchFile });
    const removed = ok<Inv>(await owner().call('payments.invoices.attachments.remove', { id: mine.id, fileId: mineFile }), "taking Acme's file off");
    const again = await owner().call('payments.invoices.attachments.remove', { id: mine.id, fileId: mineFile });
    expect(
      JSON.stringify({
        added: added.attachments.map((a) => [a.name, a.contentType, a.size]),
        opened: code(opened),
        page: page.invoice.attachments,
        foreign: foreign.map(code),
        birchOpens: code(birchOpens),
        birchKeeps: (await read(birch.id, 'Birch')).attachments.map((a) => a.name),
        removed: removed.attachments.length,
        again: code(again),
      }),
      [opened, ...foreign, birchOpens, again].map(said).join(' | ').slice(0, 1400),
    ).toBe(
      JSON.stringify({
        added: [['scope-of-work.txt', 'text/plain', scope.length]],
        opened: 'ok',
        page: ['scope-of-work.txt'],
        foreign: ['not_found', 'not_found', 'not_found', 'invalid_input', 'invalid_input'],
        birchOpens: 'ok',
        birchKeeps: ['sauna-drawings.txt'],
        removed: 0,
        again: 'invalid_input',
      }),
    );
  });

  it('regression: an eleventh file, an empty one, one that is not base64 and one for a void invoice are refused and attach nothing; undoing an add takes the file off again', async () => {
    const invoice = ok<Inv>(await draft([line('Drainage report', 150)]), 'drafting');
    const voided = await sendQuiet(ok<Inv>(await draft([line('Soil report', 60)]), 'drafting another').id);
    ok(await owner().call('payments.invoices.void', { id: voided.id }), 'voiding it');
    const bad = [
      await owner().call('payments.invoices.attachments.add', { id: invoice.id, name: 'empty.txt', contentType: 'text/plain', contentBase64: '====' }),
      await owner().call('payments.invoices.attachments.add', { id: invoice.id, name: 'odd.txt', contentType: 'text/plain', contentBase64: 'not base64 at all!' }),
      await owner().call('payments.invoices.attachments.add', { id: voided.id, ...file('late.txt', 'Too late.') }),
    ];
    const first = await owner().call('payments.invoices.attachments.add', { id: invoice.id, ...file('page-1.txt', 'Page 1') });
    const undone = await owner().call('activity-log.undo', { entryId: entryOf(first) });
    const afterUndo = (await read(invoice.id)).attachments.length;
    for (let n = 1; n <= 10; n++) ok(await owner().call('payments.invoices.attachments.add', { id: invoice.id, ...file(`page-${n}.txt`, `Page ${n}`) }), `attaching page ${n}`);
    const eleventh = await owner().call('payments.invoices.attachments.add', { id: invoice.id, ...file('page-11.txt', 'Page 11') });
    expect(JSON.stringify({ bad: bad.map(code), first: code(first), undone: code(undone), afterUndo, eleventh: code(eleventh), kept: (await read(invoice.id)).attachments.length }), [...bad, undone, eleventh].map(said).join(' | ').slice(0, 1200)).toBe(
      JSON.stringify({ bad: ['invalid_input', 'invalid_input', 'invalid_input'], first: 'ok', undone: 'ok', afterUndo: 0, eleventh: 'invalid_input', kept: 10 }),
    );
  });
});

describe("an invoice number's prefix", () => {
  it('regression: the digits go on from the sequence under any prefix, two invoices drafted at once under two prefixes take two numbers, a draft given another prefix keeps its digits, and a copy takes the next number under the same prefix', async () => {
    const plain = ok<Inv>(await draft([line('Logo design', 400)]), 'a plain draft');
    const job = ok<Inv>(await draft([line('Brand guide', 250)], { numberPrefix: 'JOB-' }), 'a JOB- draft');
    const web = ok<Inv>(await draft([line('Landing page', 900)], { numberPrefix: 'WEB 2026/' }, who.id, mcp()), 'a WEB 2026/ draft over MCP');
    const both = await Promise.all([draft([line('Business cards', 60)], { numberPrefix: 'PRINT#' }), draft([line('Letterhead', 45)], { numberPrefix: 'STUDIO.' })]);
    const [print, studio] = both.map((o) => ok<Inv>(o, 'drafting at once'));
    const moved = ok<Inv>(await owner().call('payments.invoices.update', { id: job.id, numberPrefix: 'PROJ-' }), 'giving the JOB- draft another prefix');
    const copy = ok<Inv>(await owner().call('payments.invoices.duplicate', { id: web.id }), 'copying the WEB 2026/ invoice');
    const start = digits(plain.number);
    const taken = [digits(print?.number ?? ''), digits(studio?.number ?? '')].sort((a, b) => a - b);
    expect(
      JSON.stringify({ job: [prefixOf(job.number), digits(job.number) - start], web: [prefixOf(web.number), digits(web.number) - start], atOnce: taken.map((n) => n - start), prefixes: [prefixOf(print?.number ?? ''), prefixOf(studio?.number ?? '')], moved: [prefixOf(moved.number), digits(moved.number) - start], copy: [prefixOf(copy.number), digits(copy.number) - start] }),
    ).toBe(JSON.stringify({ job: ['JOB-', 1], web: ['WEB 2026/', 2], atOnce: [3, 4], prefixes: ['PRINT#', 'STUDIO.'], moved: ['PROJ-', 1], copy: ['WEB 2026/', 5] }));
  });

  it('regression: a prefix that ends in a digit, is empty, is longer than 20 or holds a tilde is refused on a draft and on its change, takes no number, and a sent invoice keeps its prefix', async () => {
    const first = ok<Inv>(await draft([line('Poster design', 120)]), 'a draft');
    const refused = [
      await draft([line('Flyer', 30)], { numberPrefix: 'INV2' }),
      await draft([line('Flyer', 30)], { numberPrefix: '' }),
      await draft([line('Flyer', 30)], { numberPrefix: 'A-VERY-LONG-PREFIX-OF-MANY-LETTERS-' }),
      await draft([line('Flyer', 30)], { numberPrefix: 'INV~' }),
      await owner().call('payments.invoices.update', { id: first.id, numberPrefix: '2026' }),
    ];
    const sent = await sendQuiet(first.id);
    const late = await owner().call('payments.invoices.update', { id: first.id, numberPrefix: 'LATE-' });
    const next = ok<Inv>(await draft([line('Banner design', 75)]), 'the next draft');
    expect(JSON.stringify({ refused: refused.map(code), late: code(late), kept: (await read(first.id)).number === sent.number, next: digits(next.number) - digits(first.number) }), [...refused, late].map(said).join(' | ').slice(0, 1200)).toBe(
      JSON.stringify({ refused: ['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input'], late: 'invalid_input', kept: true, next: 1 }),
    );
  });

  it('regression: undoing the last draft made gives its number back to the next one, under whatever prefix; undoing one that is no longer the last keeps its number taken, so no two invoices share digits', async () => {
    const base = ok<Inv>(await draft([line('Menu design', 110)]), 'a draft');
    const last = await draft([line('Wine list', 70)], { numberPrefix: 'BAR-' });
    const lastNumber = ok<Inv>(last, 'the last draft').number;
    const undoneLast = await owner().call('activity-log.undo', { entryId: entryOf(last) });
    const reuses = ok<Inv>(await draft([line('Dessert card', 40)], { numberPrefix: 'CAFE-' }), 'the draft after the undo');
    const middle = await draft([line('Table talkers', 55)], { numberPrefix: 'BAR-' });
    const after = ok<Inv>(await draft([line('Window vinyl', 180)]), 'a later draft');
    const undoneMiddle = await owner().call('activity-log.undo', { entryId: entryOf(middle) });
    const next = ok<Inv>(await draft([line('A-board', 95)], { numberPrefix: 'BAR-' }), 'the draft after the second undo');
    const live = ok<{ invoices: Inv[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing').invoices.map((i) => digits(i.number)).filter((n) => !Number.isNaN(n));
    const start = digits(base.number);
    expect(
      JSON.stringify({ last: digits(lastNumber) - start, undoneLast: code(undoneLast), reuses: [prefixOf(reuses.number), digits(reuses.number) - start], middle: digits(ok<Inv>(middle, 'the middle draft').number) - start, after: digits(after.number) - start, undoneMiddle: code(undoneMiddle), next: digits(next.number) - start, shared: live.length - new Set(live).size }),
      [undoneLast, undoneMiddle].map(said).join(' | '),
    ).toBe(JSON.stringify({ last: 1, undoneLast: 'ok', reuses: ['CAFE-', 1], middle: 2, after: 3, undoneMiddle: 'ok', next: 4, shared: 0 }));
  });
});

describe("another Sub-account's ids on a draft's change", () => {
  it("regression: Birch's Contact as the draft's new Contact and Birch's tax rate on a line are refused from Acme, and the draft keeps its Contact, lines and total; a checkout Acme's staff start for Birch's price alone starts nothing", async () => {
    const birchRate = ok<{ id: string }>(await owner('Birch').call('payments.taxes.create', { label: 'Sauna services tax', rateBps: 1200, region: { country: 'ZZ' } }), "adding Birch's tax rate");
    const birchPlan = await plan(h, [{ amount: usd(35) }], 'Birch', 'Sauna towel set');
    const kept = ok<Inv>(await draft([line('Shop signage', 260)]), 'drafting');
    const mark = h.fakes.payments.sent.length;
    const outcomes = [
      await owner().call('payments.invoices.update', { id: kept.id, contactId: theirs.id }),
      await owner().call('payments.invoices.update', { id: kept.id, lines: [line('Shop signage', 260, { taxRateId: birchRate.id })] }),
      await mcp().call('payments.invoices.update', { id: kept.id, contactId: theirs.id }),
      await owner().call('payments.checkouts.create', { items: [{ priceId: birchPlan.prices[0]?.id, quantity: 1 }], customer: { email: 'ottilie.strand@example.com' } }),
    ];
    const after = await read(kept.id);
    expect(JSON.stringify({ refused: outcomes.map((o) => (o.ok ? 'ok' : 'refused')), contact: after.contactId === who.id, total: cents(after.total), tax: cents(after.tax), charged: h.fakes.payments.sent.length - mark }), outcomes.map(said).join(' | ').slice(0, 1200)).toBe(
      JSON.stringify({ refused: ['refused', 'refused', 'refused', 'refused'], contact: true, total: 26000, tax: 0, charged: 0 }),
    );
    const friend = await person(h, 'Clementine', 'Okafor');
    const moved = ok<Inv>(await owner().call('payments.invoices.update', { id: kept.id, contactId: friend.id }), "moving the draft to Acme's own Contact");
    expect(moved.contactId).toBe(friend.id);
  });
});

describe("a visitor's checkout of another Sub-account's price", () => {
  it("regression: a visitor on Acme's side who names Birch's price alone is placed by the price: the checkout is Birch's, its page says Birch, Birch's staff list it and Acme's staff do not", async () => {
    const birchPlan = await plan(h, [{ amount: usd(28) }], 'Birch', 'Sauna bucket liner');
    const started = ok<{ id: string }>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: birchPlan.prices[0]?.id, quantity: 1 }], customer: { email: 'ottilie.strand@example.com' } }), 'starting the checkout');
    const { rows } = await h.pools.admin.query<{ sub_account_id: string }>('SELECT sub_account_id FROM payments.checkouts WHERE id = $1', [started.id]);
    const listed = async (subAccount: string) => ok<{ checkouts: { id: string }[] }>(await owner(subAccount).call('payments.checkouts.list', { limit: 200 }), `listing ${subAccount}'s checkouts`).checkouts.some((c) => c.id === started.id);
    const page = ok<{ business: string }>(await visitor(h).call('payments.checkout-pages.get', { checkoutId: started.id }), 'opening its page');
    expect(JSON.stringify({ place: rows[0]?.sub_account_id === h.world.subAccount('Birch').id, notAcme: rows[0]?.sub_account_id !== h.world.subAccount('Acme').id, birchLists: await listed('Birch'), acmeLists: await listed('Acme'), business: page.business })).toBe(
      JSON.stringify({ place: true, notAcme: true, birchLists: true, acmeLists: false, business: 'Birch' }),
    );
  });
});

describe('the invoice settings', () => {
  it('regression: answer what was kept, a group changed in part keeps its other fields, null clears one, a save of what was read changes nothing, and the CLI reads the same', async () => {
    const before = (await invoicing()).invoicing;
    try {
      ok(
        await owner().call('payments.settings.update', {
          invoicing: {
            business: { name: 'Delacroix Studio', logoUrl: 'https://media.example.com/delacroix/logo.png', address: '14 Quay Street, Bristol BS1 4DJ', phone: '+44 117 496 0123', website: 'https://delacroix.example.com' },
            sender: { fromName: 'Delacroix Studio accounts', fromEmail: 'accounts@delacroix.example.com', fromNumber: '+441174960123' },
            invoices: { title: 'Tax invoice', terms: 'Payment within 21 days. Late payment bears a fee.', prefix: 'DS-', dueDays: 21 },
            estimates: { title: 'Quotation', terms: 'Valid for 30 days.', prefix: 'Q-', expiryDays: 30 },
            receipts: { title: 'Payment receipt', prefix: 'RC-', startNumber: 500, subject: 'Your receipt from Delacroix Studio' },
          },
        }),
        'setting every group',
      );
      const full = (await invoicing()).invoicing;
      ok(await owner().call('payments.settings.update', { invoicing: { business: { phone: '+44 117 496 0999' }, invoices: { dueDays: 10 }, receipts: { subject: null } } }), 'changing one field of three groups');
      const part = (await invoicing()).invoicing;
      const same = await owner().call('payments.settings.update', { invoicing: part });
      const afterSame = (await invoicing()).invoicing;
      const overCli = (await invoicing(cli())).invoicing;
      const bad = [
        await owner().call('payments.settings.update', { invoicing: { invoices: { prefix: 'DS1' } } }),
        await owner().call('payments.settings.update', { invoicing: { invoices: { dueDays: -1 } } }),
        await owner().call('payments.settings.update', { invoicing: { partialPayments: { minimumBps: 0 } } }),
        await owner().call('payments.settings.update', { invoicing: { sender: { fromEmail: 'not an address' } } }),
        await owner().call('payments.settings.update', { invoicing: { estimates: { expiryDays: 0 } } }),
      ];
      expect(
        JSON.stringify({
          full: [full.business, full.sender, full.invoices, full.estimates, full.receipts],
          part: [part.business.name, part.business.phone, part.invoices.title, part.invoices.prefix, part.invoices.dueDays, part.receipts.title, part.receipts.subject, part.receipts.startNumber],
          same: code(same),
          unchanged: JSON.stringify(afterSame) === JSON.stringify(part),
          overCli: JSON.stringify(overCli) === JSON.stringify(part),
          bad: bad.map(code),
          afterBad: JSON.stringify((await invoicing()).invoicing) === JSON.stringify(part),
        }),
        [same, ...bad].map(said).join(' | ').slice(0, 1400),
      ).toBe(
        JSON.stringify({
          full: [
            { name: 'Delacroix Studio', logoUrl: 'https://media.example.com/delacroix/logo.png', address: '14 Quay Street, Bristol BS1 4DJ', phone: '+44 117 496 0123', website: 'https://delacroix.example.com' },
            { fromName: 'Delacroix Studio accounts', fromEmail: 'accounts@delacroix.example.com', fromNumber: '+441174960123' },
            { title: 'Tax invoice', terms: 'Payment within 21 days. Late payment bears a fee.', prefix: 'DS-', dueDays: 21 },
            { title: 'Quotation', terms: 'Valid for 30 days.', prefix: 'Q-', expiryDays: 30 },
            { title: 'Payment receipt', prefix: 'RC-', startNumber: 500, subject: 'Your receipt from Delacroix Studio' },
          ],
          part: ['Delacroix Studio', '+44 117 496 0999', 'Tax invoice', 'DS-', 10, 'Payment receipt', null, 500],
          same: 'ok',
          unchanged: true,
          overCli: true,
          bad: ['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input'],
          afterBad: true,
        }),
      );
    } finally {
      await owner().call('payments.settings.update', {
        invoicing: {
          business: { name: null, logoUrl: null, address: null, phone: null, website: null },
          sender: { fromName: null, fromEmail: null, fromNumber: null },
          invoices: { title: null, terms: null, prefix: null, dueDays: null },
          estimates: { title: null, terms: null, prefix: null, expiryDays: null },
          receipts: { title: null, prefix: null, startNumber: null, subject: null },
        },
      });
    }
    expect(JSON.stringify((await invoicing()).invoicing)).toBe(JSON.stringify(before));
  });

  it("regression: are what a new invoice starts with: its prefix, its due date so many days after it is issued, its terms, part payments and tips; an invoice that says otherwise keeps its own, an estimate takes its prefix and expiry days, and fixed tips kept in EUR are not offered on a USD invoice", async () => {
    try {
      ok(
        await owner().call('payments.settings.update', {
          invoicing: { invoices: { terms: 'Payment within 9 days.', prefix: 'ATELIER-', dueDays: 9 }, estimates: { prefix: 'DEVIS-', expiryDays: 12 }, partialPayments: { allowed: true, minimumBps: null }, tips: { percentBps: [500, 1000] } },
        }),
        'setting the defaults',
      );
      const plain = ok<Inv>(await draft([line('Restoration quote visit', 90)]), 'a plain draft');
      const own = ok<Inv>(await draft([line('Gilding', 300)], { numberPrefix: 'GILD-', dueOn: day(30), terms: 'Half up front.', allowPartial: false, tips: null }), 'a draft with its own terms');
      const estimate = await owner().call('payments.estimates.create', { contactIds: [who.id], lines: [line('Frame restoration', 420)] });
      const made = estimate.ok ? ((estimate.data as { estimates?: { number: string; expiresOn: string }[] }).estimates?.[0] ?? (estimate.data as { number: string; expiresOn: string })) : null;
      const sent = await sendQuiet(plain.id);
      const mark = h.fakes.payments.sent.length;
      const paid = ok<{ invoice: Inv }>(await visitor(h).call('payments.invoices.pay', { token: tokenOf(sent.payUrl), card: CARD, amount: usd(40), tip: 1 }), 'paying 40 USD of it with the second default tip');
      ok(await owner().call('payments.settings.update', { invoicing: { tips: { amounts: [{ amountMicros: 2_000_000, currency: 'EUR' }] } } }), 'default tips of 2 EUR');
      const dollars = ok<Inv>(await draft([line('Varnishing', 55)]), 'a USD draft under EUR tips');
      expect(
        JSON.stringify({
          plain: [prefixOf(plain.number), plain.dueOn === day(9), plain.issuedOn === day(0), plain.terms, plain.allowPartial, plain.tips?.percentBps],
          own: [prefixOf(own.number), own.dueOn === day(30), own.terms, own.allowPartial, own.tips],
          estimate: made === null ? code(estimate) : [prefixOf(made.number), made.expiresOn === day(12)],
          charged: h.fakes.payments.sent.slice(mark).map((c) => c.amountMicros / 10_000),
          due: cents(paid.invoice.amountDue),
          dollars: dollars.tips,
        }),
        said(estimate),
      ).toBe(
        JSON.stringify({
          plain: ['ATELIER-', true, true, 'Payment within 9 days.', true, [500, 1000]],
          own: ['GILD-', true, 'Half up front.', false, null],
          estimate: ['DEVIS-', true],
          charged: [4400],
          due: 5000,
          dollars: null,
        }),
      );
    } finally {
      await owner().call('payments.settings.update', { invoicing: { invoices: { terms: null, prefix: null, dueDays: null }, estimates: { prefix: null, expiryDays: null }, partialPayments: { allowed: false, minimumBps: null }, tips: null } });
    }
    const after = ok<Inv>(await draft([line('Dusting', 20)]), 'a draft once the settings are back');
    expect(JSON.stringify([prefixOf(after.number), after.terms, after.allowPartial, after.tips])).toBe(JSON.stringify(['INV-', null, false, null]));
  });
});
