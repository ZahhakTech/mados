// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { readPdfPages } from '../src/pdf.ts';
import { BRAND, OWNER, ok, rest, said, tokenOf, visitor } from './attack-payments.ts';

export { BRAND, OWNER, ok, rest, said, tokenOf, visitor };

export const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

export const typed = (value: string) => ({ kind: 'typed' as const, value });
export const drawn = (value: string) => ({ kind: 'drawn' as const, value });

export type Node = Record<string, unknown>;

export const text = (words: string, marks?: Node[]): Node => ({ type: 'text', text: words, ...(marks === undefined ? {} : { marks }) });
export const para = (...content: Node[]): Node => ({ type: 'paragraph', content });
export const heading = (words: string, level = 1): Node => ({ type: 'heading', attrs: { level }, content: [text(words)] });
export const field = (attrs: { id: string; kind: string; role: string; required?: boolean; label?: string; options?: string[] }): Node => ({ type: 'fillable', attrs });
export const tree = (...content: Node[]): Node => ({ type: 'doc', content });
export const prose = (...trees: Node[]) => ({ format: 1, kind: 'print' as const, body: trees.map((doc) => ({ type: 'prose', props: { doc } })) });

export function agreementTree(extra: Node[] = []): Node {
  return tree(
    heading('Service agreement for {{contact.first_name}}'),
    para(text('Company: '), field({ id: 'company', kind: 'text', role: 'Client', required: true, label: 'Company name' })),
    para(text('Plan: '), field({ id: 'plan', kind: 'dropdown', role: 'Client', required: true, label: 'Plan', options: ['Basic', 'Pro'] })),
    para(field({ id: 'terms', kind: 'checkbox', role: 'Client', required: true, label: 'I accept the terms' })),
    para(text('Notes: '), field({ id: 'notes', kind: 'text', role: 'Client', required: false, label: 'Notes' })),
    para(field({ id: 'client-sign', kind: 'signature', role: 'Client' }), field({ id: 'client-initials', kind: 'initials', role: 'Client' }), field({ id: 'client-date', kind: 'date', role: 'Client' })),
    para(text('For the business: '), field({ id: 'biz-title', kind: 'text', role: 'Business', required: true, label: 'Signed for the business by' })),
    para(field({ id: 'biz-sign', kind: 'signature', role: 'Business' })),
    ...extra,
  );
}

export function clientTree(extra: Node[] = []): Node {
  return tree(
    heading('Order form for {{contact.first_name}}'),
    para(text('Company: '), field({ id: 'company', kind: 'text', role: 'Client', required: true, label: 'Company name' })),
    para(text('Plan: '), field({ id: 'plan', kind: 'dropdown', role: 'Client', required: true, label: 'Plan', options: ['Basic', 'Pro'] })),
    para(field({ id: 'terms', kind: 'checkbox', role: 'Client', required: true, label: 'I accept the terms' })),
    para(text('Notes: '), field({ id: 'notes', kind: 'text', role: 'Client', required: false, label: 'Notes' })),
    para(field({ id: 'client-sign', kind: 'signature', role: 'Client' }), field({ id: 'client-date', kind: 'date', role: 'Client' })),
    ...extra,
  );
}

export const GOOD = { company: 'Lovelace Analytical Ltd', plan: 'Pro', terms: true } as const;

export interface Template {
  id: string;
  roles: string[];
  signingFields: { id: string; kind: string; role: string; required: boolean; label: string; options: string[] }[];
}

export interface Recipient {
  contactId: string;
  role: string;
  url: string | null;
  status: string;
  as: string | null;
}

export interface Doc {
  id: string;
  status: string;
  invoiceId: string | null;
  sha256: string | null;
  shownSha256?: string | null;
  recipients: Recipient[];
  history: { contactId: string | null; action: string; at: string; device: string | null; address: string | null }[];
}

export const owner = (h: Harness, subAccount = 'Acme'): Driver => rest(h, OWNER, subAccount);

export function createTemplate(h: Harness, input: { body: unknown; items?: { priceId: string; quantity: number }[]; payment?: string; title?: string }, subAccount = 'Acme'): Promise<Outcome> {
  return owner(h, subAccount).call('payments.documents.templates.create', { title: input.title ?? `Agreement ${randomUUID().slice(0, 6)}`, body: input.body, ...(input.items ? { items: input.items } : {}), ...(input.payment ? { payment: input.payment } : {}) });
}

export async function template(h: Harness, input: { body: unknown; items?: { priceId: string; quantity: number }[]; payment?: string }, subAccount = 'Acme'): Promise<Template> {
  return ok<Template>(await createTemplate(h, input, subAccount), 'the Owner making a written template');
}

