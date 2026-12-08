// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addPublicToken } from '@mados/db';
import { kept, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { Place } from '@mados/record-core';
import { type Clock, type Deps, type PageLinks, STAFF_AND_VISITORS, eachOnce, pageLinks, day, dbOf, invalid, iso, lockUnder, logRow, methodsOf, nextNumber, notFound, one, payTool, placeOf, salesAccount, takeReferenced, SEND_MESSAGE, SMS_ESTIMATE, priceTexts, sendToContact, settingsOf, textsEstimate, snap, today, token } from '../common.ts';
import { CheckoutTheme, checkoutTheme } from '../checkout-theme.ts';
import { DraftLine, changeDraft, draftLines, sameLines } from '../drafts.ts';
import { dueDaysOf, estimatePrefix, estimateTerms, estimateTitle, expiryDaysOf } from '../invoicing.ts';
import { format } from '../money.ts';
import { priceLines, totals } from '../pricing.ts';
import { contactBuyer, taxBook } from '../tax.ts';
import { businessName } from '../card-link-store.ts';
import { Channel, Currency, EXAMPLE_ID, Estimate, Id, Invoice, InvoiceLine, LineInput, LocalDate, Money, SendResult, usd, z } from '../schemas.ts';
import { type InvoiceRow, type StoredLine, invoiceOut, invoiceRow, lineOut } from '../store.ts';
import { insertInvoice, visibleContactOrMissing } from './invoices.ts';
import { seen } from './sales.ts';

export interface EstimateRow {
  id: string;
  number: string;
  state: 'draft' | 'sent' | 'accepted' | 'declined';
  lines: StoredLine[];
  currency: string;
  total_micros: string;
  expires_on: Date | string;
  convert_to_invoice: boolean;
  title: string | null;
  terms: string | null;
  recipients: { contactId: string; token?: unknown }[];
  recipient_tokens: { contactId: string; token: string }[];
  answered_by: string | null;
  decline_reason: string | null;
  invoice_id: string | null;
  created_at: Date;
}

function tokensByContact(e: Pick<EstimateRow, 'recipients' | 'recipient_tokens'>): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of e.recipient_tokens) out.set(t.contactId, t.token);
  for (const r of e.recipients) if (typeof r.token === 'string') out.set(r.contactId, r.token);
  return out;
}

const tokenColumn = (tokens: ReadonlyMap<string, string>): string => JSON.stringify([...tokens].map(([contactId, value]) => ({ contactId, token: value })));

function recipientTokens(e: Pick<EstimateRow, 'recipients' | 'recipient_tokens'>): { contactId: string; token: string | null }[] {
  const tokens = tokensByContact(e);
  return e.recipients.map((r) => ({ contactId: r.contactId, token: tokens.get(r.contactId) ?? null }));
}

const HAS_TOKEN = `(recipient_tokens @> jsonb_build_array(jsonb_build_object('token', $3::text)) OR recipients @> jsonb_build_array(jsonb_build_object('token', $3::text)))`;

type EstimateEventType = 'payments.estimate.sent' | 'payments.estimate.viewed' | 'payments.estimate.accepted' | 'payments.estimate.declined';

function estimateEvent(context: ToolContext, type: EstimateEventType, row: Pick<EstimateRow, 'id' | 'lines' | 'currency' | 'total_micros'>, contactId: string): void {
  const productIds = [...new Set(row.lines.flatMap((l) => (l.productId !== null && (!l.optional || l.chosen === true) ? [l.productId] : [])))].sort();
  context.activity.event({
    type,
    schemaVersion: 1,
    recordKind: 'estimate',
    recordId: row.id,
    data: { estimateId: row.id, contactId, amount: Number(row.total_micros), currency: row.currency, productIds },
  });
}

function estimateStatus(e: Pick<EstimateRow, 'state' | 'expires_on'>, clock: Clock) {
  const expired = (e.state === 'sent' || e.state === 'draft') && day(e.expires_on) < today(clock);
  return expired ? ('expired' as const) : e.state;
}

