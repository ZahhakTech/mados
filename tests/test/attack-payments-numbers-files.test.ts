// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { OWNER, code, ok, rest, said, tokenOf, usd, visitor } from './attack-payments.ts';
import { bootLifecycle, person, type Person } from './attack-payments-lifecycle.ts';

interface Attachment {
  fileId: string;
  name: string;
}
interface Inv {
  id: string;
  number: string;
  status: string;
  payUrl: string;
  attachments: Attachment[];
}
interface Est {
  id: string;
  number: string;
  status: string;
  expiresOn: string;
  title: string | null;
  terms: string | null;
  recipients: { contactId: string; url: string | null }[];
}
interface EstPage {
  estimate: { status: string; title: string | null; terms: string | null };
}

let h: Harness;
let who: Person;
beforeAll(async () => {
  h = await bootLifecycle();
  who = await person(h, 'Beatrix', 'Lindholm');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const mcp = () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
const line = (description: string, dollars: number) => ({ description, unitAmount: usd(dollars), quantity: 1 });
const draft = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}, contactId = who.id): Promise<Outcome> => owner().call('payments.invoices.create', { contactId, lines, ...extra });
const listed = async () => ok<{ invoices: Inv[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices;
const read = async (id: string) => (await listed()).find((i) => i.id === id);
const entryOf = (outcome: Outcome): string => (outcome.ok ? (outcome.operation?.entryId ?? '') : '');
const undo = (outcome: Outcome) => owner().call('activity-log.undo', { entryId: entryOf(outcome) });
const digits = (number: string | undefined) => Number(/(\d+)$/.exec(number ?? '')?.[1] ?? Number.NaN);
const prefixOf = (number: string | undefined) => (number ?? '').replace(/\d+$/, '');
const file = (name: string, text: string) => ({ name, contentType: 'text/plain', contentBase64: Buffer.from(text, 'utf8').toString('base64') });
const opens = async (fileId: string, by = owner()) => code(await by.call('records.files.link', { fileId }));

describe('a file taken off an invoice', () => {
  it('regression: opens through records.files.link while it is attached, over REST and MCP, and a second file of the invoice stays open when the first is taken off', async () => {
    const invoice = ok<Inv>(await draft([line('Garden room drawings', 480)]), 'drafting');
    const first = ok<Inv>(await owner().call('payments.invoices.attachments.add', { id: invoice.id, ...file('elevations.txt', 'North and east elevations at 1:50.') }), 'attaching the first');
    const both = ok<Inv>(await owner().call('payments.invoices.attachments.add', { id: invoice.id, ...file('planting-plan.txt', 'Beds along the south wall.') }), 'attaching the second');
    const [one, two] = [first.attachments[0]?.fileId ?? '', both.attachments[1]?.fileId ?? ''];
    const before = [await opens(one), await opens(two, mcp())];
    const left = ok<Inv>(await owner().call('payments.invoices.attachments.remove', { id: invoice.id, fileId: one }), 'taking the first off');
    expect(JSON.stringify({ before, left: left.attachments.map((a) => a.name), second: await opens(two) })).toBe(JSON.stringify({ before: ['ok', 'ok'], left: ['planting-plan.txt'], second: 'ok' }));
  });

  it('regression: a file taken off an invoice no longer opens through records.files.link, on a draft and on a sent invoice, whose pay page no longer names it; undoing the removal opens it again', async () => {
    const kept = ok<Inv>(await draft([line('Pergola design', 350)]), 'drafting');
    const going = ok<Inv>(await draft([line('Pergola build', 2100)]), 'drafting another');
    const withFile = ok<Inv>(await owner().call('payments.invoices.attachments.add', { id: kept.id, ...file('pergola-sketch.txt', 'Four posts, oak, 3 m by 4 m.') }), 'attaching to the draft');
    const sentWith = ok<Inv>(await owner().call('payments.invoices.attachments.add', { id: going.id, ...file('build-schedule.txt', 'Footings in week one.') }), 'attaching to the other');
    const sent = ok<{ invoices: { invoice: Inv }[] }>(await owner().call('payments.invoices.send', { ids: [going.id] }), 'marking it sent').invoices[0]?.invoice as Inv;
    const [draftFile, sentFile] = [withFile.attachments[0]?.fileId ?? '', sentWith.attachments[0]?.fileId ?? ''];
    const before = [await opens(draftFile), await opens(sentFile)];
    const removed = await owner().call('payments.invoices.attachments.remove', { id: kept.id, fileId: draftFile });
    ok(await owner().call('payments.invoices.attachments.remove', { id: going.id, fileId: sentFile }), 'taking the file off the sent invoice');
    const after = [await opens(draftFile), await opens(sentFile), await opens(draftFile, mcp())];
    const page = ok<{ invoice: { attachments: unknown[] } }>(await visitor(h).call('payments.invoice-pages.get', { token: tokenOf(sent.payUrl) }), 'opening the pay page').invoice.attachments;
    const undone = await undo(removed);
    expect(JSON.stringify({ before, after, page, undone: code(undone), back: (await read(kept.id))?.attachments.map((a) => a.name), again: await opens(draftFile) }), said(undone)).toBe(
      JSON.stringify({ before: ['ok', 'ok'], after: ['not_found', 'not_found', 'not_found'], page: [], undone: 'ok', back: ['pergola-sketch.txt'], again: 'ok' }),
    );
  });
});

describe("an invoice's number when its creation is undone and brought back", () => {
  it('regression: under the same prefix: the draft made meanwhile keeps the digits, the one brought back takes the next, and the draft after that the one after', async () => {
    const first = await draft([line('Shop awning', 640)]);
    const taken = ok<Inv>(first, 'the first draft').number;
    const undone = await undo(first);
    const meanwhile = ok<Inv>(await draft([line('Window lettering', 180)]), 'the draft made meanwhile');
    const redone = await undo(undone);
    const back = await read(ok<Inv>(first, 'the first draft').id);
    const next = ok<Inv>(await draft([line('Hanging sign', 220)]), 'the draft after');
    expect(JSON.stringify({ undone: code(undone), meanwhile: digits(meanwhile.number) - digits(taken), redone: code(redone), back: digits(back?.number) - digits(taken), next: digits(next.number) - digits(taken), shared: 3 - new Set([meanwhile.number, back?.number, next.number].map(digits)).size }), [undone, redone].map(said).join(' | ')).toBe(
      JSON.stringify({ undone: 'ok', meanwhile: 0, redone: 'ok', back: 1, next: 2, shared: 0 }),
    );
  });

  it('regression: under another prefix: the draft made meanwhile as AB- holds the digits, so the one brought back takes the next under its own prefix, and no two invoices share digits', async () => {
    const first = await draft([line('Menu boards', 310)]);
    const taken = ok<Inv>(first, 'the first draft').number;
    const undone = await undo(first);
    const meanwhile = ok<Inv>(await draft([line('Table numbers', 45)], { numberPrefix: 'AB-' }), 'the draft made meanwhile under AB-');
    const redone = await undo(undone);
    const back = await read(ok<Inv>(first, 'the first draft').id);
    const next = ok<Inv>(await draft([line('Bar runner', 60)]), 'the draft after');
    expect(
      JSON.stringify({ undone: code(undone), meanwhile: [prefixOf(meanwhile.number), digits(meanwhile.number) - digits(taken)], redone: code(redone), back: [prefixOf(back?.number), digits(back?.number) - digits(taken)], next: digits(next.number) - digits(taken), shared: 3 - new Set([meanwhile.number, back?.number, next.number].map(digits)).size }),
      `${taken} then ${meanwhile.number}, back as ${back?.number ?? 'nothing'}, next ${next.number} | ${[undone, redone].map(said).join(' | ')}`.slice(0, 1200),
    ).toBe(JSON.stringify({ undone: 'ok', meanwhile: ['AB-', 0], redone: 'ok', back: [prefixOf(taken), 1], next: 2, shared: 0 }));
  });
});

describe('the title and terms the invoice settings give new estimates', () => {
  const terms = 'This quotation holds for 30 days. Work starts once half is paid.';
  const given = { invoicing: { estimates: { title: 'Quotation', terms, prefix: 'QUO-', expiryDays: 30 } } };
  const cleared = { invoicing: { estimates: { title: null, terms: null, prefix: null, expiryDays: null } } };
  const sentEstimate = async () => {
    const made = ok<Est>(await owner().call('payments.estimates.create', { contactIds: [who.id], lines: [line('Conservatory roof', 1800)] }), 'drafting the estimate');
    const sent = ok<{ estimate: Est }>(await owner().call('payments.estimates.send', { id: made.id, channels: ['email'] }), 'sending it').estimate;
    const got = ok<Est>(await owner().call('payments.estimates.get', { id: made.id }), 'reading it');
    const page = ok<Record<string, unknown>>(await visitor(h).call('payments.estimate-pages.get', { token: tokenOf(sent.recipients[0]?.url ?? '') }), "opening the recipient's page");
    return { made, got, page };
  };

  it("regression: a new estimate takes the settings' prefix and expires as many days on as they say", async () => {
    const set = await owner().call('payments.settings.update', given);
    try {
      const { made } = await sentEstimate();
      const days = Math.round((Date.parse(`${made.expiresOn}T00:00:00Z`) - Date.parse(`${new Date(h.clock.now()).toISOString().slice(0, 10)}T00:00:00Z`)) / 86_400_000);
      expect(JSON.stringify({ set: code(set), prefix: prefixOf(made.number), days }), said(set)).toBe(JSON.stringify({ set: 'ok', prefix: 'QUO-', days: 30 }));
    } finally {
      await owner().call('payments.settings.update', cleared);
    }
  });

  it("regression: a new estimate starts with the terms the invoice settings give estimates, and its recipient's page shows them", async () => {
    const set = await owner().call('payments.settings.update', given);
    try {
      const { got, page } = await sentEstimate();
      expect(JSON.stringify({ set: code(set), read: JSON.stringify(got).includes(terms), page: JSON.stringify(page).includes(terms) }), JSON.stringify(page).slice(0, 900)).toBe(JSON.stringify({ set: 'ok', read: true, page: true }));
    } finally {
      await owner().call('payments.settings.update', cleared);
    }
  });

  const none = { title: null, terms: null };
  const nameOf = (e: { title: string | null; terms: string | null } | undefined) => (e === undefined ? { title: 'missing', terms: 'missing' } : { title: e.title, terms: e.terms });
  const pageOf = async (url: string | null | undefined) => ok<EstPage>(await visitor(h).call('payments.estimate-pages.get', { token: tokenOf(url ?? '') }), "opening the recipient's page").estimate;
  const fieldOf = (o: Outcome) => (o.ok ? '' : (o.error.fields?.[0]?.path ?? ''));

  it("regression: an estimate made with its own title and terms keeps them over the settings', on its answer, read, list, sending and recipient's page; empty ones are none", async () => {
    const set = await owner().call('payments.settings.update', given);
    try {
      const own = { title: 'Kitchen refit proposal', terms: 'Prices hold for 14 days. A quarter of the total books the start date.' };
      const made = ok<Est>(await owner().call('payments.estimates.create', { contactIds: [who.id], lines: [line('Kitchen refit', 9400)], ...own }), 'drafting with its own title and terms');
      const sent = ok<{ estimate: Est }>(await owner().call('payments.estimates.send', { id: made.id, channels: ['email'] }), 'sending it').estimate;
      const got = ok<Est>(await owner().call('payments.estimates.get', { id: made.id }), 'reading it');
      const listed = ok<{ estimates: Est[] }>(await owner().call('payments.estimates.list', { query: made.number, limit: 200 }), 'listing it').estimates.find((e) => e.id === made.id);
      const shown = await pageOf(sent.recipients[0]?.url);
      const empty = ok<Est>(await owner().call('payments.estimates.create', { contactIds: [who.id], lines: [line('Splashback', 300)], title: '   ', terms: '  ' }), 'drafting with empty ones');
      expect(JSON.stringify({ set: code(set), made: nameOf(made), sent: nameOf(sent), got: nameOf(got), listed: nameOf(listed), page: nameOf(shown), empty: nameOf(empty) }), JSON.stringify({ made, shown, empty }).slice(0, 1500)).toBe(
        JSON.stringify({ set: 'ok', made: own, sent: own, got: own, listed: own, page: own, empty: none }),
      );
    } finally {
      await owner().call('payments.settings.update', cleared);
    }
  });

  it('regression: payments.estimates.update changes a draft\'s title and terms, leaves them when it names neither, null takes them off (not back to the settings\'), and undoing that brings them back', async () => {
    const set = await owner().call('payments.settings.update', given);
    try {
      const first = { title: 'Garden office', terms: 'Groundworks are priced on a clear site.' };
      const revised = { title: 'Garden office, with decking', terms: 'Groundworks are priced on a clear site. Decking is hardwood, oiled once.' };
      const made = ok<Est>(await owner().call('payments.estimates.create', { contactIds: [who.id], lines: [line('Garden office', 14_500)], ...first }), 'drafting it');
      const other = ok<Est>(await owner().call('payments.estimates.update', { id: made.id, convertToInvoice: true }), 'changing only whether accepting makes an invoice');
      const changed = ok<Est>(await owner().call('payments.estimates.update', { id: made.id, ...revised }), 'changing its title and terms');
      const takenOff = await owner().call('payments.estimates.update', { id: made.id, title: null, terms: null });
      const after = ok<Est>(await owner().call('payments.estimates.get', { id: made.id }), 'reading it after');
      const undone = await undo(takenOff);
      const back = ok<Est>(await owner().call('payments.estimates.get', { id: made.id }), 'reading it after the undo');
      expect(
        JSON.stringify({ set: code(set), status: changed.status, other: nameOf(other), changed: nameOf(changed), takenOff: takenOff.ok ? nameOf(takenOff.data as Est) : code(takenOff), after: nameOf(after), undone: code(undone), back: nameOf(back) }),
        [takenOff, undone].map(said).join(' | ').slice(0, 1200),
      ).toBe(JSON.stringify({ set: 'ok', status: 'draft', other: first, changed: revised, takenOff: none, after: none, undone: 'ok', back: revised }));
    } finally {
      await owner().call('payments.settings.update', cleared);
    }
  });

  it("regression: a sent estimate no one has answered changes its title and terms and its recipient's page shows the new ones; once declined, a change is refused at id and both stay", async () => {
    const set = await owner().call('payments.settings.update', given);
    try {
      const first = { title: 'Loft conversion', terms: 'Building control fees are paid by the owner.' };
      const revised = { title: 'Loft conversion, two dormers', terms: 'Building control fees are paid by the owner. Scaffolding stays up for eight weeks at most.' };
      const made = ok<Est>(await owner().call('payments.estimates.create', { contactIds: [who.id], lines: [line('Loft conversion', 38_000)], ...first }), 'drafting it');
      const sent = ok<{ estimate: Est }>(await owner().call('payments.estimates.send', { id: made.id, channels: ['email'] }), 'sending it').estimate;
      const url = sent.recipients[0]?.url;
      const before = await pageOf(url);
      const changed = await owner().call('payments.estimates.update', { id: made.id, ...revised });
      const shown = await pageOf(url);
      const declined = await visitor(h).call('payments.estimates.respond', { token: tokenOf(url ?? ''), decision: 'decline', reason: 'We went with another builder.' });
      const refused = await owner().call('payments.estimates.update', { id: made.id, title: 'Loft conversion, three dormers', terms: null });
      const got = ok<Est>(await owner().call('payments.estimates.get', { id: made.id }), 'reading it at the end');
      const end = await pageOf(url);
      expect(
        JSON.stringify({ set: code(set), before: nameOf(before), changed: changed.ok ? [(changed.data as Est).status, nameOf(changed.data as Est)] : code(changed), page: nameOf(shown), declined: code(declined), refused: code(refused), field: fieldOf(refused), got: [got.status, nameOf(got)], end: nameOf(end) }),
        [changed, declined, refused].map(said).join(' | ').slice(0, 1500),
      ).toBe(JSON.stringify({ set: 'ok', before: first, changed: ['sent', revised], page: revised, declined: 'ok', refused: 'invalid_input', field: 'id', got: ['declined', revised], end: revised }));
    } finally {
      await owner().call('payments.settings.update', cleared);
    }
  });

  it("regression: a new estimate starts from its own Sub-account's settings, never another's, either way", async () => {
    const birchWho = await person(h, 'Ingrid', 'Solberg', 'Birch');
    const birchGives = { title: 'Birch Interiors estimate', terms: 'Half on order, the rest on fitting. Fabric samples are free.' };
    const acmeGives = { title: 'Quotation', terms };
    const expiresOn = new Date(h.clock.now() + 21 * 86_400_000).toISOString().slice(0, 10);
    const draftIn = async (subAccount: string, contactId: string, what: string) =>
      ok<Est>(await owner(subAccount).call('payments.estimates.create', { contactIds: [contactId], lines: [line(what, 650)], expiresOn }), `drafting in ${subAccount}`);
    try {
      const sets = [await owner().call('payments.settings.update', given), await owner('Birch').call('payments.settings.update', { invoicing: { estimates: birchGives } })];
      const acme = await draftIn('Acme', who.id, 'Porch repair');
      const birch = await draftIn('Birch', birchWho.id, 'Curtains, bay window');
      sets.push(await owner().call('payments.settings.update', cleared));
      const acmeBare = await draftIn('Acme', who.id, 'Gutter clearing');
      sets.push(await owner().call('payments.settings.update', given), await owner('Birch').call('payments.settings.update', cleared));
      const birchBare = await draftIn('Birch', birchWho.id, 'Cushion covers');
      expect(JSON.stringify({ sets: sets.map(code), acme: nameOf(acme), birch: nameOf(birch), acmeBare: nameOf(acmeBare), birchBare: nameOf(birchBare) }), sets.map(said).join(' | ').slice(0, 1200)).toBe(
        JSON.stringify({ sets: ['ok', 'ok', 'ok', 'ok', 'ok'], acme: acmeGives, birch: birchGives, acmeBare: none, birchBare: none }),
      );
    } finally {
      await owner().call('payments.settings.update', cleared);
      await owner('Birch').call('payments.settings.update', cleared);
    }
  });
});