export interface Person {
  id: string;
  email: string;
  name: string;
}

export async function person(h: Harness, first: string, last: string, subAccount = 'Acme', extra: Record<string, unknown> = {}): Promise<Person> {
  const email = `${first.toLowerCase()}.${last.toLowerCase()}.${randomUUID().slice(0, 6)}@example.com`;
  const made = ok<{ id: string }>(await owner(h, subAccount).call('contacts.create', { firstName: first, lastName: last, email, ...extra }), `adding ${first} ${last}`);
  return { id: made.id, email, name: `${first} ${last}` };
}

export async function makeDocument(h: Harness, templateId: string, recipients: { contactId: string; role?: string; order?: number; as?: string }[], subAccount = 'Acme'): Promise<Doc> {
  return ok<Doc>(await owner(h, subAccount).call('payments.documents.create', { templateId, recipients }), 'the Owner making a document');
}

export async function send(h: Harness, id: string, subAccount = 'Acme'): Promise<Doc> {
  const out = ok<{ documents: Doc[] }>(await owner(h, subAccount).call('payments.documents.send', { ids: [id], channels: ['email'] }), 'the Owner sending it');
  const doc = out.documents[0];
  if (!doc) throw new Error('send answered no document');
  return doc;
}

export async function read(h: Harness, id: string, subAccount = 'Acme'): Promise<Doc> {
  return ok<Doc>(await owner(h, subAccount).call('payments.documents.get', { id }), 'the Owner reading the document');
}

export function linkOf(doc: Doc, contactId: string): string {
  const url = doc.recipients.find((r) => r.contactId === contactId)?.url;
  if (!url) throw new Error(`no link for ${contactId} in ${JSON.stringify(doc.recipients)}`);
  return url;
}

export async function settle(h: Harness): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
  }
}

export async function once(h: Harness, id: string, until: (d: Doc) => boolean, what: string, subAccount = 'Acme'): Promise<Doc> {
  let last: Doc | null = null;
  for (let i = 0; i < 60; i++) {
    await settle(h);
    last = await read(h, id, subAccount);
    if (until(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting for ${what}: ${JSON.stringify(last)}`);
}

export function placed(h: Harness, address: string, subAccount = 'Acme'): Driver {
  return h.visitor({ brand: BRAND, subAccount, address, userAgent: 'Mozilla/5.0 (Macintosh) Safari/605.1' }).driver;
}

export interface Row {
  status: string;
  signature: unknown;
  fills: Record<string, unknown> | null;
  signed_at: Date | null;
  decline_reason: string | null;
}

export async function row(h: Harness, documentId: string, contactId: string): Promise<Row> {
  const { rows } = await h.pools.admin.query<Row>('SELECT status, signature, fills, signed_at, decline_reason FROM payments.document_recipients WHERE document_id = $1 AND contact_id = $2', [documentId, contactId]);
  const found = rows[0];
  if (!found) throw new Error(`no recipient row for ${contactId}`);
  return found;
}

export async function events(h: Harness, documentId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ action: string }>("SELECT action FROM payments.document_events WHERE document_id = $1 AND action NOT LIKE 'channel:%' ORDER BY at, id", [documentId]);
  return rows.map((r) => r.action);
}

export async function documentRow(h: Harness, id: string): Promise<{ status: string; sha256: string | null; invoice_id: string | null }> {
  const { rows } = await h.pools.admin.query<{ status: string; sha256: string | null; invoice_id: string | null }>('SELECT status, sha256, invoice_id FROM payments.documents WHERE id = $1', [id]);
  const found = rows[0];
  if (!found) throw new Error(`no document ${id}`);
  return found;
}

export async function pdfText(base64: string): Promise<string[]> {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('not a PDF');
  return (await readPdfPages(new Uint8Array(bytes))).text;
}

export const flat = (words: string): string => words.replace(/\s+/g, '');

export const paths = (outcome: Outcome): string[] => (outcome.ok ? [] : (outcome.error.fields ?? []).map((f) => f.path));

export const verdict = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code} ${paths(outcome).join(',')}`.trim());

export async function withRole<T>(h: Harness, who: string, spec: { rights: Record<string, readonly string[]>; onlyAssigned?: boolean }, fn: () => Promise<T>): Promise<T> {
  const ownerCtx = await h.tenant(OWNER, null);
  const roleId: string | null = (await h.roles.create(ownerCtx, { name: `Documents attack ${randomUUID().slice(0, 6)}`, ...spec })).id;
  if (!roleId) throw new Error('the new Role has no id');
  await h.roles.assign(ownerCtx, h.world.user(who).id, { roleId });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, { builtIn: 'user' });
  }
}
