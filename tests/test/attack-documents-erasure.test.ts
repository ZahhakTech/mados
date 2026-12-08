// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, bootPayments, oneTime, payAccount, product, usd } from './attack-payments.ts';
import {
  GOOD,
  OWNER,
  agreementTree,
  clientTree,
  events,
  flat,
  linkOf,
  ok,
  once,
  para,
  pdfText,
  person,
  placed,
  prose,
  read,
  rest,
  said,
  send,
  settle,
  template,
  text,
  tokenOf,
  typed,
  visitor,
  withRole,
  type Doc,
  type Person,
  type Template,
} from './attack-documents-fields.ts';

const DAY = 24 * 60 * 60 * 1000;
const PHILIPPA_AT = '198.51.100.77';
const GRACE_AT = '203.0.113.41';
const BIZ = { 'biz-title': 'Grace Hollins, Director' } as const;
const PREPARED = para(text('Prepared for {{contact.name}} at {{contact.email}}'));

let h: Harness;
beforeAll(async () => {
  h = await bootPayments({ engine: true, template: await acceptanceTemplate() });
  await payAccount(h, 'Acme');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface RecipientRow {
  id: string;
  document_id: string;
  contact_id: string;
  token: string | null;
  status: string;
  signature: unknown;
  fills: unknown;
  decline_reason: string | null;
  shown_name: string | null;
  shown_email: string | null;
  sent_messages: unknown;
  signed_at: Date | null;
}
interface EventRow {
  id: string;
  contact_id: string | null;
  action: string;
  device: string | null;
  address: string | null;
}

const owner = () => rest(h, OWNER, 'Acme');

async function recipientRows(documentId: string): Promise<RecipientRow[]> {
  const { rows } = await h.pools.admin.query<RecipientRow>(
    'SELECT id, document_id, contact_id, token, status, signature, fills, decline_reason, shown_name, shown_email, sent_messages, signed_at FROM payments.document_recipients WHERE document_id = $1 ORDER BY id',
    [documentId],
  );
  return rows;
}
async function recipientRow(id: string): Promise<RecipientRow> {
  const { rows } = await h.pools.admin.query<RecipientRow>(
    'SELECT id, document_id, contact_id, token, status, signature, fills, decline_reason, shown_name, shown_email, sent_messages, signed_at FROM payments.document_recipients WHERE id = $1',
    [id],
  );
  const found = rows[0];
  if (!found) throw new Error(`no recipient row ${id}`);
  return found;
}
async function rowOf(documentId: string, contactId: string): Promise<RecipientRow> {
  const found = (await recipientRows(documentId)).find((r) => r.contact_id === contactId);
  if (!found) throw new Error(`no recipient ${contactId} on ${documentId}`);
  return found;
}
async function historyRows(documentId: string): Promise<EventRow[]> {
  const { rows } = await h.pools.admin.query<EventRow>('SELECT id, contact_id, action, device, address FROM payments.document_events WHERE document_id = $1 ORDER BY at, id', [documentId]);
  return rows;
}
async function documentDb(id: string): Promise<{ status: string; withdraw_reason: string | null; shown_values: unknown; has_pdf: boolean; sha256: string | null; signed: boolean }> {
  const { rows } = await h.pools.admin.query<{ status: string; withdraw_reason: string | null; shown_values: unknown; has_pdf: boolean; sha256: string | null; signed: boolean }>(
    'SELECT status, withdraw_reason, shown_values, shown_pdf IS NOT NULL AS has_pdf, sha256, signed_pdf IS NOT NULL AS signed FROM payments.documents WHERE id = $1',
    [id],
  );
  const found = rows[0];
  if (!found) throw new Error(`no document ${id}`);
  return found;
}
async function lineText(recordIds: readonly string[]): Promise<{ n: number; text: string }> {
  const { rows } = await h.pools.admin.query<{ t: string }>(
    "SELECT coalesce(before::text, '') || ' ' || coalesce(after::text, '') AS t FROM activity_log_lines WHERE record_id = ANY($1::uuid[])",
    [recordIds],
  );
  return { n: rows.length, text: rows.map((r) => r.t).join('\n') };
}
async function asApp(sql: string, params: unknown[] = []): Promise<{ count: number } | { error: string }> {
  try {
    const result = await h.db.withTenantClient(await h.tenant(OWNER, 'Acme'), (c: pg.PoolClient) => c.query(sql, params));
    return { count: result.rowCount ?? 0 };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
const refusedSql = (r: { count: number } | { error: string }): string => ('error' in r ? 'refused' : `changed ${r.count}`);
async function placeOf(contactId: string): Promise<{ sub: string; account: string }> {
  const { rows } = await h.pools.admin.query<{ sub: string; account: string }>('SELECT sub_account_id AS sub, account_id AS account FROM contacts WHERE id = $1', [contactId]);
  const found = rows[0];
  if (!found) throw new Error(`no Contact ${contactId}`);
  return found;
}
async function create(input: Record<string, unknown>): Promise<Doc> {
  return ok<Doc>(await owner().call('payments.documents.create', input), `making a document ${JSON.stringify(input).slice(0, 160)}`);
}
async function erasureOf(id: string): Promise<{ completedAt: string | null; kept: { module: string; what: string; why: string; ids: string[]; count: number }[] }> {
  return ok(await owner().call('contacts.erasures.get', { id }), 'reading the erasure');
}
async function completed(id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if ((await erasureOf(id)).completedAt !== null) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the erasure of ${id} never completed`);
}
const timers = async (documentId: string) =>
  Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM engine.scheduled_event WHERE key = $1', [`payments.document-reminder:${documentId}`])).rows[0]?.n ?? 0);
const reminded = async (id: string) => (await events(h, id)).filter((a) => a === 'reminded').length;
const codeOf = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
async function days(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await h.clock.advance(DAY);
    await settle(h);
  }
}
const names = (blob: string, p: Person) => [p.id, p.email, p.name.split(' ')[1] ?? p.name].filter((s) => blob.includes(s));

interface World {
  philippa: Person;
  grace: Person;
  agreement: Template;
  order: Template;
  viewed: Doc;
  signed: Doc;
  declined: Doc;
  draft: Doc;
  paid: Doc;
  awaiting: Doc;
  sealed: Doc;
  rowIds: Record<string, string>;
  tokens: Record<string, string>;
  graceBefore: { rows: RecipientRow[]; events: EventRow[] };
  sealedPdf: string;
  sealedSha: string;
  viewedPdfBefore: string;
  philippaLinesBefore: string;
}
let w: World;
let liveReminded = '';

describe("an erased Contact's documents", () => {
  beforeAll(async () => {
    const agreement = await template(h, { body: prose(agreementTree([PREPARED])) });
    const order = await template(h, { body: prose(clientTree([PREPARED])) });
    const price = oneTime(await product(h, { oneTime: usd(120) }));
    const selling = await template(h, { body: prose(agreementTree([PREPARED, { type: 'lineItems' }, { type: 'totals' }])), items: [{ priceId: price.id, quantity: 1 }], payment: 'on-sign' });
    const philippa = await person(h, 'Philippa', 'Wexcombe', 'Acme', { phone: '+14155550187' });
    const grace = await person(h, 'Grace', 'Hollins');

    const viewed = await send(h, (await create({ templateId: agreement.id, recipients: [{ contactId: philippa.id, as: 'Client' }, { contactId: grace.id, as: 'Business' }], remindEveryDays: 1 })).id);
    ok(await placed(h, GRACE_AT).call('payments.documents.open', { token: tokenOf(linkOf(viewed, grace.id)) }), 'Grace opening the first agreement');
    ok(await placed(h, GRACE_AT).call('payments.documents.sign', { token: tokenOf(linkOf(viewed, grace.id)), signature: typed('Grace Hollins'), values: BIZ }), 'Grace signing it');
    ok(await placed(h, PHILIPPA_AT).call('payments.documents.open', { token: tokenOf(linkOf(viewed, philippa.id)) }), 'Philippa opening it');

    const signedSent = await send(h, (await create({ templateId: agreement.id, recipients: [{ contactId: philippa.id, as: 'Client', order: 1 }, { contactId: grace.id, as: 'Business', order: 2 }], remindEveryDays: 1 })).id);
    const signedToken = tokenOf(linkOf(signedSent, philippa.id));
    ok(await placed(h, PHILIPPA_AT).call('payments.documents.open', { token: signedToken }), 'Philippa opening the second agreement');
    ok(await placed(h, PHILIPPA_AT).call('payments.documents.sign', { token: signedToken, signature: typed('Philippa Wexcombe'), values: { ...GOOD, company: 'Wexcombe Botanicals', notes: 'Call Philippa on her mobile after six' } }), 'Philippa signing it');
    const signed = await once(h, signedSent.id, (d) => d.recipients.some((r) => r.contactId === grace.id && r.url !== null), "Grace's turn on the second agreement");

    const declinedSent = await send(h, (await create({ templateId: order.id, recipients: [{ contactId: philippa.id }] })).id);
    const declinedToken = tokenOf(linkOf(declinedSent, philippa.id));
    ok(await placed(h, PHILIPPA_AT).call('payments.documents.decline', { token: declinedToken, reason: 'Philippa Wexcombe moves to Lisbon in March; post the contract there' }), 'Philippa declining the order form');
    const declined = await read(h, declinedSent.id);

    const draft = await create({ templateId: order.id, recipients: [{ contactId: philippa.id }] });

    const paidSent = await send(h, (await create({ templateId: selling.id, recipients: [{ contactId: philippa.id, as: 'Client', order: 1 }, { contactId: grace.id, as: 'Business', order: 2 }] })).id);
    const paidToken = tokenOf(linkOf(paidSent, philippa.id));
    const took = ok<{ payment: { paid: boolean } | null }>(
      await placed(h, PHILIPPA_AT).call('payments.documents.sign', { token: paidToken, signature: typed('Philippa Wexcombe'), values: { ...GOOD, company: 'Wexcombe Botanicals' }, card: CARD }),
      'Philippa signing and paying the priced agreement',
    );
    if (took.payment?.paid !== true) throw new Error(`setup: her card was not charged: ${JSON.stringify(took)}`);
    const paid = await once(h, paidSent.id, (d) => d.invoiceId !== null && d.recipients.some((r) => r.contactId === grace.id && r.url !== null), "Grace's turn on the priced agreement");

    const sellingAlone = await template(h, { body: prose(clientTree([PREPARED, { type: 'lineItems' }, { type: 'totals' }])), items: [{ priceId: price.id, quantity: 1 }], payment: 'on-sign' });
    const awaitingSent = await send(h, (await create({ templateId: sellingAlone.id, recipients: [{ contactId: philippa.id }] })).id);
    const awaitingToken = tokenOf(linkOf(awaitingSent, philippa.id));
    ok(await placed(h, PHILIPPA_AT).call('payments.documents.sign', { token: awaitingToken, signature: typed('Philippa Wexcombe'), values: GOOD, card: 'tok_fake_declined' }), 'Philippa signing with a declined card');
    const awaiting = await once(h, awaitingSent.id, (d) => d.status === 'awaiting-payment', 'the order to await payment');

    const sealedSent = await send(h, (await create({ templateId: order.id, recipients: [{ contactId: philippa.id }] })).id);
    const sealedToken = tokenOf(linkOf(sealedSent, philippa.id));
    ok(await placed(h, PHILIPPA_AT).call('payments.documents.open', { token: sealedToken }), 'Philippa opening the order she completes');
    ok(await placed(h, PHILIPPA_AT).call('payments.documents.sign', { token: sealedToken, signature: typed('Philippa Wexcombe'), values: { ...GOOD, company: 'Wexcombe Botanicals' } }), 'Philippa signing it');
    const sealed = await once(h, sealedSent.id, (d) => d.status === 'completed', 'the order to complete');
    const sealedPdf = ok<{ pdfBase64: string; sha256: string }>(await owner().call('payments.documents.pdf', { id: sealed.id }), 'the signed PDF');

    const all = [viewed, signed, declined, draft, paid, awaiting, sealed];
    const rowIds: Record<string, string> = {};
    for (const d of all) rowIds[d.id] = (await rowOf(d.id, philippa.id)).id;
    const tokens: Record<string, string> = { [viewed.id]: tokenOf(linkOf(viewed, philippa.id)), [signed.id]: signedToken, [declined.id]: declinedToken, [paid.id]: paidToken, [awaiting.id]: awaitingToken, [sealed.id]: sealedToken };
    const graceRows = [...(await recipientRows(viewed.id)), ...(await recipientRows(signed.id)), ...(await recipientRows(paid.id))].filter((r) => r.contact_id === grace.id);
    const graceEvents = [...(await historyRows(viewed.id)), ...(await historyRows(signed.id))].filter((e) => e.contact_id === grace.id);
    const viewedPdfBefore = flat((await pdfText(ok<{ pdfBase64: string }>(await owner().call('payments.documents.pdf', { id: viewed.id }), 'the open PDF').pdfBase64)).join(' '));
    w = {
      philippa,
      grace,
      agreement,
      order,
      viewed,
      signed,
      declined,
      draft,
      paid,
      awaiting,
      sealed,
      rowIds,
      tokens,
      graceBefore: { rows: graceRows, events: graceEvents },
      sealedPdf: sealedPdf.pdfBase64,
      sealedSha: sealedPdf.sha256,
      viewedPdfBefore,
      philippaLinesBefore: (await lineText([...Object.values(rowIds), viewed.id])).text,
    };
    const before = await rowOf(signed.id, philippa.id);
    if (before.fills === null || before.signature === null || before.shown_email !== philippa.email) throw new Error(`setup: her signed row holds ${JSON.stringify(before)}`);
    if ((await rowOf(declined.id, philippa.id)).decline_reason === null) throw new Error('setup: no decline reason');
    if (!w.viewedPdfBefore.includes('Wexcombe') || !w.viewedPdfBefore.includes(flat(philippa.email))) throw new Error(`setup: the open PDF does not merge her in: ${w.viewedPdfBefore.slice(0, 300)}`);
    if ((await timers(viewed.id)) === 0 || (await timers(signed.id)) === 0) throw new Error('setup: no reminder is waiting on the open agreements');
    if (!w.philippaLinesBefore.includes('Wexcombe')) throw new Error('setup: her recipient lines never held her name');
    if (graceEvents.every((e) => e.address === null)) throw new Error("setup: Grace's history keeps no address");

    ok(await owner().call('contacts.erase', { id: philippa.id }), 'erasing Philippa');
    await completed(philippa.id);
  }, 10 * 60_000);

  it('regression: every link of hers opens, signs and declines nothing (not_found), on the open and the completed documents alike, and no recipient row holds it', async () => {
    const seen: Record<string, string[]> = {};
    for (const [doc, token] of Object.entries(w.tokens)) {
      seen[doc] = [
        codeOf(await visitor(h).call('payments.documents.open', { token })),
        codeOf(await visitor(h).call('payments.documents.sign', { token, signature: typed('Philippa Wexcombe'), values: GOOD })),
        codeOf(await visitor(h).call('payments.documents.decline', { token, reason: 'Not mine' })),
      ];
    }
    expect(seen).toEqual(Object.fromEntries(Object.keys(w.tokens).map((d) => [d, ['not_found', 'not_found', 'not_found']])));
    const rows = await Promise.all(Object.values(w.rowIds).map(recipientRow));
    expect(rows.filter((r) => r.token !== null).map((r) => r.document_id)).toEqual([]);
  });

  it("regression: the draft, sent, paid and awaiting-payment ones are withdrawn saying a recipient's data was erased; the declined one stays declined", async () => {
    const statuses = {
      viewed: (await read(h, w.viewed.id)).status,
      signed: (await read(h, w.signed.id)).status,
      draft: (await read(h, w.draft.id)).status,
      paid: (await read(h, w.paid.id)).status,
      awaiting: (await read(h, w.awaiting.id)).status,
      declined: (await read(h, w.declined.id)).status,
    };
    expect(statuses).toEqual({ viewed: 'withdrawn', signed: 'withdrawn', draft: 'withdrawn', paid: 'withdrawn', awaiting: 'withdrawn', declined: 'declined' });
    for (const id of [w.viewed.id, w.signed.id, w.draft.id, w.paid.id, w.awaiting.id]) expect((await documentDb(id)).withdraw_reason, id).toBe("A recipient's data was erased.");
    expect((await events(h, w.declined.id)).includes('withdrawn')).toBe(false);
  });

  it('regression: her fills, signature, decline reason, name, email and message ids are blank on every document not completed; her status and when she signed stay', async () => {
    const left: Record<string, unknown> = {};
    for (const id of [w.viewed.id, w.signed.id, w.declined.id, w.draft.id, w.paid.id, w.awaiting.id]) {
      const r = await recipientRow(w.rowIds[id] ?? '');
      left[id] = { contact: r.contact_id === r.id, signature: r.signature, fills: r.fills, decline: r.decline_reason, name: r.shown_name, email: r.shown_email, messages: r.sent_messages };
    }
    const blank = { contact: true, signature: null, fills: null, decline: null, name: null, email: null, messages: null };
    expect(left).toEqual(Object.fromEntries(Object.keys(left).map((k) => [k, blank])));
    const signedRow = await recipientRow(w.rowIds[w.signed.id] ?? '');
    expect([signedRow.status, signedRow.signed_at !== null]).toEqual(['signed', true]);
    expect((await recipientRow(w.rowIds[w.declined.id] ?? '')).status).toBe('declined');
  });

  it('regression: her history on the documents not completed takes her recipient id and keeps no device or address', async () => {
    for (const id of [w.viewed.id, w.signed.id, w.declined.id, w.paid.id, w.awaiting.id]) {
      const mine = (await historyRows(id)).filter((e) => e.contact_id === w.rowIds[id]);
      expect(mine.length, `her entries on ${id}`).toBeGreaterThan(0);
      expect(mine.filter((e) => e.device !== null || e.address !== null), `devices and addresses left on ${id}`).toEqual([]);
      expect((await historyRows(id)).filter((e) => e.contact_id === w.philippa.id)).toEqual([]);
    }
  });

  it('regression: the PDF and the values a document not completed was shown are gone: payments.documents.pdf answers not_found, and the database keeps neither', async () => {
    const pdfs: Record<string, string> = {};
    const kept: Record<string, { pdf: boolean; values: unknown }> = {};
    for (const id of [w.viewed.id, w.signed.id, w.declined.id, w.draft.id, w.paid.id, w.awaiting.id]) {
      pdfs[id] = codeOf(await owner().call('payments.documents.pdf', { id }));
      const d = await documentDb(id);
      kept[id] = { pdf: d.has_pdf, values: d.shown_values };
    }
    expect(pdfs).toEqual(Object.fromEntries(Object.keys(pdfs).map((k) => [k, 'not_found'])));
    expect(kept).toEqual(Object.fromEntries(Object.keys(kept).map((k) => [k, { pdf: false, values: null }])));
  });

  it("regression: no read of the open documents leads back to her: get, list and history answer neither her id, nor her email, nor her name", async () => {
    const leaks: Record<string, string[]> = {};
    for (const id of [w.viewed.id, w.signed.id, w.declined.id, w.draft.id, w.paid.id, w.awaiting.id, w.sealed.id]) leaks[`get ${id}`] = names(JSON.stringify(await read(h, id)), w.philippa);
    const listed = ok<{ documents: Doc[] }>(await owner().call('payments.documents.list', {}), 'listing documents').documents;
    const ours = new Set(Object.keys(w.rowIds));
    expect(listed.filter((d) => ours.has(d.id)).length, 'guard: all seven listed').toBe(7);
    leaks['list'] = names(JSON.stringify(listed.filter((d) => ours.has(d.id))), w.philippa);
    expect(leaks).toEqual(Object.fromEntries(Object.keys(leaks).map((k) => [k, []])));
  });

  it('regression: listing by her Contact id finds nothing, for every status', async () => {
    const byHer = ok<{ documents: Doc[] }>(await owner().call('payments.documents.list', { contactId: w.philippa.id }), 'listing by her id');
    expect(byHer.documents.map((d) => d.id)).toEqual([]);
    const byGrace = ok<{ documents: Doc[] }>(await owner().call('payments.documents.list', { contactId: w.grace.id }), 'listing by Grace');
    expect([w.viewed.id, w.signed.id, w.paid.id].filter((id) => !byGrace.documents.some((d) => d.id === id)), 'guard: Grace still finds hers').toEqual([]);
  });

  it("regression: Grace's rows and history are untouched, and her link on the withdrawn agreement opens it as withdrawn, showing nothing of Philippa, and signs nothing", async () => {
    const rows = [...(await recipientRows(w.viewed.id)), ...(await recipientRows(w.signed.id)), ...(await recipientRows(w.paid.id))].filter((r) => r.contact_id === w.grace.id);
    expect(rows).toEqual(w.graceBefore.rows);
    const evs = [...(await historyRows(w.viewed.id)), ...(await historyRows(w.signed.id))].filter((e) => e.contact_id === w.grace.id);
    expect(evs).toEqual(w.graceBefore.events);
    const token = rows.find((r) => r.document_id === w.signed.id)?.token ?? '';
    const page = ok<{ closed: string | null; document: { status: string } }>(await visitor(h).call('payments.documents.open', { token }), "Grace opening the withdrawn agreement");
    expect([page.document.status, page.closed]).toEqual(['withdrawn', "This document was withdrawn, so nothing can be signed: A recipient's data was erased."]);
    expect(names(JSON.stringify(page), w.philippa), "Philippa in Grace's page").toEqual([]);
    expect(codeOf(await visitor(h).call('payments.documents.sign', { token, signature: typed('Grace Hollins'), values: BIZ }))).toBe('invalid_input');
  });

  it('regression: a copy of the withdrawn agreement names nothing of her: refused, or made without her', async () => {
    const copy = await owner().call('payments.documents.clone', { id: w.signed.id });
    const verdict = copy.ok ? `made, naming ${names(JSON.stringify(copy.data), w.philippa).join(', ') || 'nothing of her'}` : copy.error.code;
    expect(['made, naming nothing of her', 'not_found', 'invalid_input'], said(copy)).toContain(verdict);
  });

  it('regression: the completed document stays sealed: the same bytes and SHA-256, its certificate with her name and email as signed, still downloadable by a Role that may only view documents', async () => {
    const now = ok<{ pdfBase64: string; sha256: string; signed: boolean }>(await owner().call('payments.documents.pdf', { id: w.sealed.id }), 'the signed PDF after');
    expect([now.pdfBase64 === w.sealedPdf, now.sha256, now.signed]).toEqual([true, w.sealedSha, true]);
    expect((await read(h, w.sealed.id)).sha256).toBe(w.sealedSha);
    const words = flat((await pdfText(now.pdfBase64)).join(' '));
    expect([words.includes('PhilippaWexcombe'), words.includes(flat(w.philippa.email))], 'the certificate names her as signed').toEqual([true, true]);
    const r = await recipientRow(w.rowIds[w.sealed.id] ?? '');
    expect({ name: r.shown_name, email: r.shown_email, signed: r.signature !== null, fills: r.fills !== null, rekeyed: r.contact_id === r.id }).toEqual({ name: 'Philippa Wexcombe', email: w.philippa.email, signed: true, fills: true, rekeyed: true });
    const viewer = await withRole(h, 'Sam', { rights: { contacts: ['view'], payments: ['view'] } }, async () => ({
      pdf: ok<{ pdfBase64: string }>(await rest(h, 'Sam').call('payments.documents.pdf', { id: w.sealed.id }), 'Sam, view only, downloading it').pdfBase64,
      get: ok<Doc>(await rest(h, 'Sam').call('payments.documents.get', { id: w.sealed.id }), 'Sam reading it'),
    }));
    expect([viewer.pdf === w.sealedPdf, viewer.get.status, viewer.get.sha256]).toEqual([true, 'completed', w.sealedSha]);
  });

  it('regression: the completed document is detached: its recipient and history take her recipient id, keeping their devices and addresses', async () => {
    const doc = await read(h, w.sealed.id);
    const rowId = w.rowIds[w.sealed.id] ?? '';
    expect(doc.recipients.map((r) => r.contactId)).toEqual([rowId]);
    const hist = await historyRows(w.sealed.id);
    expect(hist.filter((e) => e.contact_id === w.philippa.id)).toEqual([]);
    const mine = hist.filter((e) => e.contact_id === rowId);
    expect(mine.map((e) => e.action)).toEqual(expect.arrayContaining(['viewed', 'signed']));
    expect(mine.filter((e) => e.action === 'signed').every((e) => e.address === PHILIPPA_AT && e.device !== null)).toBe(true);
  });

  it("regression: contacts.erasures.get lists the completed document as kept (the business's legal record), the paid agreement's invoice (not the awaiting one, which took nothing), and her invoices and payments for the books", async () => {
    const e = await erasureOf(w.philippa.id);
    expect(e.kept.map((k) => Object.keys(k).sort())).toEqual(e.kept.map(() => ['count', 'ids', 'module', 'what', 'why']));
    const signed = e.kept.find((k) => k.what === 'signed documents');
    expect(signed && { module: signed.module, ids: signed.ids, count: signed.count, legal: signed.why.includes('legal record') }).toEqual({ module: 'payments', ids: [w.sealed.id], count: 1, legal: true });
    const invoices = e.kept.find((k) => k.what === 'invoices paid for withdrawn documents');
    expect(invoices && { module: invoices.module, ids: invoices.ids, count: invoices.count }).toEqual({ module: 'payments', ids: [w.paid.invoiceId], count: 1 });
    const books = e.kept.filter((k) => k.what === 'invoices' || k.what === 'payments');
    expect(books.map((k) => ({ module: k.module, what: k.what, counted: k.count === k.ids.length && k.count > 0, books: k.why.includes('Financial records are kept') }))).toEqual([
      { module: 'payments', what: 'invoices', counted: true, books: true },
      { module: 'payments', what: 'payments', counted: true, books: true },
    ]);
    expect(books[0]?.ids).toContain(w.paid.invoiceId);
    expect(e.kept.map((k) => k.what).sort()).toEqual(['invoices', 'invoices paid for withdrawn documents', 'payments', 'signed documents']);
  });

  it('regression: the paid agreement is withdrawn but its invoice and payment stay as they were', async () => {
    const invoice = ok<{ invoice: { status: string } }>(await owner().call('payments.invoices.pdf', { id: w.paid.invoiceId }), 'its invoice').invoice;
    expect(invoice.status).toBe('paid');
    const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM payments.payments WHERE invoice_id = $1 AND status = 'succeeded'", [w.paid.invoiceId]);
    expect(Number(rows[0]?.n), 'its payment').toBe(1);
  });

  it("regression: once the erasure worker ran, the Activity log lines of her recipient rows and of the documents not completed are blank; the completed document's keep her name as signed", async () => {
    const open = [w.viewed.id, w.signed.id, w.declined.id, w.draft.id, w.paid.id, w.awaiting.id];
    const openIds = [...open.map((id) => w.rowIds[id] ?? ''), ...open];
    const lines = await lineText(openIds);
    expect(lines.n, 'guard: there are lines').toBeGreaterThan(0);
    expect(names(lines.text, w.philippa)).toEqual([]);
    const { rows } = await h.pools.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM activity_log_lines WHERE record_id = ANY($1::uuid[]) AND NOT (coalesce(before, '{"erased": true}'::jsonb) = '{"erased": true}'::jsonb AND coalesce(after, '{"erased": true}'::jsonb) = '{"erased": true}'::jsonb)`,
      [openIds],
    );
    expect(Number(rows[0]?.n), 'lines not blanked').toBe(0);
    const sealedLines = await lineText([w.rowIds[w.sealed.id] ?? '']);
    expect(sealedLines.text.includes('Philippa Wexcombe'), "the completed document's recipient line keeps her name as signed").toBe(true);
  });

  it("regression: Grace's own recipient lines keep her values", async () => {
    const grace = await lineText(w.graceBefore.rows.map((r) => r.id));
    expect(grace.text.includes('Hollins')).toBe(true);
  });

  describe('the app role cannot forge what only an erasure may change', () => {
    let lena: Person;
    let liveSealed: Doc;
    let liveOpen: Doc;
    let mira: Person;
    let miraOpen: Doc;
    let miraSealed: Doc;
    let nadia: Person;
    let nadiaOpen: Doc;
    beforeAll(async () => {
      lena = await person(h, 'Lena', 'Marchetti');
      const s = await send(h, (await create({ templateId: w.order.id, recipients: [{ contactId: lena.id }] })).id);
      ok(await placed(h, GRACE_AT).call('payments.documents.sign', { token: tokenOf(linkOf(s, lena.id)), signature: typed('Lena Marchetti'), values: GOOD }), 'Lena signing');
      liveSealed = await once(h, s.id, (d) => d.status === 'completed', "Lena's order to complete");
      liveOpen = await send(h, (await create({ templateId: w.order.id, recipients: [{ contactId: lena.id }], remindEveryDays: 1 })).id);
      liveReminded = liveOpen.id;
      ok(await placed(h, GRACE_AT).call('payments.documents.open', { token: tokenOf(linkOf(liveOpen, lena.id)) }), 'Lena opening her open order');
      mira = await person(h, 'Mira', 'Castellano');
      miraOpen = await send(h, (await create({ templateId: w.order.id, recipients: [{ contactId: mira.id }] })).id);
      const ms = await send(h, (await create({ templateId: w.order.id, recipients: [{ contactId: mira.id }] })).id);
      ok(await placed(h, GRACE_AT).call('payments.documents.sign', { token: tokenOf(linkOf(ms, mira.id)), signature: typed('Mira Castellano'), values: GOOD }), 'Mira signing');
      miraSealed = await once(h, ms.id, (d) => d.status === 'completed', "Mira's order to complete");
      nadia = await person(h, 'Nadia', 'Okonkwo', 'Acme', { phone: '+14155550142' });
      nadiaOpen = await send(h, (await create({ templateId: w.order.id, recipients: [{ contactId: nadia.id }] })).id);
    }, 5 * 60_000);

    it("regression: re-keying or blanking a live Contact's recipient rows is refused", async () => {
      const sealedRow = (await rowOf(liveSealed.id, lena.id)).id;
      const openRow = (await rowOf(liveOpen.id, lena.id)).id;
      const tries = {
        rekeySealed: refusedSql(await asApp('UPDATE payments.document_recipients SET contact_id = id WHERE id = $1', [sealedRow])),
        nameSealed: refusedSql(await asApp('UPDATE payments.document_recipients SET shown_name = NULL, shown_email = NULL WHERE id = $1', [sealedRow])),
        signatureSealed: refusedSql(await asApp('UPDATE payments.document_recipients SET signature = NULL, fills = NULL WHERE id = $1', [sealedRow])),
        rekeyOpen: refusedSql(await asApp('UPDATE payments.document_recipients SET contact_id = id WHERE id = $1', [openRow])),
        nameOpen: refusedSql(await asApp('UPDATE payments.document_recipients SET shown_name = NULL WHERE id = $1', [openRow])),
        emailOpen: refusedSql(await asApp('UPDATE payments.document_recipients SET shown_email = NULL WHERE id = $1', [openRow])),
      };
      expect(tries).toEqual({ rekeySealed: 'refused', nameSealed: 'refused', signatureSealed: 'refused', rekeyOpen: 'refused', nameOpen: 'refused', emailOpen: 'refused' });
      expect((await rowOf(liveSealed.id, lena.id)).shown_name).toBe('Lena Marchetti');
    });

    it("regression: re-keying a live Contact's history or blanking its devices and addresses is refused", async () => {
      const sealedRow = (await rowOf(liveSealed.id, lena.id)).id;
      const openRow = (await rowOf(liveOpen.id, lena.id)).id;
      const tries = {
        rekeySealed: refusedSql(await asApp('UPDATE payments.document_events SET contact_id = $2 WHERE document_id = $1 AND contact_id = $3', [liveSealed.id, sealedRow, lena.id])),
        deviceSealed: refusedSql(await asApp('UPDATE payments.document_events SET device = NULL, address = NULL WHERE document_id = $1 AND device IS NOT NULL', [liveSealed.id])),
        rekeyOpen: refusedSql(await asApp('UPDATE payments.document_events SET contact_id = $2 WHERE document_id = $1 AND contact_id = $3', [liveOpen.id, openRow, lena.id])),
        deviceOpen: refusedSql(await asApp('UPDATE payments.document_events SET device = NULL WHERE document_id = $1 AND device IS NOT NULL', [liveOpen.id])),
        addressOpen: refusedSql(await asApp("UPDATE payments.document_events SET address = '192.0.2.1' WHERE document_id = $1 AND contact_id = $2", [liveOpen.id, lena.id])),
      };
      expect(tries).toEqual({ rekeySealed: 'refused', deviceSealed: 'refused', rekeyOpen: 'refused', deviceOpen: 'refused', addressOpen: 'refused' });
    });

    it("regression: blanking or re-keying again the erased Philippa's kept completed document is refused", async () => {
      const rowId = w.rowIds[w.sealed.id] ?? '';
      const tries = {
        name: refusedSql(await asApp('UPDATE payments.document_recipients SET shown_name = NULL WHERE id = $1', [rowId])),
        signature: refusedSql(await asApp('UPDATE payments.document_recipients SET signature = NULL WHERE id = $1', [rowId])),
        device: refusedSql(await asApp('UPDATE payments.document_events SET device = NULL, address = NULL WHERE document_id = $1 AND device IS NOT NULL', [w.sealed.id])),
        pdf: refusedSql(await asApp('UPDATE payments.documents SET shown_pdf = NULL, shown_values = NULL WHERE id = $1', [w.sealed.id])),
      };
      expect(tries).toEqual({ name: 'refused', signature: 'refused', device: 'refused', pdf: 'refused' });
    });

    it("regression: blanking a live Contact's open document's shown PDF or values is refused", async () => {
      expect(refusedSql(await asApp('UPDATE payments.documents SET shown_pdf = NULL, shown_values = NULL WHERE id = $1', [liveOpen.id]))).toBe('refused');
    });

    it('regression: as the app role, a bare contact_erasures row for a living, unerased Contact is refused: none is recorded for the erasure worker, and nothing of their documents changes', async () => {
      const where = await placeOf(mira.id);
      const forged = await asApp('INSERT INTO contact_erasures (sub_account_id, account_id, contact_id) VALUES ($1, $2, $3)', [where.sub, where.account, mira.id]);
      const recorded = Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM contact_erasures WHERE contact_id = $1', [mira.id])).rows[0]?.n ?? 0);
      const after = await documentDb(miraOpen.id);
      const rows = await recipientRows(miraOpen.id);
      const sealedRecipients = (await recipientRows(miraSealed.id)).map((r) => r.contact_id);
      expect({
        forged: refusedSql(forged),
        recorded,
        status: after.status,
        pdf: after.has_pdf,
        values: after.shown_values !== null,
        open: rows.map((r) => ({ contact: r.contact_id, token: r.token !== null, name: r.shown_name })),
        sealedRecipients,
      }).toEqual({
        forged: 'refused',
        recorded: 0,
        status: 'sent',
        pdf: true,
        values: true,
        open: [{ contact: mira.id, token: true, name: 'Mira Castellano' }],
        sealedRecipients: [mira.id],
      });
      expect((await read(h, miraOpen.id)).status).toBe('sent');
      expect(codeOf(await owner().call('contacts.get', { id: mira.id }))).toBe('ok');
    });

    it('regression: as the app role, marking a living Contact erased by erased_at is refused (contacts 0018), and so is adding the erasure row, whether or not she was blanked in part: none is recorded, erased_at stays unset, and nothing of their documents changes', async () => {
      const where = await placeOf(nadia.id);
      const insert = () => asApp('INSERT INTO contact_erasures (sub_account_id, account_id, contact_id) VALUES ($1, $2, $3)', [where.sub, where.account, nadia.id]);
      const marked = await asApp('UPDATE contacts SET erased_at = now() WHERE id = $1', [nadia.id]);
      const alone = await insert();
      const partly = await asApp("UPDATE contacts SET first_name = 'Erased', last_name = NULL, email = NULL, emails = '[]' WHERE id = $1", [nadia.id]);
      const blankedButPhone = await insert();
      const recorded = Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM contact_erasures WHERE contact_id = $1', [nadia.id])).rows[0]?.n ?? 0);
      const erasedAt = (await h.pools.admin.query<{ erased_at: Date | null }>('SELECT erased_at FROM contacts WHERE id = $1', [nadia.id])).rows[0]?.erased_at ?? null;
      const after = await documentDb(nadiaOpen.id);
      const rows = await recipientRows(nadiaOpen.id);
      const privilege = (r: { count: number } | { error: string }) => ('error' in r && /permission denied/i.test(r.error) ? 'permission denied' : refusedSql(r));
      expect({
        marked: privilege(marked),
        alone: privilege(alone),
        partly: refusedSql(partly),
        blankedButPhone: privilege(blankedButPhone),
        recorded,
        erasedAt,
        status: after.status,
        pdf: after.has_pdf,
        values: after.shown_values !== null,
        open: rows.map((r) => ({ contact: r.contact_id, token: r.token !== null, name: r.shown_name })),
      }).toEqual({
        marked: 'permission denied',
        alone: 'permission denied',
        partly: 'changed 1',
        blankedButPhone: 'permission denied',
        recorded: 0,
        erasedAt: null,
        status: 'sent',
        pdf: true,
        values: true,
        open: [{ contact: nadia.id, token: true, name: 'Nadia Okonkwo' }],
      });
    });

    it("regression: on the migration role, an erasure row after erased_at alone or after a Contact blanked only in part is still refused (contacts 0017's shape check), and the transaction leaves nothing", async () => {
      const where = await placeOf(nadia.id);
      const client = await h.pools.migrator.connect();
      const step = async (sql: string, params: unknown[]): Promise<string> => {
        await client.query('SAVEPOINT probe');
        try {
          const r = await client.query(sql, params);
          await client.query('RELEASE SAVEPOINT probe');
          return `changed ${r.rowCount ?? 0}`;
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT probe');
          return 'refused';
        }
      };
      const insert = 'INSERT INTO contact_erasures (sub_account_id, account_id, contact_id) VALUES ($1, $2, $3)';
      let tries: Record<string, string>;
      try {
        await client.query('BEGIN');
        tries = {
          marked: await step('UPDATE contacts SET erased_at = now() WHERE id = $1', [nadia.id]),
          alone: await step(insert, [where.sub, where.account, nadia.id]),
          partly: await step("UPDATE contacts SET first_name = 'Erased', last_name = NULL, email = NULL, emails = '[]' WHERE id = $1", [nadia.id]),
          blankedButPhone: await step(insert, [where.sub, where.account, nadia.id]),
        };
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
      expect(tries).toEqual({ marked: 'changed 1', alone: 'refused', partly: 'changed 1', blankedButPhone: 'refused' });
      const recorded = Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM contact_erasures WHERE contact_id = $1', [nadia.id])).rows[0]?.n ?? 0);
      const erasedAt = (await h.pools.admin.query<{ erased_at: Date | null }>('SELECT erased_at FROM contacts WHERE id = $1', [nadia.id])).rows[0]?.erased_at ?? null;
      expect({ recorded, erasedAt, status: (await documentDb(nadiaOpen.id)).status }).toEqual({ recorded: 0, erasedAt: null, status: 'sent' });
    });
  });

  describe("a restore's replay of the journaled erasure", () => {
    let theo: Person;
    let open: Doc;
    let sealed: Doc;
    let sealedPdf: string;
    let replayed: string;
    beforeAll(async () => {
      theo = await person(h, 'Theodora', 'Quillfeather');
      open = await send(h, (await create({ templateId: w.agreement.id, recipients: [{ contactId: theo.id, as: 'Client' }, { contactId: w.grace.id, as: 'Business' }], remindEveryDays: 1 })).id);
      ok(await placed(h, PHILIPPA_AT).call('payments.documents.open', { token: tokenOf(linkOf(open, theo.id)) }), 'Theodora opening her agreement');
      const s = await send(h, (await create({ templateId: w.order.id, recipients: [{ contactId: theo.id }] })).id);
      ok(await placed(h, PHILIPPA_AT).call('payments.documents.sign', { token: tokenOf(linkOf(s, theo.id)), signature: typed('Theodora Quillfeather'), values: GOOD }), 'Theodora signing her order');
      sealed = await once(h, s.id, (d) => d.status === 'completed', "Theodora's order to complete");
      sealedPdf = ok<{ pdfBase64: string }>(await owner().call('payments.documents.pdf', { id: sealed.id }), 'her signed PDF').pdfBase64;
      w.tokens[`theo:${open.id}`] = tokenOf(linkOf(open, theo.id));
      const where = await placeOf(theo.id);
      const entry = { accountId: where.account, id: randomUUID(), subAccountId: where.sub, at: new Date(h.clock.now()).toISOString(), kind: 'erasure', eventType: 'contacts.erased', ref: { contactId: theo.id, erasedAt: new Date(h.clock.now()).toISOString() } };
      replayed = (await h.pools.migrator.query<{ r: string }>('SELECT recovery.replay_entry($1::jsonb) AS r', [JSON.stringify(entry)])).rows[0]?.r ?? '';
    }, 5 * 60_000);

    it('regression: the replay erases her, withdraws the open agreement and blanks her on it, and keeps the completed order sealed and detached', async () => {
      expect(replayed).toBe('applied');
      expect(codeOf(await owner().call('contacts.get', { id: theo.id }))).toBe('not_found');
      const doc = ok<Doc & { withdrawReason: string | null }>(await owner().call('payments.documents.get', { id: open.id }), 'reading her agreement');
      expect([doc.status, doc.withdrawReason]).toEqual(['withdrawn', "A recipient's data was erased."]);
      const mine = (await recipientRows(open.id)).find((r) => r.contact_id === r.id);
      expect(mine && { token: mine.token, name: mine.shown_name, email: mine.shown_email }).toEqual({ token: null, name: null, email: null });
      expect((await documentDb(open.id)).has_pdf).toBe(false);
      expect(codeOf(await visitor(h).call('payments.documents.open', { token: w.tokens[`theo:${open.id}`] ?? '' }))).toBe('not_found');
      expect(ok<{ documents: Doc[] }>(await owner().call('payments.documents.list', { contactId: theo.id }), 'listing by her id').documents).toEqual([]);
      const now = ok<{ pdfBase64: string }>(await owner().call('payments.documents.pdf', { id: sealed.id }), 'her signed PDF after').pdfBase64;
      expect(now === sealedPdf).toBe(true);
      expect((await read(h, sealed.id)).recipients.some((r) => r.contactId === theo.id)).toBe(false);
      const e = await erasureOf(theo.id);
      expect(e.kept.map((k) => [k.what, k.ids])).toEqual([['signed documents', [sealed.id]]]);
    });

    it('regression: a second replay of the same erasure changes nothing', async () => {
      const where = await placeOf(theo.id);
      const before = { kept: (await erasureOf(theo.id)).kept, rows: await recipientRows(open.id) };
      const entry = { accountId: where.account, id: randomUUID(), subAccountId: where.sub, at: new Date(h.clock.now()).toISOString(), kind: 'erasure', eventType: 'contacts.erased', ref: { contactId: theo.id } };
      await h.pools.migrator.query('SELECT recovery.replay_entry($1::jsonb)', [JSON.stringify(entry)]);
      expect({ kept: (await erasureOf(theo.id)).kept, rows: await recipientRows(open.id) }).toEqual(before);
    });

    it('regression: no reminder goes for the withdrawn agreements, after the erasure or its replay: none to Grace, none in their history', async () => {
      expect([await timers(w.viewed.id), await timers(w.signed.id)], 'the erasure called off their reminders').toEqual([0, 0]);
      const mark = h.fakes.email.sent.length;
      await days(3);
      expect(await reminded(liveReminded), "guard: Lena's live open order was reminded meanwhile").toBeGreaterThan(0);
      expect({ viewed: await reminded(w.viewed.id), signed: await reminded(w.signed.id), replayed: await reminded(open.id) }).toEqual({ viewed: 0, signed: 0, replayed: 0 });
      expect(h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(w.grace.email)).map((m) => JSON.stringify(m).slice(0, 160))).toEqual([]);
    }, 10 * 60_000);
  });
});
