// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { code, ok, rest } from './attack-payments.ts';
import { bootLifecycle, person, type Person } from './attack-payments-lifecycle.ts';

let h: Harness;
const owner = () => rest(h);
const LONG = 8 * 60_000;

const file = (name: string, text: string) => ({ name, contentType: 'text/plain', contentBase64: Buffer.from(text, 'utf8').toString('base64') });

interface Attachment {
  fileId: string;
  name: string;
  contentType: string;
  size: number;
}

interface Lines {
  count: number;
  text: string;
  attachments: Attachment[];
}

async function linesOf(invoiceId: string): Promise<Lines> {
  const { rows } = await h.pools.admin.query<{ before: Record<string, unknown> | null; after: Record<string, unknown> | null }>(
    "SELECT before, after FROM activity_log_lines WHERE record_kind = 'invoice' AND record_id = $1",
    [invoiceId],
  );
  const attachments: Attachment[] = [];
  for (const row of rows) {
    for (const side of [row.before, row.after]) {
      const list = side?.['attachments'];
      if (Array.isArray(list)) for (const a of list) if (a !== null && typeof a === 'object') attachments.push(a as Attachment);
    }
  }
  return { count: rows.length, text: JSON.stringify(rows), attachments };
}

const kept = (list: readonly Attachment[]) => [...new Set(list.map((a) => `${a.fileId} ${a.contentType} ${a.size}`))].sort();

async function attach(invoiceId: string, name: string, text: string): Promise<Attachment> {
  const invoice = ok<{ attachments: Attachment[] }>(await owner().call('payments.invoices.attachments.add', { id: invoiceId, ...file(name, text) }), `attaching ${name}`);
  const added = invoice.attachments.find((a) => a.name === name);
  if (!added) throw new Error(`${name} is not among the invoice's attachments`);
  return added;
}

async function invoiceFor(who: Person, work: string, dollars: number): Promise<string> {
  return ok<{ id: string }>(await owner().call('payments.invoices.create', { contactId: who.id, lines: [{ description: work, unitAmount: { amount: dollars }, quantity: 1 }] }), `drafting ${who.firstName}'s invoice`).id;
}