function theirs<E extends ReturnType<typeof estimateOut>>(out: E, contactId: string): E {
  const own = out.answeredBy === contactId;
  return { ...out, recipients: out.recipients.filter((r) => r.contactId === contactId), answeredBy: own ? out.answeredBy : null, declineReason: own ? out.declineReason : null };
}

const ANSWER_LINKS = { paths: ['recipients.url'], right: 'send' } as const;

export function estimateOut(links: PageLinks, e: EstimateRow, clock: Clock) {
  return {
    id: e.id,
    number: e.number,
    status: estimateStatus(e, clock),
    lines: e.lines.map((l) => lineOut(l, e.currency)),
    total: { amountMicros: Number(e.total_micros), currency: e.currency },
    expiresOn: day(e.expires_on),
    convertToInvoice: e.convert_to_invoice,
    title: e.title ?? null,
    terms: e.terms ?? null,
    recipients: recipientTokens(e).map((r) => ({ contactId: r.contactId, url: r.token === null ? null : links.estimate(r.token) })),
    answeredBy: e.answered_by,
    declineReason: e.decline_reason,
    invoiceId: e.invoice_id,
    createdAt: iso(e.created_at) ?? '',
  };
}

async function estimateRow(context: ToolContext, place: Place, id: string): Promise<EstimateRow> {
  const row = await one<EstimateRow>(dbOf(context), 'SELECT * FROM payments.estimates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  if (!row) throw notFound();
  return row;
}

function takenEstimate(context: ToolContext, place: Place, id: string, also: readonly string[] = []): Promise<EstimateRow> {
  return lockUnder(context, place, 'estimate', id, () => estimateRow(context, place, id), also);
}

async function estimateInvoice(context: ToolContext, deps: Deps, place: Place, row: EstimateRow, contactId: string, lines: readonly StoredLine[], send: boolean): Promise<InvoiceRow> {
  const db = dbOf(context);
  const account = await salesAccount(db, place);
  const settings = await settingsOf(db, place);
  const chosenLines = lines.filter((l) => !l.optional || l.chosen).map((l) => ({ ...l, id: uuidv7(), optional: false }));
  const issuedOn = today(context);
  return insertInvoice(context, place, {
    contactId,
    priced: totals(chosenLines, row.currency),
    issuedOn,
    dueOn: new Date(Date.parse(`${issuedOn}T00:00:00Z`) + dueDaysOf(settings) * 86_400_000).toISOString().slice(0, 10),
    allowPartial: false,
    methods: settings.methods.invoices.filter((m) => methodsOf(deps, account).includes(m)),
    account,
    kind: 'estimate',
    state: send && account !== null ? 'sent' : 'draft',
    estimateId: row.id,
  });
}

export function estimateTools(deps: Deps): AnyTool[] {
  const get = payTool({
    name: 'payments.estimates.get',
    title: 'Read an estimate',
    description: 'One estimate by its id, with its status, lines, total, expiry, recipients and the invoice it became. One any of whose recipients a Role limited to assigned Records may not see is not found.',
    input: z.object({ id: Id }),
    output: Estimate,
    bearer: ANSWER_LINKS,
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await one<EstimateRow>(dbOf(context), 'SELECT * FROM payments.estimates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, input.id]);
      if (!row) throw notFound();
      const visible = await seen(context, place, row.recipients.map((r) => r.contactId));
      if (!row.recipients.every((r) => visible.has(r.contactId))) throw notFound();
      return estimateOut(await pageLinks(deps, place), row, context);
    },
  });

  const convert = payTool({
    name: 'payments.estimates.convert',
    title: 'Make an invoice from an estimate',
    description:
      "Makes a draft invoice from an estimate, for the recipient who accepted it, else the one named (contactId), else its first: its lines as the estimate priced them, an optional line only when the recipient chose it. The estimate keeps the invoice (invoiceId), so asking again answers the same invoice, and a recipient who accepts later gets no second one. A declined estimate makes none. Nothing goes to the Contact until payments.invoices.send sends it.",
    input: z.object({ id: Id, contactId: Id.optional() }),
    output: z.object({ estimate: Estimate, invoice: Invoice }),
    bearer: { paths: ['estimate.recipients.url'], right: 'send' },
    tables: ['payments.estimates', 'payments.invoices', 'payments.sequences'],
    actionClass: 'reversible',
    action: 'create',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await takenEstimate(context, place, input.id);
      for (const r of row.recipients) await visibleContactOrMissing(context, place, r.contactId, 'contact');
      const links = await pageLinks(deps, place);
      const made = row.invoice_id === null ? null : await invoiceRow(db, place, row.invoice_id);
      if (made) return kept(context, { estimate: estimateOut(links, row, context), invoice: invoiceOut(links, made, context) });
      if (row.state === 'declined') throw invalid('id', 'This estimate was declined, so it makes no invoice.');
      if (input.contactId !== undefined && !row.recipients.some((r) => r.contactId === input.contactId)) throw invalid('contactId', 'That Contact is not one of this estimate\'s recipients.');
      if (row.answered_by !== null && input.contactId !== undefined && input.contactId !== row.answered_by) throw invalid('contactId', 'Another recipient accepted this estimate, so its invoice is theirs.');
      const contactId = row.answered_by ?? input.contactId ?? row.recipients[0]?.contactId;
      if (contactId === undefined) throw invalid('id', 'This estimate has no recipient to invoice.');
      if (!row.lines.some((l) => !l.optional || l.chosen)) throw invalid('id', 'None of this estimate\'s lines is chosen, so there is nothing to invoice.');
      const invoice = await estimateInvoice(context, deps, place, row, contactId, row.lines, false);
      const before = await snap(db, 'estimate', place, row.id);
      await db.query('UPDATE payments.estimates SET invoice_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id, invoice.id]);
      await logRow(context, 'estimate', place, row.id, before);
      return { estimate: estimateOut(links, await estimateRow(context, place, row.id), context), invoice: invoiceOut(links, invoice, context) };
    },
  });

  const create = payTool({
    name: 'payments.estimates.create',
    title: 'Draft an estimate',
    description: "Drafts an estimate for one or more Contacts, with lines priced as an invoice would be (optional lines the recipient may tick), an expiry date (left out: as many days from today as the invoice settings' expiryDays say), whether accepting makes an invoice, and its title and terms (left out: what the invoice settings start estimates with), which its recipients' page shows.",
    input: z.object({
      contactIds: z.array(Id).min(1),
      lines: z.array(LineInput).min(1),
      expiresOn: LocalDate.optional(),
      convertToInvoice: z.boolean().default(false),
      title: z.string().trim().max(100).optional(),
      terms: z.string().max(20_000).optional(),
    }),
    output: Estimate,
    bearer: ANSWER_LINKS,
    tables: ['payments.estimates', 'payments.sequences'],
    actionClass: 'reversible',
    action: 'create',
    examples: [{ contactIds: [EXAMPLE_ID], lines: [{ description: 'Setup', unitAmount: usd(100), quantity: 1 }], expiresOn: '2099-01-01' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const contacts = [];
      await takeReferenced(context, place, input.contactIds);
      for (const id of [...new Set(input.contactIds)]) contacts.push(await visibleContactOrMissing(context, place, id, 'contact'));
      const settings = await settingsOf(db, place);
      const days = expiryDaysOf(settings);
      if (input.expiresOn === undefined && days === null) throw invalid('expiresOn', 'Give the day the estimate expires on, or set how many days estimates last in the invoice settings.');
      const expiresOn = input.expiresOn ?? new Date(Date.parse(`${today(context)}T00:00:00Z`) + (days ?? 0) * 86_400_000).toISOString().slice(0, 10);
      if (expiresOn < today(context)) throw invalid('expiresOn', `The expiry date ${expiresOn} is in the past.`);
      const priced = await priceLines(db, place, input.lines, await contactBuyer(db, place, contacts[0]?.id ?? null), await taxBook(db, place, { deps }));
      const id = uuidv7();
      await db.query(
        `INSERT INTO payments.estimates (sub_account_id, account_id, id, number, state, lines, currency, total_micros, expires_on, convert_to_invoice, recipients, title, terms, created_at)
         VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10, $11, $12, clock_timestamp())`,
        [
          place.subAccountId,
          place.accountId,
          id,
          await nextNumber(db, place, 'estimate', estimatePrefix(settings)),
          JSON.stringify(priced.lines),
          priced.currency,
          priced.total,
          expiresOn,
          input.convertToInvoice,
          JSON.stringify(contacts.map((c) => ({ contactId: c.id }))),
          input.title === undefined ? estimateTitle(settings) : input.title || null,
          input.terms === undefined ? estimateTerms(settings) : input.terms.trim() === '' ? null : input.terms,
        ],
      );
      await logRow(context, 'estimate', place, id, null);
      return estimateOut(await pageLinks(deps, place), await estimateRow(context, place, id), context);
    },
  });

  const update = payTool({
    name: 'payments.estimates.update',
    title: 'Change an estimate',
    description:
      'Changes an estimate no one has answered yet, as a draft invoice is changed: lines given replace its lines (a line kept names its id), and its recipients, expiry date, whether accepting makes an invoice, and its title and terms (null for none). An accepted or declined estimate stays as it was answered.',
    input: z.object({
      id: Id,
      lines: z.array(DraftLine).optional(),
      contactIds: z.array(Id).min(1).optional(),
      expiresOn: LocalDate.optional(),
      convertToInvoice: z.boolean().optional(),
      title: z.string().trim().max(100).nullable().optional(),
      terms: z.string().max(20_000).nullable().optional(),
    }),
    output: Estimate,
    bearer: ANSWER_LINKS,
    tables: ['payments.estimates'],
    actionClass: 'reversible',
    action: 'edit',
    examples: [{ id: EXAMPLE_ID, expiresOn: '2099-01-01' }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await takenEstimate(context, place, input.id, input.contactIds ?? []);
      for (const r of row.recipients) await visibleContactOrMissing(context, place, r.contactId, 'contact');
      if (row.state === 'accepted' || row.state === 'declined') throw invalid('id', `This estimate was already ${row.state}, so it stays as it was answered.`);
      const contactIds = input.contactIds === undefined ? row.recipients.map((r) => r.contactId) : [...new Set(input.contactIds)];
      for (const id of contactIds) {
        if (!row.recipients.some((r) => r.contactId === id)) await visibleContactOrMissing(context, place, id, 'contact');
      }
      const expiresOn = input.expiresOn ?? day(row.expires_on);
      if (input.expiresOn !== undefined && expiresOn < today(context)) throw invalid('expiresOn', `The expiry date ${expiresOn} is in the past.`);
      const convertToInvoice = input.convertToInvoice ?? row.convert_to_invoice;
      const title = input.title === undefined ? (row.title ?? null) : input.title || null;
      const terms = input.terms === undefined ? (row.terms ?? null) : input.terms === null || input.terms.trim() === '' ? null : input.terms;
      const priced = await draftLines(context, deps, place, { contactId: contactIds[0] ?? row.recipients[0]?.contactId ?? '', paymentAccountId: null }, input.lines, 'An estimate', row.lines, row.currency);
      const sameRecipients = sameValue(contactIds, row.recipients.map((r) => r.contactId));
      if (sameLines(priced, row.lines) && expiresOn === day(row.expires_on) && convertToInvoice === row.convert_to_invoice && sameRecipients && title === (row.title ?? null) && terms === (row.terms ?? null)) {
        return kept(context, estimateOut(await pageLinks(deps, place), row, context));
      }
      await changeDraft(context, 'estimate', place, row.id, {
        lines: JSON.stringify(priced?.lines ?? row.lines),
        currency: priced?.currency ?? row.currency,
        total_micros: priced?.total ?? row.total_micros,
        expires_on: expiresOn,
        convert_to_invoice: convertToInvoice,
        title,
        terms,
        recipients: JSON.stringify(contactIds.map((contactId) => ({ contactId }))),
        recipient_tokens: tokenColumn(tokensByContact(row)),
      });
      return estimateOut(await pageLinks(deps, place), await estimateRow(context, place, row.id), context);
    },
  });

  const send = payTool({
    name: 'payments.estimates.send',
    title: 'Send an estimate',
    description: 'Sends an estimate to each of its recipients by email or SMS, each with their own page to accept or decline it, through conversations.send.',
    input: z.object({ id: Id, channels: z.array(Channel).min(1).default(['email']) }),
    output: z.object({ estimate: Estimate, results: z.array(SendResult.extend({ contactId: Id })) }),
    bearer: { paths: ['estimate.recipients.url'], right: 'send' },
    tables: ['payments.estimates'],
    actionClass: 'irreversible',
    action: 'send',
    includes: [SEND_MESSAGE, SMS_ESTIMATE],
    spends: { estimate: (input, price) => textsEstimate(price, input.channels.includes('sms') ? 1 : 0, 'Texts through conversations.send') },
    examples: [{ id: EXAMPLE_ID, channels: ['email'] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await takenEstimate(context, place, input.id);
      if (row.state === 'accepted' || row.state === 'declined') throw invalid('id', `This estimate was already ${row.state}.`);
      const contacts: Awaited<ReturnType<typeof visibleContactOrMissing>>[] = [];
      for (const r of row.recipients) {
        const c = await visibleContactOrMissing(context, place, r.contactId, 'contact');
        contacts.push(c);
      }
      const tokens = tokensByContact(row);
      const recipients = recipientTokens(row).map((r) => ({ contactId: r.contactId, token: r.token ?? token() }));
      for (const r of recipients) tokens.set(r.contactId, r.token);
      const links = await pageLinks(deps, place);
      for (const r of recipients) await addPublicToken(db, { kind: 'payments.estimate', value: r.token });
      const textOf = (url: string) => `Estimate ${row.number} for ${format(Number(row.total_micros), row.currency)} is ready. See it and answer here: ${url}`;
      if (input.channels.includes('sms')) await priceTexts(context, recipients.flatMap((r, i) => { const c = contacts[i]; return c?.phone ? [{ contactId: c.id, to: c.phone, body: textOf(links.estimate(r.token)) }] : []; }));
      const results = [];
      for (const [i, r] of recipients.entries()) {
        const c = contacts[i];
        if (!c) continue;
        const url = links.estimate(r.token);
        for (const channel of eachOnce(input.channels)) {
          const to = channel === 'sms' ? c.phone : c.email;
          if (!to) {
            results.push({ channel, contactId: c.id, sent: false, reason: `${c.name || 'A recipient'} has no ${channel === 'sms' ? 'phone' : 'email'}.` });
            continue;
          }
          const sent = await sendToContact(context, {
            contactId: c.id,
            channel,
            to,
            subject: `Estimate ${row.number}`,
            body: textOf(url),
            action: { label: 'See the estimate', url },
            key: `${c.id}:${channel}`,
          });
          results.push({ channel, contactId: c.id, ...sent });
        }
      }
      if (!results.some((r) => r.sent)) throw invalid('channels', `The estimate was not sent: ${results.map((r) => r.reason).join(' ')}`);
      const before = await snap(db, 'estimate', place, row.id);
      await db.query(
        "UPDATE payments.estimates SET state = 'sent', recipients = $4, recipient_tokens = $5, sent_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3",
        [place.subAccountId, place.accountId, row.id, JSON.stringify(recipients.map((r) => ({ contactId: r.contactId }))), tokenColumn(tokens)],
      );
      await logRow(context, 'estimate', place, row.id, before);
      if (row.state === 'draft') for (const contactId of new Set(results.filter((r) => r.sent).map((r) => r.contactId))) estimateEvent(context, 'payments.estimate.sent', row, contactId);
      return { estimate: estimateOut(await pageLinks(deps, place), await estimateRow(context, place, row.id), context), results };
    },
  });

  const respond = payTool({
    name: 'payments.estimates.respond',
    title: 'Accept or decline an estimate',
    description: 'A recipient accepts (ticking the optional lines they want) or declines with a reason, on their own page. The first answer wins; accepting can make an invoice with the lines chosen. It answers the estimate as that recipient sees it: their own line among the recipients, and who answered and why only when it was them.',
    input: z.object({ token: z.string(), decision: z.enum(['accept', 'decline']), optionalLineIds: z.array(Id).optional(), reason: z.string().optional() }),
    output: Estimate,
    bearer: ANSWER_LINKS,
    tables: ['payments.estimates', 'payments.invoices', 'payments.sequences'],
    actionClass: 'irreversible',
    action: 'create',
    principals: STAFF_AND_VISITORS,
    visitor: { token: (input) => ({ kind: 'payments.estimate', value: input.token }) },
    examples: [{ token: 'estimate-token', decision: 'decline', reason: 'Too expensive' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const found = await one<{ id: string }>(
        db,
        `SELECT id FROM payments.estimates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ${HAS_TOKEN}`,
        [place.subAccountId, place.accountId, input.token],
      );
      if (!found) throw notFound();
      const row = await takenEstimate(context, place, found.id);
      const recipient = recipientTokens(row).find((r) => r.token === input.token);
      if (!recipient) throw notFound();
      if (row.state === (input.decision === 'accept' ? 'accepted' : 'declined')) return kept(context, theirs(estimateOut(await pageLinks(deps, place), row, context), recipient.contactId));
      if (row.state === 'accepted' || row.state === 'declined') throw invalid('token', `This estimate was already ${row.state}.`);
      if (day(row.expires_on) < today(context)) throw invalid('token', `This estimate expired on ${day(row.expires_on)}.`);
      const before = await snap(db, 'estimate', place, row.id);
      if (input.decision === 'decline') {
        await db.query(
          "UPDATE payments.estimates SET state = 'declined', answered_by = $4, decline_reason = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3",
          [place.subAccountId, place.accountId, row.id, recipient.contactId, input.reason ?? null],
        );
      } else {
        const chosen = new Set(input.optionalLineIds ?? []);
        for (const [i, id] of [...chosen].entries()) {
          if (!row.lines.some((l) => l.id === id && l.optional)) throw invalid(`optionalLineIds.${i}`, 'That is not one of the estimate\'s optional lines.');
        }
        const lines = row.lines.map((l) => (l.optional ? { ...l, chosen: chosen.has(l.id) } : l));
        const priced = totals(lines, row.currency);
        let invoiceId: string | null = row.invoice_id;
        if (row.convert_to_invoice && invoiceId === null) invoiceId = (await estimateInvoice(context, deps, place, row, recipient.contactId, lines, true)).id;
        await db.query(
          "UPDATE payments.estimates SET state = 'accepted', answered_by = $4, lines = $5, total_micros = $6, invoice_id = $7, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3",
          [place.subAccountId, place.accountId, row.id, recipient.contactId, JSON.stringify(lines), priced.total, invoiceId],
        );
      }
      await logRow(context, 'estimate', place, row.id, before);
      const answered = await estimateRow(context, place, row.id);
      estimateEvent(context, input.decision === 'accept' ? 'payments.estimate.accepted' : 'payments.estimate.declined', answered, recipient.contactId);
      return theirs(estimateOut(await pageLinks(deps, place), answered, context), recipient.contactId);
    },
  });

  const estimatePage = payTool({
    name: 'payments.estimate-pages.get',
    visitor: { token: (input) => ({ kind: 'payments.estimate', value: input.token }) },
    title: "Open an estimate's page",
    description:
      "What an estimate recipient's own page (their link, by the token at its end) shows: who sends it, its number and title, lines (the optional ones the recipient may tick, and which were chosen once it is accepted), totals, its terms, status and expiry date, whether accepting makes an invoice, whether this recipient or another answered it, this recipient's own reason when they declined it, and, once they accepted it and its invoice was sent, that invoice's pay page (payUrl). The recipient answers with payments.estimates.respond. A draft, an unknown token or another place's estimate is not found.",
    input: z.object({ token: z.string().min(1) }),
    output: z.object({
      business: z.string(),
      theme: CheckoutTheme,
      estimate: z.object({
        number: z.string(),
        status: Estimate.shape.status,
        currency: Currency,
        lines: z.array(InvoiceLine.pick({ id: true, description: true, quantity: true, unitAmount: true, discount: true, tax: true, total: true, optional: true }).extend({ chosen: z.boolean() })),
        subtotal: Money,
        tax: Money,
        total: Money,
        expiresOn: LocalDate,
        convertToInvoice: z.boolean(),
        title: z.string().nullable(),
        terms: z.string().nullable(),
        answeredBy: z.enum(['you', 'another-recipient']).nullable(),
        declineReason: z.string().nullable(),
      }),
      payUrl: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    principals: STAFF_AND_VISITORS,
    examples: [{ token: 'estimate-token' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await one<EstimateRow>(
        db,
        `SELECT * FROM payments.estimates WHERE sub_account_id = $1 AND account_id = $2 AND state <> 'draft' AND deleted_at IS NULL AND ${HAS_TOKEN}`,
        [place.subAccountId, place.accountId, input.token],
      );
      const recipient = row ? recipientTokens(row).find((r) => r.token === input.token) : undefined;
      if (!row || !recipient) throw notFound();
      const counted = totals(row.lines, row.currency);
      const answeredBy = row.answered_by === null ? null : row.answered_by === recipient.contactId ? ('you' as const) : ('another-recipient' as const);
      const invoice = answeredBy === 'you' && row.invoice_id !== null ? await invoiceRow(db, place, row.invoice_id) : null;
      const money = (amountMicros: number) => ({ amountMicros, currency: row.currency });
      return {
        business: await businessName(db, place),
        theme: await checkoutTheme(db, place),
        estimate: {
          number: row.number,
          status: estimateStatus(row, context),
          currency: row.currency,
          lines: row.lines.map((l) => {
            const { id, description, quantity, unitAmount, discount, tax, total, optional } = lineOut(l, row.currency);
            return { id, description, quantity, unitAmount, discount, tax, total, optional, chosen: !l.optional || l.chosen === true };
          }),
          subtotal: money(counted.subtotal + counted.discount),
          tax: money(counted.tax),
          total: money(counted.total),
          expiresOn: day(row.expires_on),
          convertToInvoice: row.convert_to_invoice,
          title: row.title ?? null,
          terms: row.terms ?? null,
          answeredBy,
          declineReason: answeredBy === 'you' ? row.decline_reason : null,
        },
        payUrl: invoice && invoice.state !== 'draft' ? (await pageLinks(deps, place)).invoice(invoice.pay_token) : null,
      };
    },
  });

  const estimatePageView = payTool({
    name: 'payments.estimate-pages.view',
    visitor: { token: (input) => ({ kind: 'payments.estimate', value: input.token }) },
    title: "Count a view of an estimate's page",
    description:
      "A recipient opened their page of a sent estimate (by the token at the end of their link): raises payments.estimate.viewed on their Contact for workflows, at most once a day for each recipient, and answers whether this view counted. Only a recipient's own link counts; a draft, an unknown token or another place's estimate is not found.",
    input: z.object({ token: z.string().min(1) }),
    output: z.object({ counted: z.boolean() }),
    tables: ['payments.estimates'],
    actionClass: 'irreversible',
    undo: { none: 'A view is kept as it happened.' },
    action: 'view',
    principals: ['visitor'],
    examples: [{ token: 'estimate-token' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await one<EstimateRow>(
        db,
        `SELECT * FROM payments.estimates WHERE sub_account_id = $1 AND account_id = $2 AND state <> 'draft' AND deleted_at IS NULL AND ${HAS_TOKEN}`,
        [place.subAccountId, place.accountId, input.token],
      );
      const recipient = row ? recipientTokens(row).find((r) => r.token === input.token) : undefined;
      if (!row || !recipient) throw notFound();
      const now = new Date(context.now()).toISOString();
      const marked = await one<{ id: string }>(
        db,
        `UPDATE payments.estimates SET viewed_events = viewed_events || jsonb_build_object($5::text, $4::text)
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3
            AND (viewed_events ->> $5::text IS NULL OR (viewed_events ->> $5::text)::timestamptz <= $4::timestamptz - interval '24 hours')
          RETURNING id`,
        [place.subAccountId, place.accountId, row.id, now, recipient.contactId],
      );
      if (!marked) return kept(context, { counted: false });
      estimateEvent(context, 'payments.estimate.viewed', row, recipient.contactId);
      return { counted: true };
    },
  });

  return [create, get, update, convert, send, respond, estimatePage, estimatePageView];
}
