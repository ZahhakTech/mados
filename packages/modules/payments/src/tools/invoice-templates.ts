// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { TEMPLATE_PAGE_SIZE, TemplateCardsPage, cardMatches, keysetCursor, keysetOf, queryWords, queryWordsSql, templateListInput, textPreview, type TemplateCard } from '@mados/shared/templates';
import { ToolError, kept, sameValue, uuidv7, wholeNumber, type AnyTool, type ToolContext } from '@mados/tools';
import type { Place } from '@mados/record-core';
import { day, dbOf, invalid, iso, logRow, notFound, one, payTool, placeOf, rows, snap, today } from '../common.ts';
import { DiscountInput, LateFeeInput, TipsInput, discountGiven, discountOut, discountStored, lateFeeGiven, lateFeeOut, lateFeeStored, tipsGiven, tipsOut, tipsStored } from '../invoice-terms.ts';
import { format } from '../money.ts';
import { inputsOf, priceLines, withLineCurrency } from '../pricing.ts';
import { Discount, EXAMPLE_ID, Estimate, Id, Instant, Invoice, LateFee, LineGiven, LineInput, LocalDate, Tips, usd, z } from '../schemas.ts';
import { invoiceRow } from '../store.ts';
import { NO_BUYER, taxBook } from '../tax.ts';
import { type EstimateRow } from './estimates.ts';
import { visibleContactOrMissing } from './invoices.ts';
import { seen } from './sales.ts';

const TemplateKind = z.enum(['invoice', 'estimate']);
const TemplateName = z.string().trim().min(1).max(200);
const TemplatePart = z.object({ afterDays: wholeNumber({ min: 0, max: 3650 }), bps: wholeNumber({ min: 1, max: 10_000 }) });

const TemplateTerms = {
  terms: z.string().max(20_000).nullable().optional(),
  discount: DiscountInput.nullable().optional(),
  tips: TipsInput.nullable().optional(),
  lateFee: LateFeeInput.nullable().optional(),
  paymentSchedule: z.array(TemplatePart).min(2).max(24).nullable().optional().describe('Shares that come to 10000 bps, each due so many days after the issue date.'),
  dueDays: wholeNumber({ min: 0, max: 3650 }).nullable().optional().describe('An invoice from it is due so many days after it is issued; the invoice settings\' days when left out.'),
  allowPartial: z.boolean().nullable().optional(),
  expiryDays: wholeNumber({ min: 1, max: 3650 }).nullable().optional().describe('An estimate from it expires so many days after it is made.'),
  convertToInvoice: z.boolean().nullable().optional(),
};

interface Definition {
  lines: z.output<typeof LineGiven>[];
  terms?: string | null;
  discount?: z.output<typeof DiscountInput> | null;
  tips?: z.output<typeof TipsInput> | null;
  lateFee?: z.output<typeof LateFeeInput> | null;
  paymentSchedule?: z.output<typeof TemplatePart>[] | null;
  dueDays?: number | null;
  allowPartial?: boolean | null;
  expiryDays?: number | null;
  convertToInvoice?: boolean | null;
}

interface TemplateRow {
  id: string;
  kind: 'invoice' | 'estimate';
  name: string;
  currency: string;
  definition: Definition;
  created_at: Date;
  updated_at: Date;
}

export const InvoiceTemplate = z.object({
  id: Id,
  type: TemplateKind,
  name: z.string(),
  currency: z.string(),
  lines: z.array(LineGiven),
  terms: z.string().nullable(),
  discount: Discount.nullable(),
  tips: Tips.nullable(),
  lateFee: LateFee.nullable(),
  paymentSchedule: z.array(TemplatePart).nullable(),
  dueDays: z.number().int().nullable(),
  allowPartial: z.boolean().nullable(),
  expiryDays: z.number().int().nullable(),
  convertToInvoice: z.boolean().nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});
const InvoiceTemplateRead = InvoiceTemplate.extend({ portableLines: z.array(LineGiven) });

function templateOut(row: TemplateRow): z.output<typeof InvoiceTemplate> {
  const d = row.definition;
  return {
    id: row.id,
    type: row.kind,
    name: row.name,
    currency: row.currency,
    lines: d.lines,
    terms: d.terms ?? null,
    discount: discountOut(discountStored(d.discount), row.currency),
    tips: tipsOut(tipsStored(d.tips, row.currency), row.currency),
    lateFee: lateFeeOut(lateFeeStored(d.lateFee, row.currency), row.currency),
    paymentSchedule: d.paymentSchedule ?? null,
    dueDays: d.dueDays ?? null,
    allowPartial: d.allowPartial ?? null,
    expiryDays: d.expiryDays ?? null,
    convertToInvoice: d.convertToInvoice ?? null,
    createdAt: iso(row.created_at) ?? '',
    updatedAt: iso(row.updated_at) ?? '',
  };
}