async function erasureCompleted(id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const e = ok<{ completedAt: string | null }>(await owner().call('contacts.erasures.get', { id }), 'reading the erasure');
    if (e.completedAt !== null) return;
    await h.engine?.settle();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the erasure of ${id} never completed`);
}

function backfill(): string {
  const sql = readFileSync(new URL('../../packages/modules/payments/migrations/0086_erased_attachment_names.sql', import.meta.url), 'utf8');
  const start = sql.search(/^UPDATE public\.activity_log_lines l/m);
  if (start < 0) throw new Error('migration 0086 has no statement for erasures recorded before');
  return sql.slice(start);
}

const seen = {
  erased: { erase: '', before: null as Lines | null, after: null as Lines | null, attached: [] as Attachment[] },
  other: { after: null as Lines | null, afterBackfill: null as Lines | null, attached: null as Attachment | null },
  past: { erase: '', before: null as Lines | null, after: null as Lines | null, attached: null as Attachment | null },
};

beforeAll(async () => {
  h = await bootLifecycle();

  const adaeze = await person(h, 'Adaeze', 'Okonkwo');
  const hers = await invoiceFor(adaeze, 'Loft conversion, first stage', 4200);
  const passport = await attach(hers, 'adaeze-okonkwo-passport.txt', 'Passport scan, Adaeze Okonkwo.');
  const survey = await attach(hers, 'okonkwo-14-harbour-road-survey.txt', 'Structural survey, 14 Harbour Road.');
  ok(await owner().call('payments.invoices.attachments.remove', { id: hers, fileId: survey.fileId }), 'taking the survey off');
  seen.erased.attached = [passport, survey];
  seen.erased.before = await linesOf(hers);

  const kofi = await person(h, 'Kofi', 'Mensah');
  const his = await invoiceFor(kofi, 'Garage roof replacement', 1850);
  seen.other.attached = await attach(his, 'kofi-mensah-lease.txt', 'Lease, Kofi Mensah, unit 3.');

  const priya = await person(h, 'Priya', 'Raman');
  const priyas = await invoiceFor(priya, 'Kitchen extension', 2600);
  seen.past.attached = await attach(priyas, 'priya-raman-id-card.txt', 'Identity card, Priya Raman.');
  await h.pools.admin.query('ALTER TABLE public.contact_erasures DISABLE TRIGGER payments_forget_erased_money');
  try {
    seen.past.erase = code(await owner().call('contacts.erase', { id: priya.id }));
  } finally {
    await h.pools.admin.query('ALTER TABLE public.contact_erasures ENABLE TRIGGER payments_forget_erased_money');
  }
  await erasureCompleted(priya.id);
  seen.past.before = await linesOf(priyas);

  seen.erased.erase = code(await owner().call('contacts.erase', { id: adaeze.id }));
  await erasureCompleted(adaeze.id);
  seen.erased.after = await linesOf(hers);
  seen.other.after = await linesOf(his);

  await h.pools.migrator.query(backfill());
  seen.past.after = await linesOf(priyas);
  seen.other.afterBackfill = await linesOf(his);
}, LONG);

afterAll(async () => {
  await h?.close();
});

describe("an erased Contact's invoice attachments in the Activity log", () => {
  it("the scene: Adaeze's invoice lines named both files before her erasure, and the erasure answered ok", () => {
    const text = seen.erased.before?.text ?? '';
    expect({ erase: seen.erased.erase, passport: text.includes('adaeze-okonkwo-passport.txt'), survey: text.includes('okonkwo-14-harbour-road-survey.txt') }).toEqual({ erase: 'ok', passport: true, survey: true });
  });

  it("no line of her invoice holds either file's name once she is erased, the one taken off before included", () => {
    const text = seen.erased.after?.text ?? '';
    expect({ passport: text.includes('adaeze-okonkwo-passport.txt'), survey: text.includes('okonkwo-14-harbour-road-survey.txt'), okonkwo: text.toLowerCase().includes('okonkwo') }).toEqual({ passport: false, survey: false, okonkwo: false });
  });

  it("each attachment in her invoice's lines is named 'erased' and keeps its file id, type and size", () => {
    const after = seen.erased.after?.attachments ?? [];
    expect({ names: [...new Set(after.map((a) => a.name))], kept: kept(after) }).toEqual({ names: ['erased'], kept: kept(seen.erased.attached) });
  });

  it('her invoice keeps every line it had: the lines stay, as the invoice does', () => {
    expect(seen.erased.after?.count).toBe(seen.erased.before?.count);
  });

  it("another Contact's invoice lines keep the name of his file, after her erasure and after the migration's rewrite", () => {
    expect({
      afterErasure: seen.other.after?.text.includes('kofi-mensah-lease.txt'),
      afterRewrite: seen.other.afterBackfill?.text.includes('kofi-mensah-lease.txt'),
      unchanged: seen.other.afterBackfill?.text === seen.other.after?.text,
    }).toEqual({ afterErasure: true, afterRewrite: true, unchanged: true });
  });
});

describe('an erasure recorded before the migration', () => {
  it("the scene: erased with Payments' trigger off, as before 0086, her invoice's lines still named her file", () => {
    expect({ erase: seen.past.erase, named: seen.past.before?.text.includes('priya-raman-id-card.txt') }).toEqual({ erase: 'ok', named: true });
  });

  it("the migration's rewrite leaves no line of her invoice naming the file: it is named 'erased', keeping its file id, type and size, and every line stays", () => {
    const after = seen.past.after;
    expect({
      named: after?.text.includes('priya-raman-id-card.txt'),
      names: [...new Set((after?.attachments ?? []).map((a) => a.name))],
      kept: kept(after?.attachments ?? []),
      lines: after?.count,
    }).toEqual({ named: false, names: ['erased'], kept: kept(seen.past.attached ? [seen.past.attached] : []), lines: seen.past.before?.count });
  });
});
