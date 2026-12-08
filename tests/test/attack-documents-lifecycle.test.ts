// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Harness, Outcome } from '../src/index.ts';
import { bootPayments, payAccount } from './attack-payments.ts';
import {
  GOOD,
  OWNER,
  agreementTree,
  clientTree,
  createTemplate,
  events,
  field,
  flat,
  pdfText,
  linkOf,
  ok,
  once,
  para,
  person,
  prose,
  read,
  rest,
  said,
  send,
  settle,
  template,
  text,
  tokenOf,
  tree,
  typed,
  verdict,
  visitor,
  type Doc,
  type Template,
} from './attack-documents-fields.ts';

const DAY = 24 * 60 * 60 * 1000;

let h: Harness;
beforeAll(async () => {
  h = await bootPayments({ engine: true, template: await acceptanceTemplate() });
  await payAccount(h, 'Acme');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type Full = Doc & { remindEveryDays: number | null; business: { role: string } | null; templateId: string; templateVersion: number; recordId: string | null };

async function create(input: Record<string, unknown>, subAccount = 'Acme'): Promise<Full> {
  return ok<Full>(await rest(h, OWNER, subAccount).call('payments.documents.create', input), `making a document ${JSON.stringify(input).slice(0, 120)}`);
}
const reminded = async (id: string) => (await events(h, id)).filter((a) => a === 'reminded').length;
const mailsTo = (email: string, mark: number) => h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(email));
async function days(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await h.clock.advance(DAY);
    await settle(h);
  }
}
const dayFromNow = (n: number) => new Date(h.clock.now() + n * DAY).toISOString().slice(0, 10);
function entryOf(outcome: Outcome, what: string): string {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: the write names no Activity log entry`);
  return id;
}

describe('reminders', () => {
  it('regression: every remindEveryDays an unsigned recipient whose turn it is gets her link again, ten times at most', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Reminded');
    const made = await create({ templateId: t.id, recipients: [{ contactId: ada.id }], remindEveryDays: 1 });
    expect(made.remindEveryDays).toBe(1);
    const sent = await send(h, made.id);
    const link = linkOf(sent, ada.id);
    await settle(h);
    const mark = h.fakes.email.sent.length;
    await days(1);
    expect(await reminded(sent.id), 'one reminder after a day').toBe(1);
    expect(mailsTo(ada.email, mark).some((m) => `${m.text ?? ''}${m.html ?? ''}`.includes(link)), 'the reminder holds her own link').toBe(true);
    await days(13);
    expect(await reminded(sent.id), 'ten reminders, then no more').toBe(10);
    expect((await read(h, sent.id)).status).toBe('sent');
  }, 10 * 60_000);

  it('regression: reminders stop once the document is completed', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Completes');
    const sent = await send(h, (await create({ templateId: t.id, recipients: [{ contactId: ada.id }], remindEveryDays: 1 })).id);
    await days(1);
    expect(await reminded(sent.id)).toBe(1);
    ok(await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(sent, ada.id)), signature: typed('Ada Completes'), values: GOOD }), 'Ada signing');
    await once(h, sent.id, (d) => d.status === 'completed', 'it to complete');
    await days(3);
    expect(await reminded(sent.id)).toBe(1);
  }, 10 * 60_000);

  it('regression: reminders stop once the document is withdrawn', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Withdrawn');
    const sent = await send(h, (await create({ templateId: t.id, recipients: [{ contactId: ada.id }], remindEveryDays: 1 })).id);
    await days(1);
    ok(await rest(h).call('payments.documents.withdraw', { id: sent.id, reason: 'Sent by mistake', notify: false }), 'withdrawing it');
    const after = await reminded(sent.id);
    await days(3);
    expect(await reminded(sent.id)).toBe(after);
  }, 10 * 60_000);

  it('regression: reminders stop past the last day to sign', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Expires');
    const sent = await send(h, (await create({ templateId: t.id, recipients: [{ contactId: ada.id }], remindEveryDays: 1, expiresOn: dayFromNow(2) })).id);
    await days(4);
    const atExpiry = await reminded(sent.id);
    expect(atExpiry, 'at most one a day up to the last day').toBeLessThanOrEqual(3);
    await days(4);
    expect(await reminded(sent.id), 'none after it').toBe(atExpiry);
    expect((await read(h, sent.id)).status).toBe('expired');
  }, 10 * 60_000);

  it('regression: remindEveryDays outside 1 to 30 is refused', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Bounds');
    const seen = [0, 31, 1.5].map(async (n) => verdict(await rest(h).call('payments.documents.create', { templateId: t.id, recipients: [{ contactId: ada.id }], remindEveryDays: n })));
    expect(await Promise.all(seen)).toEqual(['invalid_input remindEveryDays', 'invalid_input remindEveryDays', 'invalid_input remindEveryDays']);
  }, 5 * 60_000);

  it('regression: Remind now sends the unsigned recipient her link at once; with nobody left to remind it is kept and sends nothing; on a completed document it is refused', async () => {
    const t = await template(h, { body: prose(agreementTree()) });
    const ada = await person(h, 'Ada', 'Nudged');
    const sent = await send(h, (await create({ templateId: t.id, recipients: [{ contactId: ada.id }], businessRole: 'Business' })).id);
    await settle(h);
    let mark = h.fakes.email.sent.length;
    const now = ok<{ reminded: number }>(await rest(h).call('payments.documents.remind', { id: sent.id }), 'reminding now');
    expect(now.reminded).toBe(1);
    await settle(h);
    expect(mailsTo(ada.email, mark).length).toBeGreaterThan(0);
    ok(await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(sent, ada.id)), signature: typed('Ada Nudged'), values: GOOD }), 'Ada signing');
    await settle(h);
    expect((await read(h, sent.id)).status, 'guard: it waits for the business').toBe('sent');
    const before = await events(h, sent.id);
    mark = h.fakes.email.sent.length;
    const nobody = await rest(h).call('payments.documents.remind', { id: sent.id });
    expect(nobody.ok, said(nobody)).toBe(true);
    expect((nobody.ok ? (nobody.data as { reminded: number }) : { reminded: -1 }).reminded).toBe(0);
    await settle(h);
    expect({ events: await events(h, sent.id), mails: mailsTo(ada.email, mark).length }).toEqual({ events: before, mails: 0 });
    ok(await rest(h).call('payments.documents.countersign', { id: sent.id, signature: typed('Jordan Reyes'), values: { 'biz-title': 'Jordan Reyes, Director' } }), 'the business countersigning');
    await once(h, sent.id, (d) => d.status === 'completed', 'it to complete');
    const late = await rest(h).call('payments.documents.remind', { id: sent.id });
    expect(verdict(late), said(late)).toBe('invalid_input id');
  }, 5 * 60_000);
});

describe('links shared by hand (send channel link)', () => {
  it("regression: answers the links, sends no message, starts the first signer's turn, and the later signer's turn still comes", async () => {
    const t = await template(h, { body: prose(agreementTree()) });
    const [ada, bob] = [await person(h, 'Ada', 'Linked'), await person(h, 'Bob', 'Linked')];
    const made = await create({ templateId: t.id, recipients: [{ contactId: ada.id, order: 1 }, { contactId: bob.id, order: 2 }] });
    const mark = h.fakes.email.sent.length;
    const out = ok<{ documents: Doc[] }>(await rest(h).call('payments.documents.send', { ids: [made.id], channels: ['link'] }), 'sharing the links by hand');
    const doc = out.documents[0];
    if (!doc) throw new Error('no document answered');
    await settle(h);
    expect(doc.status).toBe('sent');
    expect(doc.recipients.find((r) => r.contactId === ada.id)?.status).toBe('sent');
    expect(linkOf(doc, ada.id)).toMatch(/^https:\/\//);
    expect([mailsTo(ada.email, mark).length, mailsTo(bob.email, mark).length], 'no email went').toEqual([0, 0]);
    expect((await events(h, made.id)).filter((a) => a === 'sent')).toEqual([]);
    ok(await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(doc, ada.id)), signature: typed('Ada Linked'), values: GOOD }), 'Ada signing');
    const turned = await once(h, made.id, (d) => d.recipients.find((r) => r.contactId === bob.id)?.status === 'sent', "Bob's turn");
    const bobLink = linkOf(turned, bob.id);
    const signed = await visitor(h).call('payments.documents.sign', { token: tokenOf(bobLink), signature: typed('Bob Linked'), values: { 'biz-title': 'Bob Linked, Partner' } });
    expect(signed.ok, said(signed)).toBe(true);
    await once(h, made.id, (d) => d.status === 'completed', 'it to complete');
  }, 5 * 60_000);
});

describe('copying a document (clone)', () => {
  it('regression: a new draft with the same template, recipients, roles, order, business role and reminders; the source unchanged; from Birch not found', async () => {
    const t = await template(h, { body: prose(agreementTree()) });
    const [ada, vic] = [await person(h, 'Ada', 'Cloned'), await person(h, 'Vic', 'Cloned')];
    const source = await send(h, (await create({ templateId: t.id, recipients: [{ contactId: ada.id, order: 3, as: 'Client' }, { contactId: vic.id, role: 'viewer' }], businessRole: 'Business', remindEveryDays: 4 })).id);
    const before = await read(h, source.id);
    const copy = ok<Full>(await rest(h).call('payments.documents.clone', { id: source.id }), 'copying it');
    expect(copy.id).not.toBe(source.id);
    const shape = (d: Full) => ({
      templateId: d.templateId,
      remindEveryDays: d.remindEveryDays,
      business: d.business?.role ?? null,
      recipients: d.recipients.map((r) => ({ contactId: r.contactId, role: r.role, as: r.as, order: (r as unknown as { order: number | null }).order })),
    });
    const src = before as Full;
    expect(shape(copy)).toEqual(shape(src));
    expect(copy.status).toBe('draft');
    expect(copy.recipients.every((r) => r.url === null && r.status === 'waiting'), 'nothing sent').toBe(true);
    expect(await read(h, source.id)).toEqual(before);
    const fromBirch = await rest(h, OWNER, 'Birch').call('payments.documents.clone', { id: source.id });
    const missing = await rest(h, OWNER, 'Birch').call('payments.documents.clone', { id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' });
    expect(verdict(missing).startsWith('not_found'), said(missing)).toBe(true);
    expect(said(fromBirch)).toBe(said(missing));
  }, 5 * 60_000);
});

describe('templates duplicated and deleted', () => {
  it("regression: duplicate makes a new template at version 1 with the same fields, items and payment, 'Copy of' its title; the source unchanged; from Birch not found", async () => {
    const t = await template(h, { body: prose(agreementTree()) });
    const source = ok<Template & { title: string; version: number; body: unknown }>(await rest(h).call('payments.documents.templates.get', { id: t.id }), 'reading it');
    const copy = ok<Template & { title: string; version: number; body: unknown; payment: string }>(await rest(h).call('payments.documents.templates.duplicate', { id: t.id }), 'duplicating it');
    expect([copy.id !== t.id, copy.title, copy.version, copy.roles, copy.signingFields]).toEqual([true, `Copy of ${source.title}`, 1, source.roles, source.signingFields]);
    expect(ok(await rest(h).call('payments.documents.templates.get', { id: t.id }), 'reading the source again')).toEqual(source);
    const fromBirch = await rest(h, OWNER, 'Birch').call('payments.documents.templates.duplicate', { id: t.id });
    const missing = await rest(h, OWNER, 'Birch').call('payments.documents.templates.duplicate', { id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' });
    expect(said(fromBirch)).toBe(said(missing));
  }, 5 * 60_000);

  it('regression: a deleted template leaves the list and makes no new document, a document made before still signs and completes, and undo brings the template back', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Before');
    const earlier = await send(h, (await create({ templateId: t.id, recipients: [{ contactId: ada.id }] })).id);
    const deleted = await rest(h).call('payments.documents.templates.delete', { id: t.id });
    expect(deleted.ok, said(deleted)).toBe(true);
    const listed = ok<{ templates: { id: string }[] }>(await rest(h).call('payments.documents.templates.list', {}), 'listing templates');
    expect(listed.templates.some((x) => x.id === t.id)).toBe(false);
    const fresh = await rest(h).call('payments.documents.create', { templateId: t.id, recipients: [{ contactId: ada.id }] });
    expect(verdict(fresh).split(' ')[0], said(fresh)).toBe('not_found');
    const signed = await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(earlier, ada.id)), signature: typed('Ada Before'), values: GOOD });
    expect(signed.ok, said(signed)).toBe(true);
    await once(h, earlier.id, (d) => d.status === 'completed', 'the earlier document to complete');
    const pdf = ok<{ signed: boolean }>(await rest(h).call('payments.documents.pdf', { id: earlier.id }), 'its signed PDF');
    expect(pdf.signed).toBe(true);
    ok(await rest(h).call('activity-log.undo', { entryId: entryOf(deleted, 'the delete') }), 'undoing the delete');
    const back = await rest(h).call('payments.documents.templates.get', { id: t.id });
    expect(back.ok, said(back)).toBe(true);
    const again = await rest(h).call('payments.documents.create', { templateId: t.id, recipients: [{ contactId: ada.id }] });
    expect(again.ok, said(again)).toBe(true);
  }, 5 * 60_000);
});

describe('workflows started by documents', () => {
  const step = (tag: string) => ({ id: `tag-${tag}`, kind: 'tags', action: 'add', tags: [tag], next: null });
  async function listening(name: string, kind: string, options: Record<string, unknown>, tag: string): Promise<string> {
    const s = step(tag);
    const definition = { format: 1, triggers: [{ id: `t-${tag}`, kind, options, filter: null, start: s.id }], steps: [s], settings: {} };
    const made = ok<{ id: string }>(await rest(h).call('workflows.create', { name, type: 'marketing', from: definition }), `making the workflow '${name}'`);
    ok(await rest(h).call('workflows.publish', { id: made.id }), `publishing '${name}'`);
    return made.id;
  }
  const enrollments = async (workflowId: string, recordId: string) =>
    ok<{ enrollments: { test?: boolean }[] }>(await rest(h).call('workflows.enrollments.list', { workflowId, recordId, limit: 50 }), 'listing enrollments').enrollments.filter((e) => e.test !== true).length;
  async function until(read: () => Promise<number>, what: string): Promise<number> {
    for (let i = 0; i < 60; i++) {
      await settle(h);
      const n = await read();
      if (n > 0) return n;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  it("regression: document.signed and document.completed (for its template) start a run for the signer's Contact; one for another template does not", async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const other: Template = await template(h, { body: prose(clientTree()) });
    const signedWf = await listening('Thank the signer', 'document.signed', { templateId: t.id }, 'signed-doc');
    const completedWf = await listening('Start onboarding', 'document.completed', { templateId: t.id }, 'completed-doc');
    const otherWf = await listening('Other contract signed', 'document.signed', { templateId: other.id }, 'other-doc');
    const ada = await person(h, 'Ada', 'Workflow');
    const sent = await send(h, (await create({ templateId: t.id, recipients: [{ contactId: ada.id }] })).id);
    ok(await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(sent, ada.id)), signature: typed('Ada Workflow'), values: GOOD }), 'Ada signing');
    await once(h, sent.id, (d) => d.status === 'completed', 'it to complete');
    expect(await until(() => enrollments(signedWf, ada.id), 'the signed workflow')).toBe(1);
    expect(await until(() => enrollments(completedWf, ada.id), 'the completed workflow')).toBe(1);
    await settle(h);
    expect(await enrollments(otherWf, ada.id), "another template's workflow").toBe(0);
  }, 5 * 60_000);
});

describe('a written document is one prose component', () => {
  const signing = () => tree(para(text('Agreed: '), field({ id: 'sign', kind: 'signature', role: 'Client' })));
  const proseOf = (doc: unknown) => ({ type: 'prose', props: { doc } });
  const body = (...parts: unknown[]) => ({ format: 1, kind: 'print' as const, body: parts });
  const refusal = (outcome: Outcome) => (outcome.ok ? 'ok' : `${outcome.error.code} ${outcome.error.message} ${JSON.stringify(outcome.error.fields ?? [])}`);

  it('regression: two prose components are refused, naming the problem', async () => {
    const two = await createTemplate(h, { body: body(proseOf(signing()), proseOf(tree(para(text('More words'))))) });
    expect(verdict(two).split(' ')[0], said(two)).toBe('invalid_input');
    expect(refusal(two)).toMatch(/one prose/i);
  }, 5 * 60_000);

  it('regression: a prose beside a heading or a signature block is refused, naming them', async () => {
    const beside = await createTemplate(h, { body: body({ type: 'heading', props: { text: 'Agreement' } }, proseOf(signing()), { type: 'signature', props: { signer: 'Witness' } }) });
    expect(verdict(beside).split(' ')[0], said(beside)).toBe('invalid_input');
    expect(refusal(beside)).toMatch(/heading/);
    expect(refusal(beside)).toMatch(/signature/);
  }, 5 * 60_000);

  it('regression: a page header and footer beside the prose are accepted', async () => {
    const framed = await createTemplate(h, {
      body: body({ type: 'page-header', children: [{ type: 'text', props: { text: 'Harbor Roofing' } }] }, proseOf(signing()), { type: 'page-footer', children: [{ type: 'page-number' }] }),
    });
    expect(framed.ok, said(framed)).toBe(true);
  }, 5 * 60_000);

  const headerBody = () => body({ type: 'page-header', children: [proseOf(tree(para(field({ id: 'hidden', kind: 'text', role: 'Client', required: true, label: 'Hidden' })))), { type: 'signature', props: { signer: 'Witness' } }] }, proseOf(signing()));

  it("regression: a second prose and a signing block inside the page header are accepted, adding a field and a role the signer's page never shows", async () => {
    const hidden = await createTemplate(h, { body: headerBody() });
    expect(verdict(hidden).split(' ')[0], said(hidden)).toBe('invalid_input');
  }, 5 * 60_000);

  it('regression: a prose only inside the page header, beside a heading and a signature block, is accepted and adds its field', async () => {
    const tucked = await createTemplate(h, {
      body: body({ type: 'page-header', children: [proseOf(tree(para(field({ id: 'tucked', kind: 'text', role: 'Client', required: true, label: 'Tucked' }))))] }, { type: 'heading', props: { text: 'Agreement' } }, { type: 'signature', props: { signer: 'Client' } }),
    });
    expect(verdict(tucked).split(' ')[0], said(tucked)).toBe('invalid_input');
  }, 5 * 60_000);

  it('regression: each part alone in the page header or footer beside the top prose is refused (a prose with a field, a signature, line items, a Record field), and a prose inside a section is refused', async () => {
    const lone = (child: unknown, where: 'page-header' | 'page-footer' = 'page-header') => createTemplate(h, { body: body({ type: where, children: [child] }, proseOf(signing())) });
    const first = (outcome: Outcome) => verdict(outcome).split(' ')[0];
    const seen = {
      prose: first(await lone(proseOf(tree(para(field({ id: 'alone', kind: 'text', role: 'Client', required: true, label: 'Alone' })))))),
      signature: first(await lone({ type: 'signature', props: { signer: 'Witness' } }, 'page-footer')),
      lineItems: first(await lone({ type: 'line-items' }, 'page-footer')),
      field: first(await lone({ type: 'field', props: { path: 'contact.first_name' } })),
      section: first(await createTemplate(h, { body: body({ type: 'section', children: [proseOf(signing())] }) })),
    };
    expect(seen).toEqual({ prose: 'invalid_input', signature: 'invalid_input', lineItems: 'invalid_input', field: 'invalid_input', section: 'invalid_input' });
  }, 5 * 60_000);
});

describe('a send that reaches no one', () => {
  const recipientRows = async (id: string) =>
    (await h.pools.admin.query<{ token: string | null; status: string }>('SELECT token, status FROM payments.document_recipients WHERE document_id = $1 ORDER BY id', [id])).rows;
  const reminderDue = async (id: string) => (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM engine.scheduled_event WHERE key = $1', [`payments.document-reminder:${id}`])).rows[0]?.n ?? -1;
  const message = (outcome: Outcome) => (outcome.ok ? '' : outcome.error.message);
  let phones = 0;
  const texted = async (first: string, last: string) => person(h, first, last, 'Acme', { phone: `+1202555${String(1100 + ++phones).padStart(4, '0')}` });

  it('regression: by SMS with no number to text from it is refused at channels, saying nothing was sent; the document stays a draft, with no send, link or reminder', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await texted('Ada', 'Unsent');
    const made = await create({ templateId: t.id, recipients: [{ contactId: ada.id }], remindEveryDays: 2 });
    const smsMark = h.fakes.sms.sent.length;
    const refused = await rest(h).call('payments.documents.send', { ids: [made.id], channels: ['sms'] });
    expect(verdict(refused), said(refused)).toBe('invalid_input channels');
    expect(message(refused)).toMatch(/^Nothing was sent: /);
    await settle(h);
    expect((await read(h, made.id)).status).toBe('draft');
    expect(await events(h, made.id)).toEqual(['created']);
    expect(await recipientRows(made.id)).toEqual([{ token: null, status: 'waiting' }]);
    expect(await reminderDue(made.id), 'no reminder kept').toBe(0);
    expect(h.fakes.sms.sent.length).toBe(smsMark);
  }, 5 * 60_000);

  it('regression: several documents at once are all or nothing: two that reach no one are both refused, and a good one beside one whose recipient has no email is refused up front with nothing sent', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const [one, two] = [await texted('Ada', 'First'), await texted('Bob', 'Second')];
    const d1 = await create({ templateId: t.id, recipients: [{ contactId: one.id }] });
    const d2 = await create({ templateId: t.id, recipients: [{ contactId: two.id }] });
    const both = await rest(h).call('payments.documents.send', { ids: [d1.id, d2.id], channels: ['sms'] });
    expect(verdict(both), said(both)).toBe('invalid_input channels');
    expect([(await read(h, d1.id)).status, (await read(h, d2.id)).status, await events(h, d1.id)]).toEqual(['draft', 'draft', ['created']]);
    const ada = await person(h, 'Ada', 'Reachable');
    const cy = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Cy', lastName: 'Nomail', phone: '+12025550142' }), 'adding Cy with no email');
    const good = await create({ templateId: t.id, recipients: [{ contactId: ada.id }] });
    const bad = await create({ templateId: t.id, recipients: [{ contactId: cy.id }] });
    const mark = h.fakes.email.sent.length;
    const mixed = await rest(h).call('payments.documents.send', { ids: [good.id, bad.id], channels: ['email'] });
    expect(verdict(mixed), said(mixed)).toBe('invalid_input channels');
    expect(message(mixed)).toMatch(/no email/i);
    await settle(h);
    expect([(await read(h, good.id)).status, (await read(h, bad.id)).status]).toEqual(['draft', 'draft']);
    expect([await events(h, good.id), mailsTo(ada.email, mark).length]).toEqual([['created'], 0]);
  }, 5 * 60_000);

  it('regression: email and SMS where only the email can go is not refused: it is sent by email', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Mixed', 'Acme', { phone: '+12025550143' });
    const made = await create({ templateId: t.id, recipients: [{ contactId: ada.id }] });
    const mark = h.fakes.email.sent.length;
    const smsMark = h.fakes.sms.sent.length;
    const sent = await rest(h).call('payments.documents.send', { ids: [made.id], channels: ['email', 'sms'] });
    expect(sent.ok, said(sent)).toBe(true);
    await settle(h);
    expect(h.fakes.sms.sent.slice(smsMark).filter((m) => m.to === '+12025550143').length, 'guard: no text could go (Acme has no number)').toBe(0);
    expect(mailsTo(ada.email, mark).length, 'the email went').toBeGreaterThan(0);
    expect((await read(h, made.id)).status).toBe('sent');
  }, 5 * 60_000);

  it('regression: sharing links by hand works where no message could go', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await texted('Ada', 'Byhand');
    const made = await create({ templateId: t.id, recipients: [{ contactId: ada.id }] });
    const out = ok<{ documents: Doc[] }>(await rest(h).call('payments.documents.send', { ids: [made.id], channels: ['link'] }), 'sharing the link by hand');
    const doc = out.documents[0];
    if (!doc) throw new Error('no document answered');
    expect([doc.status, linkOf(doc, ada.id).startsWith('https://')]).toEqual(['sent', true]);
    const signed = await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(doc, ada.id)), signature: typed('Ada Byhand'), values: GOOD });
    expect(signed.ok, said(signed)).toBe(true);
  }, 5 * 60_000);
});

describe('the certificate names who signed for the business', () => {
  it("regression: 'Signed for <Business> by <User>' and their email in the recipients and on the countersigned line, kept after the User is renamed; a document with no business role names no one for it", async () => {
    const session = ok<{ user: { id: string; name: string; email: string } | null }>(await rest(h).call('session.get', {}), 'reading who the Owner is');
    const user = session.user;
    if (!user) throw new Error('the Owner has no user');
    const { rows: places } = await h.pools.admin.query<{ name: string }>('SELECT name FROM sub_accounts WHERE id = $1', [h.world.subAccount('Acme').id]);
    const business = places[0]?.name ?? '';
    expect(business, 'guard: the business has a name').not.toBe('');
    const t = await template(h, { body: prose(agreementTree()) });
    const ada = await person(h, 'Ada', 'Sealed');
    const sent = await send(h, (await create({ templateId: t.id, recipients: [{ contactId: ada.id }], businessRole: 'Business' })).id);
    ok(await rest(h).call('payments.documents.countersign', { id: sent.id, signature: typed(user.name), values: { 'biz-title': `${user.name}, Owner` } }), 'the Owner countersigning first');
    const renamed = 'Jordan Renamed';
    const { rows } = await h.pools.admin.query<{ name: string }>('UPDATE users SET name = $2 WHERE id = $1 RETURNING name', [user.id, renamed]);
    try {
      expect(rows, 'guard: the User was renamed').toEqual([{ name: renamed }]);
      const after = ok<{ user: { name: string } | null }>(await rest(h).call('session.get', {}), 'reading the Owner again');
      expect(after.user?.name, 'guard: the new name is what the app reads now').toBe(renamed);
      ok(await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(sent, ada.id)), signature: typed('Ada Sealed'), values: GOOD }), 'Ada signing last');
      const done = await once(h, sent.id, (d) => d.status === 'completed', 'it to complete');
      const pdf = ok<{ pdfBase64: string }>(await rest(h).call('payments.documents.pdf', { id: done.id }), 'the signed PDF');
      const pages = await pdfText(pdf.pdfBase64);
      const last = flat(pages.slice(Math.max(0, pages.findIndex((p) => p.includes('Signing certificate')))).join(' '));
      const named = flat(`Signed for ${business} by ${user.name}`);
      expect(last.split(named).length - 1, `the recipients table and the countersigned line: ${last.slice(0, 600)}`).toBeGreaterThanOrEqual(2);
      expect(last).toContain(flat(user.email));
      expect(last.includes(flat(renamed)), 'the later name').toBe(false);
    } finally {
      await h.pools.admin.query('UPDATE users SET name = $2 WHERE id = $1', [user.id, user.name]);
    }
    const plain = await template(h, { body: prose(clientTree()) });
    const bob = await person(h, 'Bob', 'Plain');
    const other = await send(h, (await create({ templateId: plain.id, recipients: [{ contactId: bob.id }] })).id);
    ok(await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(other, bob.id)), signature: typed('Bob Plain'), values: GOOD }), 'Bob signing');
    await once(h, other.id, (d) => d.status === 'completed', 'the plain document to complete');
    const plainPdf = ok<{ pdfBase64: string }>(await rest(h).call('payments.documents.pdf', { id: other.id }), 'its signed PDF');
    const words = flat((await pdfText(plainPdf.pdfBase64)).join(' '));
    expect(words).toContain('Signingcertificate');
    expect([words.includes(flat('Signed for')), words.includes(flat('for the business')), words.includes(flat(user.email))]).toEqual([false, false, false]);
  }, 5 * 60_000);
});