function templateCard(row: TemplateRow): TemplateCard {
  const words = row.definition.lines.map((l) => `${l.description ?? 'Item'}${l.quantity !== 1 ? ` × ${l.quantity}` : ''}${l.unitAmount ? ` ${format(l.unitAmount.amountMicros, l.unitAmount.currency)}` : ''}`).join(', ');
  return { id: row.id, type: row.kind, name: row.name, description: null, category: null, tags: [], source: 'saved', updatedAt: iso(row.updated_at), preview: textPreview(words) };
}

async function templateRow(context: ToolContext, place: Place, id: string, lock = false): Promise<TemplateRow> {
  const row = await one<TemplateRow>(dbOf(context), `SELECT * FROM payments.invoice_templates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  if (!row) throw notFound();
  return row;
}

type Given = { [K in keyof typeof TemplateTerms]?: z.output<(typeof TemplateTerms)[K]> };

function definitionOf(kind: 'invoice' | 'estimate', lines: Definition['lines'], given: Given, current: Definition | null, currency: string): Definition {
  const pick = <K extends keyof Given & keyof Definition>(key: K): Exclude<Definition[K], undefined> | null =>
    ((given[key] === undefined ? current?.[key] : given[key]) ?? null) as Exclude<Definition[K], undefined> | null;
  const all: Definition = {
    lines,
    terms: pick('terms'),
    discount: pick('discount'),
    tips: pick('tips'),
    lateFee: pick('lateFee'),
    paymentSchedule: pick('paymentSchedule'),
    dueDays: pick('dueDays'),
    allowPartial: pick('allowPartial'),
    expiryDays: pick('expiryDays'),
    convertToInvoice: pick('convertToInvoice'),
  };
  const mine: (keyof Definition)[] = kind === 'invoice' ? ['terms', 'discount', 'tips', 'lateFee', 'paymentSchedule', 'dueDays', 'allowPartial'] : ['expiryDays', 'convertToInvoice'];
  const refused = (Object.keys(TemplateTerms) as (keyof Given)[]).find((key) => given[key] !== undefined && given[key] !== null && !mine.includes(key));
  if (refused !== undefined) throw invalid(refused, kind === 'invoice' ? 'An invoice template has no expiry: that is an estimate template\'s.' : 'An estimate template keeps its lines, its expiry days and whether accepting makes an invoice; the rest is an invoice template\'s.');
  if (all.discount?.amount?.currency !== undefined && all.discount.amount.currency !== currency) throw invalid('discount.amount', `This template's lines are in ${currency}, so its discount cannot be in ${all.discount.amount.currency}.`);
  tipsStored(all.tips, currency);
  lateFeeStored(all.lateFee, currency);
  if (all.paymentSchedule) {
    const bps = all.paymentSchedule.reduce((sum, p) => sum + p.bps, 0);
    if (bps !== 10_000) throw invalid('paymentSchedule', `The parts' shares come to ${bps} basis points; they must come to 10000 (100%).`);
    all.paymentSchedule.forEach((p, i) => {
      const before = all.paymentSchedule?.[i - 1];
      if (before !== undefined && p.afterDays <= before.afterDays) throw invalid(`paymentSchedule.${i}.afterDays`, 'Each part is due after the one before it.');
    });
  }
  const out: Definition = { lines };
  for (const key of mine) if (all[key] !== null && all[key] !== undefined) Object.assign(out, { [key]: all[key] });
  return out;
}

const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function invoiceTemplateTools(): AnyTool[] {
  const COPY = { snapshots: 'copy', sharedItems: 'not-applicable', reason: 'Snapshots copy invoice and estimate templates; Shared items do not link them.' } as const;
  const INVOICE_CREATE = 'payments.invoices.create';
  const ESTIMATE_CREATE = 'payments.estimates.create';

  async function checkedLines(context: ToolContext, place: Place, lines: readonly z.output<typeof LineInput>[]): Promise<{ lines: Definition['lines']; currency: string }> {
    const db = dbOf(context);
    const priced = await priceLines(db, place, lines, NO_BUYER, await taxBook(db, place));
    return { lines: withLineCurrency(lines, priced.currency), currency: priced.currency };
  }

  async function insert(context: ToolContext, place: Place, kind: 'invoice' | 'estimate', name: string, currency: string, definition: Definition): Promise<TemplateRow> {
    const id = uuidv7();
    await dbOf(context).query(
      `INSERT INTO payments.invoice_templates (sub_account_id, account_id, id, kind, name, currency, definition, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp(), clock_timestamp())`,
      [place.subAccountId, place.accountId, id, kind, name, currency, JSON.stringify(definition)],
    );
    await logRow(context, 'invoice-template', place, id, null);
    return templateRow(context, place, id);
  }

  const list = payTool({
    name: 'payments.invoice-templates.list',
    title: 'List invoice and estimate templates',
    description:
      "Use this to find the Sub-account's invoice and estimate templates by name, of one type (invoice or estimate) or both, also as template cards (cards). payments.invoice-templates.use starts a draft from one.",
    input: templateListInput({ type: TemplateKind.optional() }),
    output: z.object({ templates: z.array(InvoiceTemplate) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: COPY,
    examples: [{}, { type: 'estimate' }],
    async handler(input, context) {
      const place = placeOf(context);
      const after = keysetOf(input.cursor, 2);
      if (after !== null && 'problem' in after) throw invalid('cursor', after.problem);
      const found = await rows<TemplateRow & { name_key: string }>(
        dbOf(context),
        `SELECT *, lower(name) AS name_key FROM payments.invoice_templates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND ($3::text IS NULL OR kind = $3)
           AND ${queryWordsSql("name || ' ' || coalesce((SELECT string_agg(coalesce(l->>'description', ''), ' ') FROM jsonb_array_elements(definition->'lines') l), '')", 4)}
           AND ($5::text IS NULL OR lower(name) > $5 OR (lower(name) = $5 AND id > $6::uuid))
         ORDER BY lower(name), id LIMIT ${TEMPLATE_PAGE_SIZE + 1}`,
        [place.subAccountId, place.accountId, input.type ?? null, queryWords(input.query), after?.values[0] ?? null, after?.values[1] ?? null],
      );
      const page = found.slice(0, TEMPLATE_PAGE_SIZE);
      const last = page.at(-1);
      const nextCursor = found.length > TEMPLATE_PAGE_SIZE && last ? keysetCursor([last.name_key, last.id]) : null;
      const shown = page.filter((row) => cardMatches(templateCard(row), { category: input.category, source: input.source }));
      return { templates: shown.map(templateOut), cards: shown.map(templateCard), nextCursor };
    },
  });

  const get = payTool({
    name: 'payments.invoice-templates.get',
    title: 'Read an invoice or estimate template',
    description: 'One invoice or estimate template by its id: its lines as given and what it starts a document with besides.',
    input: z.object({ id: Id }),
    output: InvoiceTemplateRead,
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await templateRow(context, place, input.id);
      const book = await taxBook(db, place);
      const portableLines: z.output<typeof LineGiven>[] = [];
      for (const line of row.definition.lines) {
        if (line.priceId === undefined) {
          portableLines.push(line);
          continue;
        }
        const priced = await priceLines(db, place, [line as z.output<typeof LineInput>], NO_BUYER, book).catch(() => null);
        const sold = priced?.lines[0];
        if (priced && sold) portableLines.push({ description: sold.description, quantity: sold.quantity, unitAmount: { amountMicros: sold.unitMicros, currency: priced.currency }, ...(sold.optional ? { optional: true } : {}) });
      }
      return { ...templateOut(row), portableLines };
    },
  });

  const create = payTool({
    name: 'payments.invoice-templates.create',
    title: 'Make an invoice or estimate template',
    description:
      "Makes a template to start invoices or estimates from: its lines (catalogue prices or typed amounts, in one currency) and, for an invoice, its terms, discount, tips, late fee, payment schedule as shares, due days and part payments; for an estimate, its expiry days and whether accepting makes an invoice. A catalogue line keeps no amount: a document started from it takes the price the catalogue has then.",
    input: z.object({ type: TemplateKind, name: TemplateName, lines: z.array(LineInput).min(1).max(200), ...TemplateTerms }),
    output: InvoiceTemplate,
    tables: ['payments.invoice_templates'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: COPY,
    examples: [{ type: 'invoice', name: 'Monthly retainer', lines: [{ description: 'Retainer', unitAmount: usd(1500), quantity: 1 }] }],
    async handler(input, context) {
      const place = placeOf(context);
      const { type, name, lines, ...given } = input;
      const checked = await checkedLines(context, place, lines);
      return templateOut(await insert(context, place, type, name, checked.currency, definitionOf(type, checked.lines, given, null, checked.currency)));
    },
  });

  const update = payTool({
    name: 'payments.invoice-templates.update',
    title: 'Change an invoice or estimate template',
    description: 'Changes a template: its name, its lines (those given replace them) and what it starts a document with besides; a field given as null is cleared. Documents started from it before stay as they are.',
    input: z.object({ id: Id, name: TemplateName.optional(), lines: z.array(LineInput).min(1).max(200).optional(), ...TemplateTerms }),
    output: InvoiceTemplate,
    tables: ['payments.invoice_templates'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, name: 'Quarterly retainer' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await templateRow(context, place, input.id, true);
      const { name, lines } = input;
      const given: Given = { ...input };
      const checked = lines === undefined ? { lines: row.definition.lines, currency: row.currency } : await checkedLines(context, place, lines);
      const definition = definitionOf(row.kind, checked.lines, given, row.definition, checked.currency);
      if ((name ?? row.name) === row.name && checked.currency === row.currency && sameValue(definition, definitionOf(row.kind, row.definition.lines, {}, row.definition, row.currency))) return kept(context, templateOut(row));
      const before = await snap(db, 'invoice-template', place, row.id);
      await db.query('UPDATE payments.invoice_templates SET name = $4, currency = $5, definition = $6, updated_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        row.id,
        name ?? row.name,
        checked.currency,
        JSON.stringify(definition),
      ]);
      await logRow(context, 'invoice-template', place, row.id, before);
      return templateOut(await templateRow(context, place, row.id));
    },
  });

  const remove = payTool({
    name: 'payments.invoice-templates.delete',
    title: 'Delete an invoice or estimate template',
    description: 'Deletes a template. Invoices and estimates started from it stay as they are.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, deleted: z.boolean() }),
    tables: ['payments.invoice_templates'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await templateRow(context, place, input.id, true);
      const before = await snap(db, 'invoice-template', place, row.id);
      await db.query('UPDATE payments.invoice_templates SET deleted_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id]);
      await logRow(context, 'invoice-template', place, row.id, before);
      return { id: row.id, deleted: true };
    },
  });

  const save = payTool({
    name: 'payments.invoice-templates.save',
    title: 'Save an invoice or estimate as a template',
    description:
      "Saves an invoice (invoiceId) or an estimate (estimateId) as a template under a name: its lines (a catalogue line keeps its price's id and no amount, a typed line its amount) and, from an invoice, its terms, discount, tips, own late fee, part payments, the days it was due after and a payment schedule given as shares. Its Contact, number, dates, payments, late fees charged and attachments are not part of a template.",
    input: z.object({ name: TemplateName, invoiceId: Id.optional(), estimateId: Id.optional() }),
    output: InvoiceTemplate,
    tables: ['payments.invoice_templates'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: COPY,
    examples: [{ name: 'Monthly retainer', invoiceId: EXAMPLE_ID }],
    async handler(input, context) {
      if ((input.invoiceId === undefined) === (input.estimateId === undefined)) throw invalid('invoiceId', 'Give invoiceId or estimateId, one of them.');
      const place = placeOf(context);
      const db = dbOf(context);
      const given = (lines: Parameters<typeof inputsOf>[0], currency: string): Definition['lines'] =>
        inputsOf(lines, currency).map((l) => ({
          description: l.description,
          quantity: l.quantity,
          ...(l.priceId === undefined ? { unitAmount: l.unitAmount } : { priceId: l.priceId }),
          ...(l.priceId !== undefined && l.variantId !== undefined ? { variantId: l.variantId } : {}),
          ...(l.taxRateId === undefined ? {} : { taxRateId: l.taxRateId }),
          ...(l.optional ? { optional: true } : {}),
        })) as Definition['lines'];
      if (input.invoiceId !== undefined) {
        const row = await invoiceRow(db, place, input.invoiceId);
        if (!row || row.kind === 'payment-link') throw notFound();
        await visibleContactOrMissing(context, place, row.contact_id, 'contact', { erased: true });
        const issued = Date.parse(`${day(row.issued_on)}T00:00:00Z`);
        const daysAfter = (date: Date | string): number => Math.max(0, Math.round((Date.parse(`${day(date)}T00:00:00Z`) - issued) / 86_400_000));
        const shares = row.payment_schedule && row.payment_schedule.every((p) => p.bps !== null) ? row.payment_schedule.map((p) => ({ afterDays: daysAfter(p.dueOn), bps: p.bps ?? 0 })) : null;
        const definition = definitionOf(
          'invoice',
          given(row.lines, row.currency),
          { terms: row.terms, discount: discountGiven(row.discount ?? null), tips: tipsGiven(row.tips ?? null), lateFee: lateFeeGiven(row.late_fee ?? null), paymentSchedule: shares, dueDays: daysAfter(row.due_on), allowPartial: row.allow_partial },
          null,
          row.currency,
        );
        return templateOut(await insert(context, place, 'invoice', input.name, row.currency, definition));
      }
      const row = await one<EstimateRow>(db, 'SELECT * FROM payments.estimates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, input.estimateId]);
      if (!row) throw notFound();
      const visible = await seen(context, place, row.recipients.map((r) => r.contactId));
      if (!row.recipients.every((r) => visible.has(r.contactId))) throw notFound();
      return templateOut(await insert(context, place, 'estimate', input.name, row.currency, definitionOf('estimate', given(row.lines, row.currency), { convertToInvoice: row.convert_to_invoice }, null, row.currency)));
    },
  });

  const use = payTool({
    name: 'payments.invoice-templates.use',
    title: 'Start an invoice or estimate from a template',
    description:
      "Starts a draft from a template: an invoice for a Contact (contactId), or an estimate for one or more (contactIds), made as payments.invoices.create or payments.estimates.create makes one, so every line is priced and taxed again now and a catalogue price that no longer sells is refused, naming the line. Nothing goes to anyone until it is sent. An estimate takes expiresOn (its last day to accept) when its template keeps no number of days, or to set another day.",
    input: z.object({
      id: Id,
      contactId: Id.optional(),
      contactIds: z.array(Id).min(1).optional(),
      issuedOn: LocalDate.optional(),
      expiresOn: LocalDate.optional(),
    }),
    output: z.object({ invoice: Invoice.nullable(), estimate: Estimate.nullable() }),
    bearer: { paths: ['estimate.recipients.url'], right: 'send' },
    tables: ['payments.invoices', 'payments.estimates', 'payments.sequences'],
    actionClass: 'reversible',
    action: 'create',
    includes: [INVOICE_CREATE, ESTIMATE_CREATE],
    examples: [{ id: EXAMPLE_ID, contactId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await templateRow(context, place, input.id);
      const d = row.definition;
      if (row.kind === 'invoice') {
        if (input.expiresOn !== undefined) throw invalid('expiresOn', 'This is an invoice template: an invoice has a due date, not an expiry. Leave expiresOn out.');
        if (input.contactId === undefined) throw invalid('contactId', 'Give the Contact the invoice is for.');
        const issuedOn = input.issuedOn ?? today(context);
        const made = await context.tools.call(INVOICE_CREATE, {
          contactId: input.contactId,
          lines: d.lines,
          issuedOn,
          ...(d.paymentSchedule ? { paymentSchedule: d.paymentSchedule.map((p) => ({ dueOn: addDays(issuedOn, p.afterDays), bps: p.bps })) } : d.dueDays === null || d.dueDays === undefined ? {} : { dueOn: addDays(issuedOn, d.dueDays) }),
          ...(d.terms ? { terms: d.terms } : {}),
          ...(d.discount ? { discount: d.discount } : {}),
          ...(d.tips ? { tips: d.tips } : {}),
          ...(d.lateFee ? { lateFee: d.lateFee } : {}),
          ...(d.allowPartial === null || d.allowPartial === undefined ? {} : { allowPartial: d.allowPartial }),
        });
        if (!made.ok) throw new ToolError(made.error);
        return { invoice: made.data as z.output<typeof Invoice>, estimate: null };
      }
      const contactIds = input.contactIds ?? (input.contactId === undefined ? [] : [input.contactId]);
      if (contactIds.length === 0) throw invalid('contactIds', 'Give the Contacts the estimate is for.');
      const made = await context.tools.call(ESTIMATE_CREATE, {
        contactIds,
        lines: d.lines,
        ...(input.expiresOn !== undefined ? { expiresOn: input.expiresOn } : d.expiryDays === null || d.expiryDays === undefined ? {} : { expiresOn: addDays(today(context), d.expiryDays) }),
        ...(d.convertToInvoice === null || d.convertToInvoice === undefined ? {} : { convertToInvoice: d.convertToInvoice }),
      });
      if (!made.ok) throw new ToolError(made.error);
      return { invoice: null, estimate: made.data as z.output<typeof Estimate> };
    },
  });

  return [list, get, create, update, remove, save, use];
}
