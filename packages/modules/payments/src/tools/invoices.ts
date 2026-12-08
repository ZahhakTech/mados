// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addPublicToken } from '@mados/db';
import { DueEvent, cancelEvents, scheduleEvent } from '@mados/engine';
import { instantAt } from '@mados/shared/local-time';
import { renderPdf, resolveTokens, starter, type BrandTheme } from '@mados/pages';
import { addOwnedFile, canSee, findRecords, visibleRecord, type FileOwner } from '@mados/record-core';
import { kept, sameValue, ToolError, uuidv7, wholeNumber, type AnyTool, type ToolContext } from '@mados/tools';
import type { Place } from '@mados/record-core';
import {
  type AccountRow,
  type Deps,
  NUMBER_PREFIX,
  STAFF,
  accountOf,
  canTakePayments,
  contactInfo,
  day,
  dbOf,
  invalid,
  lockUnder,
  logRow,
  methodsOf,
  nextNumber,
  notFound,
  num,
  numberDigits,
  one,
  pageExpiry,
  payTool,
  placeOf,
  salesAccount,
  sendToContact,
  SEND_MESSAGE,
  settingsOf,
  snap,
  STAFF_AND_VISITORS,
  takeReferenced,
  today,
  pageLinks,
  providerOf,
  renumbered,
  type PageLinks,
  type Clock,
  type SettingsRow,
  eachOnce,
  dueUnder,
  priceTexts,
  SMS_ESTIMATE,
  textsEstimate,
} from '../common.ts';
import { CheckoutTheme, checkoutTheme } from '../checkout-theme.ts';
import { businessName } from '../card-link-store.ts';
import { DraftLine, changeDraft, draftLines } from '../drafts.ts';
import { applyToInvoice, charge, invoiceEvent, receipt, record } from '../ledger.ts';
import { confirmedFee, feeShown, payerFee, payerOnPage } from '../processing-fees.ts';
import {
  type FeePolicy,
  type StoredDiscount,
  type StoredLateFee,
  type StoredPart,
  type StoredTips,
  DiscountInput,
  LateFeeInput,
  PaymentScheduleInput,
  TipsInput,
  discountGiven,
  discountStored,
  feeDue,
  lateFeeStored,
  partAmounts,
  partStates,
  partsFor,
  partsGiven,
  partsStored,
  policyOf,
  tipOf,
  tipsStored,
} from '../invoice-terms.ts';
import { OfferedManualMethod, offeredManualMethods, payableOnOrByHand } from '../manual-methods.ts';
import { defaultFeePolicy, defaultTips, dueDaysOf, invoicePrefix, invoiceTerms, partialAllowed, partialMinimumBps } from '../invoicing.ts';
import { add, format, isWholeMinor, share, shown } from '../money.ts';
import { type Priced, inputsOf, priceLines, withLineCurrency } from '../pricing.ts';
import { type Buyer, contactBuyer, taxBook } from '../tax.ts';
import type { PaymentMethodKind } from '../providers.ts';
import {
  Channel,
  EXAMPLE_ID,
  Id,
  Invoice,
  InvoiceSchedule,
  type LineGiven,
  Money,
  LineInput,
  LocalDate,
  MoneyInput,
  Payment,
  PaymentMethodKind as MethodSchema,
  SendResult,
  TimeZone,
  usd,
  z,
  ProcessingFeeShown,
} from '../schemas.ts';
import { type CardRow, type InvoiceRow, type StoredLine, type VariantRow, coveredOf, dueOf, invoiceOut, invoiceRow, invoiceStatus, nextDueOn, paymentOut, sellingPrice, taxRates } from '../store.ts';
import { emailActionHtml, emailBlocksHtml, own } from '@mados/shared';

const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const jsonOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : JSON.stringify(value));

export interface NewInvoice {
  contactId: string;
  priced: Priced;
  issuedOn: string;
  dueOn: string;
  allowPartial: boolean;
  methods: PaymentMethodKind[];
  account: AccountRow | null;
  kind: 'invoice' | 'payment-link' | 'proration' | 'schedule' | 'estimate';
  companyId?: string | null;
  opportunityId?: string | null;
  terms?: string | null;
  state?: 'draft' | 'sent';
  estimateId?: string | null;
  scheduleId?: string | null;
  name?: string | null;
  numberPrefix?: string | null;
  discount?: StoredDiscount | null;
  automaticTax?: boolean | null;
  tips?: StoredTips | null;
  paymentSchedule?: StoredPart[] | null;
  lateFee?: StoredLateFee | null;
  subscriptionId?: string | null;
}

export async function insertInvoice(context: ToolContext, place: Place, n: NewInvoice): Promise<InvoiceRow> {
  const db = dbOf(context);
  if (n.state === 'sent' || n.kind === 'payment-link') await payableOnOrByHand(db, place, n.account);
  const id = uuidv7();
  const payToken = await addPublicToken(db, { kind: 'payments.invoice', ...(context.tenant.principal.kind === 'visitor' ? { expiresAt: await pageExpiry(db) } : {}) });
  const number = await nextNumber(db, place, 'invoice', n.numberPrefix ?? invoicePrefix(await settingsOf(db, place)));
  await db.query(
    `INSERT INTO payments.invoices (sub_account_id, account_id, id, number, kind, contact_id, company_id, opportunity_id, state, currency, lines, subtotal_micros, tax_micros,
       total_micros, issued_on, due_on, allow_partial, methods, payment_account_id, pay_token, terms, sent_at, last_sent_at, estimate_id, schedule_id, created_at,
       name, discount, automatic_tax, tips, payment_schedule, late_fee, subscription_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21,
       CASE WHEN $9 = 'sent' THEN clock_timestamp() END, CASE WHEN $9 = 'sent' THEN clock_timestamp() END, $22, $23, clock_timestamp(),
       $24, $25, $26, $27, $28, $29, $30)`,
    [
      place.subAccountId,
      place.accountId,
      id,
      number,
      n.kind,
      n.contactId,
      n.companyId ?? null,
      n.opportunityId ?? null,
      n.state ?? 'draft',
      n.priced.currency,
      JSON.stringify(n.priced.lines),
      n.priced.subtotal,
      n.priced.tax,
      n.priced.total,
      n.issuedOn,
      n.dueOn,
      n.allowPartial,
      n.methods,
      n.account?.id ?? null,
      payToken,
      n.terms ?? null,
      n.estimateId ?? null,
      n.scheduleId ?? null,
      n.name ?? null,
      jsonOrNull(n.discount),
      n.automaticTax ?? null,
      jsonOrNull(n.tips),
      jsonOrNull(n.paymentSchedule),
      jsonOrNull(n.lateFee),
      n.subscriptionId ?? null,
    ],
  );
  await logRow(context, 'invoice', place, id, null);
  const row = await invoiceRow(db, place, id);
  if (!row) throw new Error('the invoice vanished');
  return row;
}

function checkMethods(deps: Deps, account: AccountRow | null, methods: readonly PaymentMethodKind[], path = 'methods'): void {
  const supported = methodsOf(deps, account);
  methods.forEach((m, i) => {
    if (!supported.includes(m)) throw invalid(`${path}.${i}`, `The Payment account does not support ${m}; it supports ${supported.join(', ')}.`);
  });
}

const longDate = (value: Date | string): string => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(typeof value === 'string' ? `${value.slice(0, 10)}T00:00:00Z` : value));

function invoiceMessage(links: PageLinks, row: InvoiceRow, clock: Clock, business: string): { subject: string; body: string; email: { text: string; html: string }; action: { label: string; url: string } } {
  const out = invoiceOut(links, row, clock);
  const money = (micros: number) => shown(micros, row.currency);
  const due = row.payment_schedule ? partAmounts(row.payment_schedule, coveredOf(row), today(clock)).now : dueOf(row);
  const from = business || 'We';
  const discount = out.discountTotal.amountMicros;
  const lines = row.lines.filter((l) => !l.optional).map((l) => (discount > 0 ? { ...l, totalMicros: l.unitMicros * l.quantity } : l));
  const dueOn = longDate(nextDueOn(row));
  const subtotal = out.subtotal.amountMicros;
  const parts = out.paymentSchedule ?? [];
  const text = [
    `${from} sent you invoice ${row.number}.`,
    '',
    ...lines.map((l) => `${l.description}${l.quantity !== 1 ? ` × ${l.quantity}` : ''}: ${money(l.totalMicros)}`),
    '',
    ...(discount > 0 || num(row.tax_micros) > 0 ? [`Subtotal: ${money(subtotal)}`] : []),
    ...(discount > 0 ? [`Discount: -${money(discount)}`] : []),
    ...(num(row.tax_micros) > 0 ? [`Tax: ${money(num(row.tax_micros))}`] : []),
    `Total: ${money(num(row.total_micros))}`,
    ...parts.map((p) => `${longDate(p.dueOn)}: ${money(p.amount.amountMicros)}${p.status === 'paid' ? ' (paid)' : ''}`),
    ...(due !== num(row.total_micros) ? [`Amount due: ${money(due)}`] : []),
    `Due by ${dueOn}`,
    '',
    `Pay online: ${out.payUrl}`,
    ...(row.terms ? ['', row.terms] : []),
  ].join('\n');
  const html = [
    emailBlocksHtml([
      { kind: 'heading', text: `Invoice ${row.number}` },
      { kind: 'text', text: `${from} sent you invoice ${row.number}: ${money(due)} due by ${dueOn}.` },
      {
        kind: 'rows',
        rows: [
          ...lines.map((l): [string, string] => [`${l.description}${l.quantity !== 1 ? ` × ${l.quantity}` : ''}`, money(l.totalMicros)]),
          ...(discount > 0 || num(row.tax_micros) > 0 ? [['Subtotal', money(subtotal)] as [string, string]] : []),
          ...(discount > 0 ? [['Discount', `-${money(discount)}`] as [string, string]] : []),
          ...(num(row.tax_micros) > 0 ? [['Tax', money(num(row.tax_micros))] as [string, string]] : []),
          ['Total', money(num(row.total_micros))],
          ...parts.map((p): [string, string] => [`${longDate(p.dueOn)}${p.status === 'paid' ? ' (paid)' : ''}`, money(p.amount.amountMicros)]),
          ...(due !== num(row.total_micros) ? [['Amount due', money(due)] as [string, string]] : []),
        ],
      },
    ]),
    emailActionHtml('Pay invoice', out.payUrl),
    ...(row.terms ? [emailBlocksHtml([{ kind: 'note', text: row.terms }])] : []),
  ].join('\n');
  return {
    subject: `Invoice ${row.number} from ${from}`,
    body: `Invoice ${row.number}${business ? ` from ${business}` : ''} for ${money(due)} is ready. Pay here: ${out.payUrl}`,
    email: { text, html },
    action: { label: 'Pay invoice', url: out.payUrl },
  };
}

export async function buyerOf(context: ToolContext, place: Place, contactId: string): Promise<Buyer> {
  return contactBuyer(dbOf(context), place, contactId);
}


type SendResult = { channel: 'email' | 'sms'; sent: boolean; reason: string | null };

async function priceInvoiceTexts(context: ToolContext, place: Place, links: PageLinks, invoices: readonly { row: InvoiceRow; phone: string | null }[], channels: readonly ('email' | 'sms')[], reminder?: string): Promise<void> {
  if (!channels.includes('sms')) return;
  const business = await businessName(dbOf(context), place);
  const texts = invoices.flatMap(({ row, phone }) => {
    if (row.state === 'void' || !phone) return [];
    const body = invoiceMessage(links, row, context, business).body;
    return [{ contactId: row.contact_id, to: phone, body: reminder === undefined ? body : `A reminder: ${body}` }];
  });
  await priceTexts(context, texts);
}

export async function sendInvoice(
  context: ToolContext,
  place: Place,
  links: PageLinks,
  invoice: { row: InvoiceRow; name: string; email: string | null; phone: string | null; takes: string | null },
  channels: readonly ('email' | 'sms')[],
  reminder?: string,
): Promise<{ invoice: ReturnType<typeof invoiceOut>; results: SendResult[] }> {
  const db = dbOf(context);
  const { row, name, email, phone, takes } = invoice;
  const sent = invoiceMessage(links, row, context, await businessName(db, place));
  const message =
    reminder === undefined
      ? sent
      : { ...sent, subject: `Reminder: ${sent.subject}`, body: `A reminder: ${sent.body}`, email: { text: `A reminder: ${sent.email.text}`, html: `${emailBlocksHtml([{ kind: 'note', text: 'A reminder' }])}\n${sent.email.html}` } };
  const results: SendResult[] = [];
  for (const channel of eachOnce(channels)) {
    const to = channel === 'sms' ? phone : email;
    if (row.state === 'void') results.push({ channel, sent: false, reason: `Invoice ${row.number} is void, so it is not sent.` });
    else if (!to) results.push({ channel, sent: false, reason: `${name || 'The Contact'} has no ${channel === 'sms' ? 'phone' : 'email'}.` });
    else results.push({ channel, ...(await sendToContact(context, { contactId: row.contact_id, channel, to, ...message, key: reminder === undefined ? `${row.id}:${channel}` : `${row.id}:${channel}:reminder:${reminder}` })) });
  }
  if (!results.some((r) => r.sent)) return { invoice: invoiceOut(links, row, context), results };
  return { invoice: invoiceOut(links, await markSent(context, place, row, takes), context), results };
}

async function markSent(context: ToolContext, place: Place, row: InvoiceRow, takes: string | null): Promise<InvoiceRow> {
  const db = dbOf(context);
  if (row.state === 'draft') await keepDunning(context, place, { ...row, state: 'sent' }, { sending: true });
  const before = await snap(db, 'invoice', place, row.id);
  await db.query(
    `UPDATE payments.invoices SET state = CASE WHEN state = 'draft' THEN 'sent' ELSE state END, sent_at = coalesce(sent_at, clock_timestamp()),
       last_sent_at = clock_timestamp(), payment_account_id = coalesce(payment_account_id, $4::uuid), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [place.subAccountId, place.accountId, row.id, takes],
  );
  const logged = await logRow(context, 'invoice', place, row.id, before);
  if (before?.value['state'] === 'draft' && logged.value['state'] === 'sent') await invoiceEvent(context, place, 'payments.invoice.sent', row.id, logged.value);
  const after = await invoiceRow(db, place, row.id);
  if (!after) throw notFound();
  return after;
}

export const ISSUE_TOOL = 'payments.invoices.schedules.issue';
export const ISSUE_EVENT = 'payments.invoice-schedule-due';
const issueKey = (scheduleId: string): string => `payments.invoice-schedule:${scheduleId}`;

function nextIssue(row: ScheduleRow): string | null {
  const issued = row.issued_invoice_ids.length;
  const endsOn = row.ends_on === null ? null : day(row.ends_on);
  const dates = issueDates(day(row.starts_on), row.interval, row.every, row.count ?? (endsOn === null ? issued + 1 : null), endsOn);
  return dates[issued] ?? null;
}

async function keepIssue(context: ToolContext, row: ScheduleRow): Promise<void> {
  const db = dbOf(context);
  const next = nextIssue(row);
  if (next === null) {
    await cancelEvents(db, issueKey(row.id));
    return;
  }
  await scheduleEvent(db, {
    key: issueKey(row.id),
    type: ISSUE_EVENT,
    recordKind: 'invoice-schedule',
    recordId: row.id,
    data: { scheduleId: row.id },
    at: new Date(instantAt(next as Parameters<typeof instantAt>[0], '00:00', row.time_zone)),
    now: context.now(),
    tool: ISSUE_TOOL,
  });
}


export const DUNNING_TOOL = 'payments.invoices.reminders.run';
export const DUNNING_EVENT = 'payments.invoice-dunning-due';
const dunningKey = (invoiceId: string): string => `payments.invoice-dunning:${invoiceId}`;

const dayFrom = (dueOn: string, days: number): number => Date.parse(`${addDays(dueOn, days)}T00:00:00Z`);

interface DunUnit {
  partId: string | null;
  dueOn: string;
  remaining: number;
  reminded: ReadonlySet<number>;
  position: number;
}

function unitsOf(row: InvoiceRow): DunUnit[] {
  const fees = row.lines.filter((l) => l.kind === 'late-fee');
  const position = (own: readonly StoredLine[]): number => own.reduce((next, l) => Math.max(next, (l.feeNo ?? -1) + 1), own.length);
  if (!row.payment_schedule) return [{ partId: null, dueOn: day(row.due_on), remaining: dueOf(row), reminded: new Set(row.reminded_days ?? []), position: position(fees) }];
  return partStates(row.payment_schedule, coveredOf(row))
    .filter((p) => p.coveredMicros < p.owedMicros)
    .map((p) => ({ partId: p.id, dueOn: p.dueOn, remaining: p.owedMicros - p.coveredMicros, reminded: new Set(row.reminded_parts?.[p.id] ?? []), position: position(fees.filter((l) => l.partId === p.id)) }));
}

function feePolicy(row: InvoiceRow, settings: SettingsRow): FeePolicy | null {
  return row.late_fee ? policyOf(row.late_fee) : defaultFeePolicy(settings, row.currency);
}

interface DunPlan {
  unit: DunUnit;
  reminders: number[];
  fee: { amountMicros: number; feeNo: number } | null;
  nextFee: number | null;
}

function dunningOf(row: InvoiceRow, settings: SettingsRow, now: number): DunPlan[] {
  if (row.state !== 'sent' || dueOf(row) === 0) return [];
  const policy = feePolicy(row, settings);
  const charged = row.lines.filter((l) => l.kind === 'late-fee').reduce((sum, l) => sum + l.totalMicros, 0);
  let room = policy === null || policy.maxMicros === null ? null : Math.max(0, policy.maxMicros - charged);
  const days = [...new Set(settings.reminder_days)].sort((a, b) => a - b);
  return unitsOf(row).map((unit) => {
    const due = policy === null ? { fee: null, next: null } : feeDue(policy, { dueOn: unit.dueOn, position: unit.position, remainingMicros: unit.remaining }, room, now, row.currency);
    if (room !== null) room -= due.fee?.amountMicros ?? 0;
    return { unit, reminders: days.filter((d) => !unit.reminded.has(d)), fee: due.fee, nextFee: due.next };
  });
}

const overdueAt = (dueOn: string): number => dayFrom(dueOn, 1);

const overdueKey = (unit: DunUnit): string => `${unit.partId ?? 'invoice'}:${unit.dueOn}`;

async function keepDunning(context: ToolContext, place: Place, row: InvoiceRow, options: { sending?: boolean } = {}): Promise<void> {
  const db = dbOf(context);
  const now = context.now();
  const plans = dunningOf(row, await settingsOf(db, place), now);
  const overdue = plans.filter((p) => options.sending === true || overdueAt(p.unit.dueOn) > now);
  const moments = [
    ...plans.flatMap((p) => [...p.reminders.map((d) => dayFrom(p.unit.dueOn, d)), ...(p.fee === null ? [] : [now]), ...(p.nextFee === null ? [] : [p.nextFee])]),
    ...overdue.map((p) => overdueAt(p.unit.dueOn)),
  ];
  if (moments.length === 0) {
    await cancelEvents(db, dunningKey(row.id));
    return;
  }
  await scheduleEvent(db, {
    key: dunningKey(row.id),
    type: DUNNING_EVENT,
    recordKind: 'invoice',
    recordId: row.id,
    data: { invoiceId: row.id, overdue: overdue.map((p) => overdueKey(p.unit)) },
    at: new Date(Math.max(moments.reduce((m, v) => Math.min(m, v), Infinity), now)),
    now,
    tool: DUNNING_TOOL,
  });
}

export interface InvoicePayment {
  amount?: { amountMicros: number; currency: string } | undefined;
  tip?: number | undefined;
  method: PaymentMethodKind;
  card?: string | undefined;
  paymentMethodId?: string | undefined;
  path?: string | undefined;
  onPage?: boolean | undefined;
  confirmFee?: { amountMicros: number; currency: string } | undefined;
}

export async function payInvoiceRow(context: ToolContext, deps: Deps, place: Place, row: InvoiceRow, input: InvoicePayment) {
  const db = dbOf(context);
  if (row.state === 'void') throw invalid('token', `Invoice ${row.number} is void, so it can no longer be paid.`);
  if (row.state === 'draft') throw invalid('token', `Invoice ${row.number} has not been sent yet.`);
  const due = dueOf(row);
  if (due === 0) throw invalid('token', `Invoice ${row.number} is already paid${num(row.processing_micros) > 0 ? ', and its payment is on its way' : ''}.`);
  if (!row.methods.includes(input.method)) throw invalid('method', `This invoice does not offer ${input.method}; it offers ${row.methods.join(', ')}.`);
  const choice = row.payment_schedule ? partAmounts(row.payment_schedule, coveredOf(row), today(context)) : null;
  const amount = input.amount?.amountMicros ?? choice?.now ?? due;
  if (input.amount && input.amount.currency !== row.currency) throw invalid('amount', `This invoice is in ${row.currency}.`);
  if (amount <= 0 || !isWholeMinor(amount, row.currency)) throw invalid('amount', 'Pay a positive amount in whole minor units, such as cents.');
  if (amount > due) throw invalid('amount', `That is more than is due: ${format(due, row.currency)}.`);
  if (amount < due && !row.allow_partial && !choice?.ends.includes(amount)) {
    throw invalid('amount', choice ? `This invoice is paid in parts: pay ${format(choice.now, row.currency)} now, or one of ${choice.ends.map((e) => format(e, row.currency)).join(', ')}.` : `This invoice does not allow part payment; ${format(due, row.currency)} is due.`);
  }
  const least = amount < due && !choice?.ends.includes(amount) ? partialMinimumBps(await settingsOf(db, place)) : null;
  if (least !== null && amount < share(num(row.total_micros), least, 10_000, row.currency)) {
    throw invalid('amount', `A part payment of this invoice is at least ${format(share(num(row.total_micros), least, 10_000, row.currency), row.currency)}, or everything due (${format(due, row.currency)}).`);
  }
  const tip = input.tip === undefined ? 0 : tipOf(row.tips ?? null, input.tip, amount, row.currency);
  const tipped = add({ amountMicros: amount, currency: row.currency }, { amountMicros: tip, currency: row.currency }, 'tip').amountMicros;
  const account = row.payment_account_id ? await accountOf(db, context.tenant, row.payment_account_id) : null;
  if (!account || !canTakePayments(account)) throw invalid('token', 'This invoice cannot be paid online yet: its Payment account cannot take payments.');
  const fee = input.onPage === true ? payerFee(account, amount, row.currency, input.method) : 0;
  confirmedFee(fee, row.currency, input.confirmFee);
  let savedToken: string | undefined;
  if (input.paymentMethodId !== undefined) {
    const card = await one<CardRow>(db, 'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [
      place.subAccountId,
      place.accountId,
      input.paymentMethodId,
    ]);
    if (!card || card.removed_at !== null || card.contact_id !== row.contact_id) throw invalid('paymentMethodId', "That is not one of this Contact's saved cards.");
    if (card.payment_account_id !== account.id) throw invalid('paymentMethodId', 'That card is saved on another Payment account than the one this invoice is paid on.');
    savedToken = card.provider_token;
  } else if (['card', 'apple-pay', 'google-pay'].includes(input.method) && !input.card) {
    throw invalid('card', 'Enter a card in the payment form.');
  }
  const charged = add({ amountMicros: tipped, currency: row.currency }, { amountMicros: fee, currency: row.currency }, 'confirmFee').amountMicros;
  const payment = await charge(context, deps, {
    place,
    account,
    amountMicros: charged,
    tipMicros: tip,
    feeMicros: fee,
    currency: row.currency,
    method: input.method,
    ...(input.card === undefined ? {} : { card: input.card }),
    ...(savedToken === undefined ? {} : { savedToken }),
    contactId: row.contact_id,
    customer: row.contact_id,
    description: `Invoice ${row.number}`,
    invoiceId: row.id,
    path: input.path ?? (input.paymentMethodId === undefined ? 'card' : 'paymentMethodId'),
  });
  if (payment.again === true) return payment;
  await applyToInvoice(context, place, row.id, payment.status === 'succeeded' ? { paid: amount } : { processing: amount });
  if (payment.status === 'succeeded') await receipt(context, db, place, { kind: 'payment', id: payment.id }, row.contact_id, `invoice ${row.number}`, charged, row.currency);
  return payment;
}

const InvoiceName = z.string().trim().min(1).max(200);
const NumberPrefix = z.string().regex(NUMBER_PREFIX, 'A prefix is 1 to 20 letters, digits, spaces or . _ / # -, and does not end in a digit.');

const TermsInput = {
  name: InvoiceName.nullable().optional(),
  numberPrefix: NumberPrefix.optional().describe('The prefix of its number, such as "INV-"; the digits after it are the next of the sequence.'),
  discount: DiscountInput.nullable().optional().describe('An amount or a share (bps) off the lines before tax; null for none.'),
  automaticTax: z.boolean().nullable().optional().describe("true: the Payment account's provider works the tax out; false: the tax rates; null: as the payment settings say."),
  tips: TipsInput.nullable().optional().describe('Up to 3 tip values the payer picks one of on the pay page; null for none.'),
  paymentSchedule: PaymentScheduleInput.nullable().optional().describe('Dated parts that come to the total exactly (amounts), or shares that come to 10000 bps; null for one due date.'),
  lateFee: LateFeeInput.nullable().optional().describe("Its own late fee, or { kind: 'none' }; null for the payment settings' default."),
};

const MOST_ATTACHMENTS = 10;
const ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const INVOICE_FILES = 'payment-invoice';

export const invoiceFileOwner: FileOwner = {
  right: { module: 'payments', action: 'view' },
  async canOpen(context, place, ownerId, fileId) {
    const row = await invoiceRow(dbOf(context), place, ownerId);
    if (!row || (fileId !== undefined && !(row.attachments ?? []).some((a) => a.fileId === fileId))) return false;
    try {
      await visibleContactOrMissing(context, place, row.contact_id, 'contact', { erased: true });
      return true;
    } catch {
      return false;
    }
  },
};

const ScheduleName = z.string().trim().min(1).max(200);

export function invoiceTools(deps: Deps): AnyTool[] {
  const create = payTool({
    name: 'payments.invoices.create',
    title: 'Draft an invoice',
    mcp: { core: true },
    description: 'Use this to draft an invoice for a Contact (id from contacts_list) with its lines, and get its id. Nothing goes to the Contact until payments_invoices_send sends it.',
    input: z.object({
      contactId: Id,
      lines: z.array(LineInput).describe('Each line is a catalogue price (priceId) or a typed description with its unitAmount.'),
      issuedOn: LocalDate.optional(),
      dueOn: LocalDate.optional(),
      allowPartial: z.boolean().optional(),
      companyId: Id.optional(),
      opportunityId: Id.optional(),
      terms: z.string().optional(),
      methods: z.array(MethodSchema).optional(),
      ...TermsInput,
    }),
    output: Invoice,
    tables: ['payments.invoices', 'payments.sequences'],
    actionClass: 'reversible',
    action: 'create',
    examples: [{ contactId: EXAMPLE_ID, lines: [{ description: 'Setup', unitAmount: usd(100), quantity: 1 }] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      await takeReferenced(context, place, [input.contactId, input.companyId, input.opportunityId]);
      await visibleContactOrMissing(context, place, input.contactId, 'contact');
      if (input.companyId) await visibleContactOrMissing(context, place, input.companyId, 'company');
      if (input.opportunityId) await visibleContactOrMissing(context, place, input.opportunityId, 'opportunity');
      if (input.lines.length === 0) throw invalid('lines', 'An invoice needs at least one line.');
      const issuedOn = input.issuedOn ?? today(context);
      const settings = await settingsOf(db, place);
      const account = await salesAccountOf(context, place);
      const methods = input.methods ?? settings.methods.invoices;
      checkMethods(deps, account, methods);
      const priced = await priceLines(
        db,
        place,
        input.lines,
        await buyerOf(context, place, input.contactId),
        await taxBook(db, place, { settings, deps, paymentAccountId: account?.id ?? null, automatic: input.automaticTax ?? null }),
        'lines',
        { discount: input.discount ?? null },
      );
      const paymentSchedule = input.paymentSchedule ? partsStored(input.paymentSchedule, priced.total, priced.currency, issuedOn) : null;
      const dueOn = dueDate(paymentSchedule, input.dueOn, input.dueOn ?? addDays(issuedOn, dueDaysOf(settings)));
      if (dueOn < issuedOn) throw invalid('dueOn', `The due date ${dueOn} is before the issue date ${issuedOn}.`);
      const row = await insertInvoice(context, place, {
        contactId: input.contactId,
        priced,
        issuedOn,
        dueOn,
        allowPartial: input.allowPartial ?? partialAllowed(settings),
        methods,
        account,
        kind: 'invoice',
        companyId: input.companyId ?? null,
        opportunityId: input.opportunityId ?? null,
        terms: input.terms ?? invoiceTerms(settings),
        name: input.name ?? null,
        numberPrefix: input.numberPrefix ?? null,
        discount: discountStored(input.discount),
        automaticTax: input.automaticTax ?? null,
        tips: input.tips === undefined ? defaultTips(settings, priced.currency) : tipsStored(input.tips, priced.currency),
        paymentSchedule,
        lateFee: lateFeeStored(input.lateFee, priced.currency),
      });
      return invoiceOut(await pageLinks(deps, place), row, context);
    },
  });

  const update = payTool({
    name: 'payments.invoices.update',
    title: 'Change a draft invoice',
    description:
      "Changes a draft: lines given replace its lines (a line kept names its id); and its Contact (its lines are then priced again for them), name, number prefix, issue and due dates, discount, automatic tax, tips, payment schedule, late fee, terms, part payments, payment methods and the Opportunity it is for (null for none). A change of its total splits a schedule given as shares again and refuses one given as amounts that no longer comes to it. A sent invoice is voided or refunded instead.",
    input: z.object({
      id: Id,
      lines: z.array(DraftLine).optional(),
      contactId: Id.optional(),
      opportunityId: Id.nullable().optional(),
      issuedOn: LocalDate.optional(),
      dueOn: LocalDate.optional(),
      allowPartial: z.boolean().optional(),
      methods: z.array(MethodSchema).optional(),
      terms: z.string().nullable().optional(),
      ...TermsInput,
    }),
    output: Invoice,
    tables: ['payments.invoices'],
    actionClass: 'reversible',
    action: 'edit',
    examples: [{ id: EXAMPLE_ID, allowPartial: true }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await lockUnder(context, place, 'invoice', input.id, () => invoiceRow(db, place, input.id, { lock: true }), [input.contactId, input.opportunityId]);
      if (!row) throw notFound();
      await visibleContactOrMissing(context, place, row.contact_id, 'contact');
      if (row.state !== 'draft') throw invalid('id', 'Only a draft invoice can be changed: void it with payments.invoices.void, or refund its payments with payments.refunds.create, instead.');
      const account = row.payment_account_id ? await accountOf(db, context.tenant, row.payment_account_id) : null;
      if (input.methods) checkMethods(deps, account, input.methods);
      const contactId = input.contactId ?? row.contact_id;
      if (contactId !== row.contact_id) await visibleContactOrMissing(context, place, contactId, 'contact');
      const opportunityId = input.opportunityId === undefined ? row.opportunity_id : input.opportunityId;
      if (opportunityId !== null && opportunityId !== row.opportunity_id) await visibleContactOrMissing(context, place, opportunityId, 'opportunity');
      const issuedOn = input.issuedOn ?? day(row.issued_on);
      const discount = input.discount === undefined ? discountGiven(row.discount ?? null) : input.discount;
      const automaticTax = input.automaticTax === undefined ? (row.automatic_tax ?? null) : input.automaticTax;
      const again = input.lines !== undefined || contactId !== row.contact_id || input.discount !== undefined || automaticTax !== (row.automatic_tax ?? null);
      const priced = await draftLines(context, deps, place, { contactId, paymentAccountId: row.payment_account_id, automaticTax, discount }, input.lines ?? (again ? await keptLines(db, place, row) : undefined), 'An invoice', row.lines, row.currency);
      const currency = priced?.currency ?? row.currency;
      const total = priced?.total ?? num(row.total_micros);
      if (currency !== row.currency) {
        const stale = [
          input.discount === undefined && row.discount?.kind === 'amount' ? 'discount' : null,
          input.tips === undefined && row.tips?.kind === 'amount' ? 'tips' : null,
          input.lateFee === undefined && row.late_fee && (row.late_fee.kind === 'amount' || (row.late_fee.maxMicros ?? null) !== null) ? 'lateFee' : null,
          input.paymentSchedule === undefined && row.payment_schedule?.some((p) => p.bps === null) ? 'paymentSchedule' : null,
        ].find((name) => name !== null);
        if (stale) throw invalid(stale, `Its lines are now in ${currency}, and this was given in ${row.currency}: give it again in ${currency}, or null for none.`);
      }
      let paymentSchedule: StoredPart[] | null = row.payment_schedule ?? null;
      if (input.paymentSchedule !== undefined) paymentSchedule = input.paymentSchedule === null ? null : partsStored(input.paymentSchedule, total, currency, issuedOn);
      else if (paymentSchedule !== null && (total !== num(row.total_micros) || issuedOn !== day(row.issued_on))) paymentSchedule = partsFor(paymentSchedule, total, currency, issuedOn);
      const dueOn = dueDate(paymentSchedule, input.dueOn, input.dueOn ?? day(row.due_on));
      if (dueOn < issuedOn) throw invalid(input.dueOn === undefined && input.issuedOn !== undefined ? 'issuedOn' : 'dueOn', `The due date ${dueOn} is before the issue date ${issuedOn}.`);
      const next = {
        lines: priced?.lines ?? row.lines,
        currency,
        subtotal_micros: priced?.subtotal ?? num(row.subtotal_micros),
        tax_micros: priced?.tax ?? num(row.tax_micros),
        total_micros: total,
        contact_id: contactId,
        opportunity_id: opportunityId,
        issued_on: issuedOn,
        due_on: dueOn,
        allow_partial: input.allowPartial ?? row.allow_partial,
        methods: input.methods ?? row.methods,
        terms: input.terms === undefined ? row.terms : input.terms,
        name: input.name === undefined ? (row.name ?? null) : input.name,
        number: input.numberPrefix === undefined ? row.number : renumbered(row.number, input.numberPrefix),
        discount: discountStored(discount),
        automatic_tax: automaticTax,
        tips: input.tips === undefined ? (row.tips ?? null) : tipsStored(input.tips, currency),
        payment_schedule: paymentSchedule,
        late_fee: input.lateFee === undefined ? (row.late_fee ?? null) : lateFeeStored(input.lateFee, currency),
      };
      const was = {
        lines: row.lines,
        currency: row.currency,
        subtotal_micros: num(row.subtotal_micros),
        tax_micros: num(row.tax_micros),
        total_micros: num(row.total_micros),
        contact_id: row.contact_id,
        opportunity_id: row.opportunity_id,
        issued_on: day(row.issued_on),
        due_on: day(row.due_on),
        allow_partial: row.allow_partial,
        methods: row.methods,
        terms: row.terms,
        name: row.name ?? null,
        number: row.number,
        discount: row.discount ?? null,
        automatic_tax: row.automatic_tax ?? null,
        tips: row.tips ?? null,
        payment_schedule: row.payment_schedule ?? null,
        late_fee: row.late_fee ?? null,
      };
      if (sameValue(next, was)) return kept(context, invoiceOut(await pageLinks(deps, place), row, context));
      await changeDraft(context, 'invoice', place, row.id, {
        ...next,
        lines: JSON.stringify(next.lines),
        discount: jsonOrNull(next.discount),
        tips: jsonOrNull(next.tips),
        payment_schedule: jsonOrNull(next.payment_schedule),
        late_fee: jsonOrNull(next.late_fee),
      });
      const after = await invoiceRow(db, place, row.id);
      if (!after) throw notFound();
      return invoiceOut(await pageLinks(deps, place), after, context);
    },
  });

  const duplicate = payTool({
    name: 'payments.invoices.duplicate',
    title: 'Copy an invoice',
    description:
      "Makes a new draft from an invoice, with the next number under the same prefix and today as its issue date (due as many days later as the original): its Contact, lines, discount, tips, late fee, terms, payment methods and name. Its lines are priced and taxed again now, each at the amount it was sold at; a catalogue line whose price no longer sells becomes a typed line. Its payment schedule comes with it, each part as many days later, unless its amounts no longer come to the total. Late fees charged, payments and attachments stay with the original.",
    input: z.object({ id: Id }),
    output: Invoice,
    tables: ['payments.invoices', 'payments.sequences'],
    actionClass: 'reversible',
    action: 'create',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await lockUnder(context, place, 'invoice', input.id, () => invoiceRow(db, place, input.id, { lock: true }));
      if (!row || row.kind === 'payment-link') throw notFound();
      await visibleContactOrMissing(context, place, row.contact_id, 'contact');
      const settings = await settingsOf(db, place);
      const account = await salesAccountOf(context, place);
      const book = await taxBook(db, place, { settings, deps, paymentAccountId: account?.id ?? null, automatic: row.automatic_tax ?? null }).catch(() => taxBook(db, place, { settings, deps, paymentAccountId: account?.id ?? null }));
      const lines: (z.output<typeof LineInput> & { id?: string | undefined })[] = (await keptLines(db, place, row)).map((line) => ({ ...line, id: undefined }));
      if (lines.length === 0) throw invalid('id', `Invoice ${row.number} has no lines to copy.`);
      const priced = await priceLines(db, place, lines, await buyerOf(context, place, row.contact_id), book, 'lines', { discount: discountGiven(row.discount ?? null) });
      const issuedOn = today(context);
      const later = Math.round((Date.parse(`${issuedOn}T00:00:00Z`) - Date.parse(`${day(row.issued_on)}T00:00:00Z`)) / 86_400_000);
      let paymentSchedule: StoredPart[] | null = null;
      if (row.payment_schedule) {
        try {
          paymentSchedule = partsStored(partsGiven(row.payment_schedule).map((p) => ({ ...p, dueOn: addDays(p.dueOn, later) })), priced.total, priced.currency, issuedOn);
        } catch (error) {
          if (!(error instanceof ToolError) || error.body.code !== 'invalid_input') throw error;
        }
      }
      const supported = methodsOf(deps, account);
      const digits = numberDigits(row.number);
      const made = await insertInvoice(context, place, {
        contactId: row.contact_id,
        priced,
        issuedOn,
        dueOn: dueDate(paymentSchedule, undefined, addDays(day(row.due_on), later)),
        allowPartial: row.allow_partial,
        methods: row.methods.filter((m) => supported.includes(m)),
        account,
        kind: 'invoice',
        companyId: row.company_id,
        opportunityId: row.opportunity_id,
        terms: row.terms,
        name: row.name ?? null,
        numberPrefix: digits === null ? null : row.number.slice(0, row.number.length - digits.length),
        discount: row.discount ?? null,
        automaticTax: row.automatic_tax === true && !book.automatic ? null : (row.automatic_tax ?? null),
        tips: row.tips ?? null,
        paymentSchedule,
        lateFee: row.late_fee ?? null,
      });
      return invoiceOut(await pageLinks(deps, place), made, context);
    },
  });

  const pdf = payTool({
    name: 'payments.invoices.pdf',
    title: 'Read an invoice and its PDF',
    description: 'The invoice as it is now, and its PDF with a header and footer on every page. Also the way to read one invoice.',
    input: z.object({ id: Id }),
    output: z.object({ invoice: Invoice, pages: z.number().int().min(1), pdfBase64: z.string() }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await invoiceRow(dbOf(context), place, input.id);
      if (!row) throw notFound();
      const contact = await visibleContactOrMissing(context, place, row.contact_id, 'contact', { erased: true });
      const out = invoiceOut(await pageLinks(deps, place), row, context);
      const rendered = await invoicePdf(context, place, row, out, contact.name);
      return { invoice: out, pages: rendered.pages, pdfBase64: rendered.bytes.toString('base64') };
    },
  });

  const send = payTool({
    name: 'payments.invoices.send',
    title: 'Send invoices',
    mcp: { core: true },
    description:
      "Use this to send invoices (ids from payments_invoices_list or payments_invoices_create) to their Contacts by email or SMS, with a link to pay. A send can't be undone and texts are charged to the Wallet; sending again resends the same invoice and link. With no channels nothing goes out: each draft is marked sent and answered with its link (payUrl), to hand over another way.",
    input: z.object({ ids: z.array(Id).min(1), channels: z.array(Channel).default([]) }),
    output: z.object({ invoices: z.array(z.object({ invoice: Invoice, results: z.array(SendResult) })) }),
    tables: ['payments.invoices'],
    actionClass: 'irreversible',
    undo: { none: 'A sent invoice cannot be unsent: void it instead, with payments.invoices.void.' },
    action: 'send',
    includes: [SEND_MESSAGE, SMS_ESTIMATE],
    spends: { estimate: (input, price) => textsEstimate(price, input.channels?.includes('sms') ? input.ids.length : 0, 'Texts through conversations.send') },
    sensitive: { kind: 'bulk-send', appliesTo: (input) => input.ids.length > 20 },
    examples: [{ ids: [EXAMPLE_ID], channels: ['email'] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const ids = [...new Set(input.ids)].sort();
      const found: { row: InvoiceRow; name: string; email: string | null; phone: string | null; takes: string | null }[] = [];
      const locked = await lockUnder(context, place, 'invoice', ids, async () => {
        const held: (InvoiceRow | null)[] = [];
        for (const id of ids) held.push(await invoiceRow(db, place, id, { lock: true }));
        return held;
      });
      for (const row of locked) {
        if (!row) throw notFound();
        const takes = row.payment_account_id === null && row.state !== 'void' ? ((await payableOnOrByHand(db, place, await salesAccountOf(context, place), 'ids'))?.id ?? null) : null;
        const contact = await visibleContactOrMissing(context, place, row.contact_id, 'contact');
        found.push({ row, name: contact.name, email: contact.email, phone: contact.phone, takes });
      }
      const out: { invoice: ReturnType<typeof invoiceOut>; results: { channel: 'email' | 'sms'; sent: boolean; reason: string | null }[] }[] = [];
      const links = await pageLinks(deps, place);
      if (input.channels.length === 0) {
        let marked = 0;
        for (const one of found) {
          if (one.row.state === 'void') throw invalid('ids', `Invoice ${one.row.number} is void, so it is not sent.`);
          const draft = one.row.state === 'draft';
          if (draft) marked++;
          out.push({ invoice: invoiceOut(links, draft ? await markSent(context, place, one.row, one.takes) : one.row, context), results: [] });
        }
        const answer = { invoices: input.ids.map((id) => out.find((o) => o.invoice.id === id)).filter((o) => o !== undefined) };
        return marked === 0 ? kept(context, answer) : answer;
      }
      await priceInvoiceTexts(context, place, links, found, input.channels);
      for (const one of found) out.push(await sendInvoice(context, place, links, one, input.channels));
      if (!out.some((o) => o.results.some((r) => r.sent))) {
        throw invalid('channels', `Nothing was sent: ${out.flatMap((o) => o.results.map((r) => (r.reason ?? '').replace(/^Not sent: /, ''))).join(' ')}`);
      }
      return { invoices: input.ids.map((id) => out.find((o) => o.invoice.id === id)).filter((o) => o !== undefined) };
    },
  });

  const pay = payTool({
    name: 'payments.invoices.pay',
    title: 'Pay an invoice',
    description:
      "Pays an invoice: the customer on its hosted page with the page's token and a card from the provider's hosted fields (or a bank debit), or staff charging the Contact's saved card. With no amount, everything due, or with a payment schedule the parts due by today (the next part when none is due yet); an amount then ends on a part or is everything left. A tip, where the invoice offers them, is charged on top. Paid by the payer on its page (a visitor with its token), a processing fee the Payment account passes on for the method they chose is charged on top too, on what is paid now before the tip (never more than 10% of it), as the page shows it for that method (confirmFee; one lower now is charged as it is now, one higher refused); the invoice never counts it as paid. Staff bear none, whatever route they take (the invoice id or the page's token, a saved card or a card typed in).",
    input: z.object({
      token: z.string().optional(),
      id: Id.optional(),
      amount: MoneyInput.optional(),
      tip: wholeNumber({ min: 0, max: 2 }).optional().describe("The payer's tip: the position, from 0, of one of the invoice's tip values. Added on top of the amount, never taxed."),
      method: MethodSchema.default('card'),
      card: z.string().optional(),
      paymentMethodId: Id.optional(),
      confirmFee: MoneyInput.optional().describe(
        "The processing fee the payer was shown on the page for the method they chose (payments.invoice-pages.get's processingFee, worked out on what is paid now), where the invoice's Payment account passes one on for that method: needed to pay on the page when there is one, and refused when that method's fee is now more (it went up since). A fee that went down or was switched off since is charged as it is now, the lower. Staff send none.",
      ),
    }),
    output: z.object({ invoice: Invoice, payment: Payment }),
    tables: ['payments.invoices', 'payments.payments'],
    actionClass: 'compensatable',
    action: 'create',
    includes: [SEND_MESSAGE],
    principals: STAFF_AND_VISITORS,
    visitor: { token: (input) => (input.token === undefined ? null : { kind: 'payments.invoice', value: input.token }) },
    spends: { estimate: (input) => ({ amountMicros: input.paymentMethodId ? (input.amount?.amountMicros ?? 0) : 0, currency: input.amount?.currency ?? 'USD', description: 'A charge on a saved card' }), named: () => true },
    sensitive: { kind: 'money-above-cap', appliesTo: (input) => input.paymentMethodId !== undefined && input.amount === undefined },
    examples: [{ token: 'pay-token', card: 'tok_fake_visa' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (input.paymentMethodId !== undefined && context.tenant.principal.kind === 'visitor') throw invalid('paymentMethodId', 'A saved card is charged by staff. Pay with a card in the payment form.');
      let row: InvoiceRow | null = null;
      if (input.token !== undefined) {
        const found = await one<{ id: string }>(db, 'SELECT id FROM payments.invoices WHERE sub_account_id = $1 AND account_id = $2 AND pay_token = $3 AND deleted_at IS NULL', [
          place.subAccountId,
          place.accountId,
          input.token,
        ]);
        if (found) row = await lockUnder(context, place, 'invoice', found.id, () => invoiceRow(db, place, found.id, { lock: true }));
      } else if (input.id !== undefined && input.paymentMethodId !== undefined && context.tenant.principal.kind !== 'visitor') {
        const id = input.id;
        row = await lockUnder(context, place, 'invoice', id, () => invoiceRow(db, place, id, { lock: true }));
        if (row) await visibleContactOrMissing(context, place, row.contact_id, 'contact');
      } else {
        throw invalid('token', "Pay with the invoice page's token, or as staff with the invoice id and a saved card.");
      }
      if (!row) throw notFound();
      const payment = await payInvoiceRow(context, deps, place, row, { ...input, onPage: input.token !== undefined && input.paymentMethodId === undefined && payerOnPage(context) });
      const after = await invoiceRow(db, place, row.id);
      if (!after) throw notFound();
      const out = { invoice: invoiceOut(await pageLinks(deps, place), after, context), payment: paymentOut(payment) };
      return context.activity.recorded ? out : kept(context, out);
    },
  });

  const invoicePage = payTool({
    name: 'payments.invoice-pages.get',
    visitor: { token: (input) => ({ kind: 'payments.invoice', value: input.token }) },
    title: "Open an invoice's pay page",
    description:
      "What a sent invoice's hosted page (its payUrl, by the token at its end) shows: who sends it, its number, lines, totals, what is paid and due and by when, and the payment provider's own card fields while something is due and its Payment account takes cards (the card is typed only there, then paid with payments.invoices.pay), and the manual payment methods switched on (cash, cheque, bank transfer) with the business's instructions for each (manualMethods): paying that way changes nothing here, and the invoice stays due until staff record the payment. A draft, an unknown token or another place's invoice is not found.",
    input: z.object({ token: z.string().min(1) }),
    output: z.object({
      business: z.string(),
      theme: CheckoutTheme,
      invoice: Invoice.pick({ number: true, name: true, status: true, currency: true, lines: true, subtotal: true, tax: true, total: true, amountPaid: true, amountDue: true, dueOn: true, discountTotal: true, tips: true, paymentSchedule: true, nextDueOn: true, terms: true, allowPartial: true }).extend({
        dueNow: Money,
        attachments: z.array(z.string()),
      }),
      fieldsUrl: z.string().nullable(),
      manualMethods: z.array(OfferedManualMethod),
      processingFee: ProcessingFeeShown,
    }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    principals: STAFF_AND_VISITORS,
    examples: [{ token: 'pay-token' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const found = await one<{ id: string }>(db, "SELECT id FROM payments.invoices WHERE sub_account_id = $1 AND account_id = $2 AND pay_token = $3 AND state <> 'draft' AND deleted_at IS NULL", [
        place.subAccountId,
        place.accountId,
        input.token,
      ]);
      const row = found ? await invoiceRow(db, place, found.id) : null;
      if (!row) throw notFound();
      const out = invoiceOut(await pageLinks(deps, place), row, context);
      let fieldsUrl: string | null = null;
      const account = out.amountDue.amountMicros > 0 && row.methods.includes('card') && row.payment_account_id ? await accountOf(db, context.tenant, row.payment_account_id) : null;
      if (account && canTakePayments(account)) {
        const provider = providerOf(deps, account.provider);
        const { setupId } = await provider.startCardSetup({ providerAccountId: account.provider_account_id, customer: row.contact_id, idempotencyKey: `invoice-page:${row.id}` });
        fieldsUrl = provider.cardFields({ providerAccountId: account.provider_account_id, setupId }).url;
      }
      const { number, name, status, currency, lines, subtotal, tax, total, amountPaid, amountDue, dueOn, discountTotal, tips, paymentSchedule, nextDueOn: nextDue, terms, allowPartial } = out;
      const dueNow = { amountMicros: row.state === 'void' ? 0 : row.payment_schedule ? partAmounts(row.payment_schedule, coveredOf(row), today(context)).now : dueOf(row), currency };
      const manualMethods = amountDue.amountMicros > 0 && row.state !== 'void' ? await offeredManualMethods(db, place) : [];
      const feeAccount = dueNow.amountMicros > 0 && row.payment_account_id ? (account ?? (await accountOf(db, context.tenant, row.payment_account_id))) : null;
      const processingFee = feeShown(feeAccount, dueNow.amountMicros, currency, row.methods);
      return {
        business: await businessName(db, place),
        theme: await checkoutTheme(db, place),
        invoice: { number, name, status, currency, lines, subtotal, tax, total, amountPaid, amountDue, dueOn, discountTotal, tips, paymentSchedule, nextDueOn: nextDue, terms, allowPartial, dueNow, attachments: out.attachments.map((a) => a.name) },
        fieldsUrl,
        manualMethods,
        processingFee,
      };
    },
  });

  const invoicePageView = payTool({
    name: 'payments.invoice-pages.view',
    visitor: { token: (input) => ({ kind: 'payments.invoice', value: input.token }) },
    title: "Count a view of an invoice's pay page",
    description:
      "The payer opened a sent invoice's hosted page (by the token at the end of its payUrl): raises payments.invoice.viewed for workflows, at most once a day for an invoice, and answers whether this view counted. Only the payer's own link counts; a voided invoice's view never counts, and a draft, an unknown token or another place's invoice is not found.",
    input: z.object({ token: z.string().min(1) }),
    output: z.object({ counted: z.boolean() }),
    tables: ['payments.invoices'],
    actionClass: 'irreversible',
    undo: { none: 'A view is kept as it happened.' },
    action: 'view',
    principals: ['visitor'],
    examples: [{ token: 'pay-token' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const found = await one<{ id: string; state: string }>(db, "SELECT id, state FROM payments.invoices WHERE sub_account_id = $1 AND account_id = $2 AND pay_token = $3 AND state <> 'draft' AND deleted_at IS NULL", [
        place.subAccountId,
        place.accountId,
        input.token,
      ]);
      if (!found) throw notFound();
      if (found.state === 'void') return kept(context, { counted: false });
      const now = new Date(context.now()).toISOString();
      const marked = await one<{ id: string }>(
        db,
        `UPDATE payments.invoices SET last_viewed_event_at = $4::timestamptz
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND state <> 'void' AND (last_viewed_event_at IS NULL OR last_viewed_event_at <= $4::timestamptz - interval '24 hours')
          RETURNING id`,
        [place.subAccountId, place.accountId, found.id, now],
      );
      if (!marked) return kept(context, { counted: false });
      const value = await snap(db, 'invoice', place, found.id);
      if (value) await invoiceEvent(context, place, 'payments.invoice.viewed', found.id, value.value);
      return { counted: true };
    },
  });

  const remind = payTool({
    name: 'payments.invoices.remind',
    title: 'Send an invoice reminder now',
    description:
      "Sends the Contact a reminder of a sent invoice that still has something due, now, by email unless channels are named, with its link to pay (the consent check runs as it goes). It leaves the reminders the payment settings plan as they are. A draft, void or paid invoice is refused. A send can't be undone, and texts are charged to the Wallet.",
    input: z.object({ id: Id, channels: z.array(Channel).min(1).default(['email']) }),
    output: z.object({ invoice: Invoice, results: z.array(SendResult) }),
    tables: ['payments.invoices'],
    actionClass: 'irreversible',
    undo: { none: 'A reminder that went cannot be taken back.' },
    action: 'send',
    includes: [SEND_MESSAGE, SMS_ESTIMATE],
    spends: { estimate: (input, price) => textsEstimate(price, input.channels?.includes('sms') ? 1 : 0, 'A text through conversations.send') },
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await lockUnder(context, place, 'invoice', input.id, () => invoiceRow(db, place, input.id, { lock: true }));
      if (!row) throw notFound();
      const contact = await visibleContactOrMissing(context, place, row.contact_id, 'contact');
      if (row.state === 'draft') throw invalid('id', `Invoice ${row.number} has not been sent yet: send it with payments.invoices.send.`);
      if (row.state === 'void') throw invalid('id', `Invoice ${row.number} is void, so there is nothing to remind of.`);
      if (dueOf(row) === 0) throw invalid('id', `Invoice ${row.number} has nothing due${num(row.processing_micros) > 0 ? ': its payment is on its way' : ''}.`);
      const links = await pageLinks(deps, place);
      await priceInvoiceTexts(context, place, links, [{ row, phone: contact.phone }], input.channels, 'now');
      const sent = await sendInvoice(context, place, links, { row, name: contact.name, email: contact.email, phone: contact.phone, takes: null }, input.channels, 'now');
      if (!sent.results.some((r) => r.sent)) throw invalid('channels', `Nothing was sent: ${sent.results.map((r) => (r.reason ?? '').replace(/^Not sent: /, '')).join(' ')}`);
      return sent;
    },
  });

  async function attachable(context: ToolContext, place: Place, id: string): Promise<InvoiceRow> {
    const row = await lockUnder(context, place, 'invoice', id, () => invoiceRow(dbOf(context), place, id, { lock: true }));
    if (!row || row.kind === 'payment-link') throw notFound();
    await visibleContactOrMissing(context, place, row.contact_id, 'contact');
    if (row.state === 'void') throw invalid('id', `Invoice ${row.number} is void.`);
    return row;
  }

  async function setAttachments(context: ToolContext, place: Place, row: InvoiceRow, attachments: InvoiceRow['attachments']) {
    await changeDraft(context, 'invoice', place, row.id, { attachments: JSON.stringify(attachments) });
    const after = await invoiceRow(dbOf(context), place, row.id);
    if (!after) throw notFound();
    return invoiceOut(await pageLinks(deps, place), after, context);
  }

  const attachmentAdd = payTool({
    name: 'payments.invoices.attachments.add',
    title: 'Attach a file to an invoice',
    description: `Attaches a file (at most ${ATTACHMENT_BYTES / 1024 / 1024} MB, at most ${MOST_ATTACHMENTS} to an invoice) to an invoice that is not void, and answers the invoice with its attachments. records.files.link opens one by its fileId.`,
    input: z.object({ id: Id, name: z.string().trim().min(1).max(255), contentType: z.string().trim().min(1).max(200), contentBase64: z.string().min(1) }),
    output: Invoice,
    tables: ['payments.invoices', 'owned_files'],
    actionClass: 'reversible',
    action: 'edit',
    examples: [{ id: EXAMPLE_ID, name: 'scope-of-work.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0xLjQK' }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await attachable(context, place, input.id);
      if (!deps.files) throw invalid('id', 'This install keeps no files, so nothing can be attached.');
      if ((row.attachments ?? []).length >= MOST_ATTACHMENTS) throw invalid('id', `An invoice carries at most ${MOST_ATTACHMENTS} files.`);
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input.contentBase64)) throw invalid('contentBase64', 'That is not base64.');
      const content = Buffer.from(input.contentBase64, 'base64');
      if (content.length === 0) throw invalid('contentBase64', 'The file is empty.');
      if (content.length > ATTACHMENT_BYTES) throw invalid('contentBase64', `A file may hold at most ${ATTACHMENT_BYTES / 1024 / 1024} MB.`);
      const by = context.tenant.principal;
      const file = await addOwnedFile(dbOf(context), place, deps.files, { ownerKind: INVOICE_FILES, ownerId: row.id, name: input.name, contentType: input.contentType, content, createdBy: { kind: by.kind, id: by.id } });
      return setAttachments(context, place, row, [...(row.attachments ?? []), { fileId: file.id, name: input.name, contentType: input.contentType, size: content.length }]);
    },
  });

  const attachmentRemove = payTool({
    name: 'payments.invoices.attachments.remove',
    title: 'Take a file off an invoice',
    description: 'Takes one attached file off an invoice, by its fileId, and answers the invoice with the attachments left.',
    input: z.object({ id: Id, fileId: Id }),
    output: Invoice,
    tables: ['payments.invoices'],
    actionClass: 'reversible',
    action: 'edit',
    examples: [{ id: EXAMPLE_ID, fileId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await attachable(context, place, input.id);
      const left = (row.attachments ?? []).filter((a) => a.fileId !== input.fileId);
      if (left.length === (row.attachments ?? []).length) throw invalid('fileId', 'That file is not attached to this invoice.');
      return setAttachments(context, place, row, left);
    },
  });

  const recordPayment = payTool({
    name: 'payments.invoices.record-payment',
    title: 'Record a payment by hand',
    description:
      'Records cash, a cheque, a bank transfer or another payment taken outside the provider against an invoice, in full or in part, with the day it was paid (paidOn, today when left out, never a day to come) and an optional note. The Contact gets a receipt, as for a card payment. To correct it, refund the payment (payments.refunds.create), which asks no provider.',
    input: z.object({ id: Id, amount: MoneyInput, method: z.enum(['cash', 'check', 'bank-transfer', 'other']), paidOn: LocalDate.optional(), note: z.string().optional() }),
    output: z.object({ invoice: Invoice, payment: Payment }),
    tables: ['payments.invoices', 'payments.payments'],
    actionClass: 'compensatable',
    action: 'edit',
    includes: [SEND_MESSAGE],
    examples: [{ id: EXAMPLE_ID, amount: usd(49), method: 'cash' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await lockUnder(context, place, 'invoice', input.id, () => invoiceRow(db, place, input.id, { lock: true }));
      if (!row) throw notFound();
      await visibleContactOrMissing(context, place, row.contact_id, 'contact');
      if (row.state === 'void') throw invalid('id', `Invoice ${row.number} is void.`);
      if (input.amount.currency !== row.currency) throw invalid('amount', `This invoice is in ${row.currency}.`);
      if (input.amount.amountMicros <= 0 || !isWholeMinor(input.amount.amountMicros, row.currency)) throw invalid('amount', 'Record a positive amount in whole minor units, such as cents.');
      const due = dueOf(row);
      if (input.amount.amountMicros > due) throw invalid('amount', `That is more than is due: ${format(due, row.currency)}.`);
      const now = today(context);
      if (input.paidOn !== undefined && input.paidOn > now) throw invalid('paidOn', `A payment recorded by hand was paid already: ${input.paidOn} is after today (${now}).`);
      const payment = await record(context, {
        ...(input.paidOn === undefined || input.paidOn === now ? {} : { paidAt: new Date(`${input.paidOn}T12:00:00Z`) }),
        place,
        providerPaymentId: null,
        paymentAccountId: null,
        amountMicros: input.amount.amountMicros,
        currency: row.currency,
        method: input.method,
        status: 'succeeded',
        contactId: row.contact_id,
        invoiceId: row.id,
        orderId: null,
        subscriptionId: null,
        checkoutId: null,
        note: input.note ?? null,
      });
      if (row.state === 'draft') {
        const before = await snap(db, 'invoice', place, row.id);
        await db.query("UPDATE payments.invoices SET state = 'sent', version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [place.subAccountId, place.accountId, row.id]);
        await logRow(context, 'invoice', place, row.id, before);
      }
      await applyToInvoice(context, place, row.id, { paid: input.amount.amountMicros });
      await receipt(context, db, place, { kind: 'payment', id: payment.id }, row.contact_id, `invoice ${row.number}`, input.amount.amountMicros, row.currency);
      const after = await invoiceRow(db, place, row.id);
      if (!after) throw notFound();
      return { invoice: invoiceOut(await pageLinks(deps, place), after, context), payment: paymentOut(payment) };
    },
  });

  const voidTool = payTool({
    name: 'payments.invoices.void',
    title: 'Void an invoice',
    description: 'Voids an invoice nothing has been paid on: it keeps its number and can no longer be paid. A paid or part-paid invoice is refunded instead. A void cannot be undone.',
    input: z.object({ id: Id }),
    output: Invoice,
    tables: ['payments.invoices'],
    actionClass: 'compensatable',
    action: 'delete',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await lockUnder(context, place, 'invoice', input.id, () => invoiceRow(db, place, input.id, { lock: true }));
      if (!row) throw notFound();
      await visibleContactOrMissing(context, place, row.contact_id, 'contact');
      if (row.state === 'void') return kept(context, invoiceOut(await pageLinks(deps, place), row, context));
      if (num(row.paid_micros) > 0 || num(row.processing_micros) > 0) {
        throw invalid('id', `Invoice ${row.number} is ${invoiceStatus(row, context) === 'paid' ? 'paid' : 'partly paid'}, so it cannot be voided: refund the payment instead with payments.refunds.create.`);
      }
      const before = await snap(db, 'invoice', place, row.id);
      await db.query("UPDATE payments.invoices SET state = 'void', voided_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [
        place.subAccountId,
        place.accountId,
        row.id,
      ]);
      const voided = await logRow(context, 'invoice', place, row.id, before);
      await invoiceEvent(context, place, 'payments.invoice.voided', row.id, voided.value);
      const after = await invoiceRow(db, place, row.id);
      if (!after) throw notFound();
      return invoiceOut(await pageLinks(deps, place), after, context);
    },
  });

  const scheduleCreate = payTool({
    name: 'payments.invoices.schedules.create',
    title: 'Schedule recurring invoices',
    description:
      "Plans an invoice every week, month or year from a start date in a time zone, a number of times or until an end date. A day past a short month's end is that month's last day. With a saved card the Contact agreed to, each invoice is charged when issued.",
    input: z.object({
      contactId: Id,
      lines: z.array(LineInput).min(1),
      interval: z.enum(['week', 'month', 'year']),
      every: wholeNumber({ min: 1 }).default(1),
      startsOn: LocalDate,
      timeZone: TimeZone,
      count: wholeNumber({ min: 1 }).optional(),
      endsOn: LocalDate.optional(),
      channels: z.array(Channel).min(1).default(['email']),
      paymentMethodId: Id.optional(),
      name: ScheduleName.optional(),
    }),
    output: InvoiceSchedule,
    tables: ['payments.schedules'],
    actionClass: 'reversible',
    action: 'create',
    examples: [{ contactId: EXAMPLE_ID, lines: [{ description: 'Retainer', unitAmount: usd(100), quantity: 1 }], interval: 'month', startsOn: '2026-12-01', timeZone: 'America/New_York' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      await takeReferenced(context, place, [input.contactId]);
      await visibleContactOrMissing(context, place, input.contactId, 'contact');
      if (input.endsOn && input.endsOn < input.startsOn) throw invalid('endsOn', `The schedule would end (${input.endsOn}) before it starts (${input.startsOn}).`);
      checkPlan(input.startsOn, input.interval, input.every, input.count ?? null, input.endsOn ?? null);
      const priced = await priceLines(db, place, input.lines, await buyerOf(context, place, input.contactId), await taxBook(db, place, { deps }));
      if (input.paymentMethodId) await agreedCard(context, place, input.contactId, input.paymentMethodId);
      const id = uuidv7();
      await db.query(
        `INSERT INTO payments.schedules (sub_account_id, account_id, id, contact_id, interval, every, starts_on, time_zone, count, ends_on, lines, channels, payment_method_id, name, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, clock_timestamp())`,
        [
          place.subAccountId,
          place.accountId,
          id,
          input.contactId,
          input.interval,
          input.every,
          input.startsOn,
          input.timeZone,
          input.count ?? null,
          input.endsOn ?? null,
          JSON.stringify(withLineCurrency(input.lines, priced.currency)),
          eachOnce(input.channels),
          input.paymentMethodId ?? null,
          input.name ?? null,
        ],
      );
      await logRow(context, 'invoice-schedule', place, id, null);
      const made = await scheduleRow(context, place, id);
      await keepIssue(context, made);
      return scheduleOut(made);
    },
  });

  const scheduleUpdate = payTool({
    name: 'payments.invoices.schedules.update',
    title: 'Change a recurring schedule',
    description:
      'Changes the name, the lines, the channels its invoices go out on, the number of invoices, the end date or the saved card of a schedule; and, while it has issued no invoice yet, how often it issues (interval, every) and its start date. Invoices already issued stay as they are.',
    input: z.object({
      id: Id,
      name: ScheduleName.nullable().optional(),
      lines: z.array(LineInput).min(1).optional(),
      channels: z.array(Channel).min(1).optional(),
      interval: z.enum(['week', 'month', 'year']).optional(),
      every: wholeNumber({ min: 1 }).optional(),
      startsOn: LocalDate.optional(),
      count: wholeNumber({ min: 1 }).nullable().optional(),
      endsOn: LocalDate.nullable().optional(),
      paymentMethodId: Id.nullable().optional(),
    }),
    output: InvoiceSchedule,
    tables: ['payments.schedules'],
    actionClass: 'reversible',
    action: 'edit',
    examples: [{ id: EXAMPLE_ID, count: 6 }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await lockUnder(context, place, 'invoice-schedule', input.id, () => scheduleRow(context, place, input.id, { lock: true }));
      await visibleContactOrMissing(context, place, row.contact_id, 'contact');
      const priced = input.lines ? await priceLines(db, place, input.lines, await buyerOf(context, place, row.contact_id), await taxBook(db, place, { deps })) : null;
      if (input.paymentMethodId) await agreedCard(context, place, row.contact_id, input.paymentMethodId);
      const lines = input.lines && priced ? withLineCurrency(input.lines, priced.currency) : row.lines;
      const name = input.name === undefined ? row.name : input.name;
      const channels = input.channels === undefined ? row.channels : eachOnce(input.channels);
      const interval = input.interval ?? row.interval;
      const every = input.every ?? row.every;
      const startsOn = input.startsOn ?? day(row.starts_on);
      const count = input.count === undefined ? row.count : input.count;
      const endsOn = input.endsOn === undefined ? (row.ends_on === null ? null : day(row.ends_on)) : input.endsOn;
      const card = input.paymentMethodId === undefined ? row.payment_method_id : input.paymentMethodId;
      const replanned = interval !== row.interval || every !== row.every || startsOn !== day(row.starts_on);
      if (replanned && row.issued_invoice_ids.length > 0) {
        throw invalid(input.startsOn !== undefined && startsOn !== day(row.starts_on) ? 'startsOn' : input.interval !== undefined && interval !== row.interval ? 'interval' : 'every', 'This schedule has issued an invoice already, so how often it issues and its start date stay: end it (endsOn) and schedule a new one instead.');
      }
      if (endsOn !== null && endsOn < startsOn) throw invalid('endsOn', 'The schedule would end before it starts.');
      checkPlan(startsOn, interval, every, count, endsOn);
      if (sameValue(lines, row.lines) && name === row.name && sameValue(channels, row.channels) && !replanned && count === row.count && endsOn === (row.ends_on === null ? null : day(row.ends_on)) && card === row.payment_method_id) {
        return kept(context, scheduleOut(row));
      }
      const before = await snap(db, 'invoice-schedule', place, row.id);
      await db.query(
        `UPDATE payments.schedules SET lines = $4, count = $5, ends_on = $6, payment_method_id = $7, name = $8, channels = $9, interval = $10, every = $11, starts_on = $12, version = version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, row.id, JSON.stringify(lines), count, endsOn, card, name, channels, interval, every, startsOn],
      );
      await logRow(context, 'invoice-schedule', place, row.id, before);
      const changed = await scheduleRow(context, place, row.id);
      await keepIssue(context, changed);
      return scheduleOut(changed);
    },
  });


  const dunning = payTool({
    name: DUNNING_TOOL,
    title: 'Remind about an unpaid invoice',
    description:
      "For the engine's timers only: on the days the payment settings name around an unpaid invoice's due date, emails the Contact a reminder with its payment link (the consent check runs as it goes), and once its late fee is due adds the fee as its own line, once. Nothing goes once the invoice is paid or void.",
    input: DueEvent,
    output: z.object({ reminded: z.boolean(), feeAdded: z.boolean() }),
    tables: ['payments.invoices'],
    actionClass: 'irreversible',
    undo: { none: 'A reminder that went cannot be taken back; a late fee is a line of the invoice, removed by voiding and issuing it again.' },
    action: 'send',
    principals: ['system'],
    platformCalls: [SEND_MESSAGE],
    examples: [{ eventId: EXAMPLE_ID, type: DUNNING_EVENT, recordKind: 'invoice', recordId: EXAMPLE_ID, data: { invoiceId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const id = typeof input.data['invoiceId'] === 'string' ? input.data['invoiceId'] : null;
      const { due: isDue, row } = await dueUnder(context, place, input.eventId, 'invoice', id, (iid) => invoiceRow(db, place, iid, { lock: true }));
      if (!isDue || row === null) return kept(context, { reminded: false, feeAdded: false });
      const settings = await settingsOf(db, place);
      const now = context.now();
      const plans = dunningOf(row, settings, now);
      let reminded = false;
      let feeAdded = false;
      let current = row;
      const feeLines: StoredLine[] = [];
      const parts = row.payment_schedule ? row.payment_schedule.map((p) => ({ ...p })) : null;
      for (const plan of plans) {
        if (plan.fee === null) continue;
        const amount = plan.fee.amountMicros;
        feeLines.push({ id: uuidv7(), kind: 'late-fee', productId: null, priceId: null, variantId: null, description: 'Late fee', quantity: 1, unitMicros: amount, discountMicros: null, taxRateBps: 0, taxMicros: 0, totalMicros: amount, optional: false, feeNo: plan.fee.feeNo, ...(plan.unit.partId === null ? {} : { partId: plan.unit.partId }) });
        const part = parts?.find((p) => p.id === plan.unit.partId);
        if (part) part.feeMicros += amount;
      }
      if (feeLines.length > 0) {
        const amount = feeLines.reduce((sum, l) => sum + l.totalMicros, 0);
        const before = await snap(db, 'invoice', place, row.id);
        await db.query(
          'UPDATE payments.invoices SET lines = lines || $4::jsonb, subtotal_micros = subtotal_micros + $5, total_micros = total_micros + $5, payment_schedule = $6::jsonb, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
          [place.subAccountId, place.accountId, row.id, JSON.stringify(feeLines), amount, jsonOrNull(parts)],
        );
        await logRow(context, 'invoice', place, row.id, before);
        feeAdded = true;
        current = (await invoiceRow(db, place, row.id, { lock: true })) ?? row;
      }
      const due = plans.map((p) => ({ unit: p.unit, days: p.reminders.filter((d) => dayFrom(p.unit.dueOn, d) <= now) })).filter((p) => p.days.length > 0);
      const first = due[0];
      if (first !== undefined) {
        const contact = await contactInfo(db, place, current.contact_id);
        const links = await pageLinks(deps, place);
        const latest = first.days[first.days.length - 1] ?? 0;
        const { results } = await sendInvoice(context, place, links, { row: current, name: contact?.name ?? '', email: contact?.email ?? null, phone: contact?.phone ?? null, takes: null }, ['email'], first.unit.partId === null ? String(latest) : `${first.unit.partId}:${latest}`);
        reminded = results.some((r) => r.sent);
        for (const one of due) {
          if (one.unit.partId === null) await db.query('SELECT payments.invoice_reminded($1, $2::int[])', [row.id, one.days]);
          else await db.query('SELECT payments.invoice_part_reminded($1, $2, $3::int[])', [row.id, one.unit.partId, one.days]);
        }
      }
      const after = await invoiceRow(db, place, row.id);
      const toTell = Array.isArray(input.data['overdue']) ? new Set(input.data['overdue'].filter((k): k is string => typeof k === 'string')) : new Set<string>();
      const overdue = after === null ? [] : plans.filter((p) => toTell.has(overdueKey(p.unit)) && overdueAt(p.unit.dueOn) <= now);
      const owedNow = new Map((after === null ? [] : unitsOf(after)).map((u) => [u.partId, u.remaining]));
      for (const p of overdue) {
        if (after) await invoiceEvent(context, place, 'payments.invoice.overdue', row.id, after as unknown as Record<string, unknown>, { partId: p.unit.partId, dueOn: p.unit.dueOn, amountOverdue: owedNow.get(p.unit.partId) ?? p.unit.remaining });
      }
      if (after) await keepDunning(context, place, after);
      return reminded || feeAdded || overdue.length > 0 ? { reminded, feeAdded } : kept(context, { reminded, feeAdded });
    },
  });

  const scheduleIssue = payTool({
    name: ISSUE_TOOL,
    title: 'Issue a scheduled invoice',
    description:
      "For the engine's timers only: on a recurring schedule's issue date, makes its invoice from the schedule's lines as they are now and sends it on its channels with its payment link; with a saved card the Contact agreed to, charges it at once and sends the receipt, or, when the card is declined, leaves it sent to pay by its link and shows the failed payment in Needs attention.",
    input: DueEvent,
    output: z.object({ outcome: z.enum(['issued', 'waiting', 'ended']), invoiceId: Id.nullable() }),
    tables: ['payments.schedules', 'payments.invoices', 'payments.sequences', 'payments.payments'],
    actionClass: 'compensatable',
    action: 'create',
    principals: ['system'],
    platformCalls: [SEND_MESSAGE],
    examples: [{ eventId: EXAMPLE_ID, type: ISSUE_EVENT, recordKind: 'invoice-schedule', recordId: EXAMPLE_ID, data: { scheduleId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const id = typeof input.data['scheduleId'] === 'string' ? input.data['scheduleId'] : null;
      const { due: isDue, row } = await dueUnder(context, place, input.eventId, 'invoice-schedule', id, (sid) => scheduleRow(context, place, sid, { lock: true }).catch(() => null));
      if (!isDue) return kept(context, { outcome: 'waiting' as const, invoiceId: null });
      const due = row === null ? null : nextIssue(row);
      if (row === null || due === null) return kept(context, { outcome: 'ended' as const, invoiceId: null });
      if (instantAt(due as Parameters<typeof instantAt>[0], '00:00', row.time_zone) > context.now()) {
        await keepIssue(context, row);
        return kept(context, { outcome: 'waiting' as const, invoiceId: null });
      }
      const settings = await settingsOf(db, place);
      const account = await salesAccountOf(context, place);
      const priced = await priceLines(db, place, await soldLines(db, place, row.lines), await buyerOf(context, place, row.contact_id), await taxBook(db, place, { settings, deps, paymentAccountId: account?.id ?? null }));
      const made = await insertInvoice(context, place, {
        contactId: row.contact_id,
        priced,
        issuedOn: due,
        dueOn: addDays(due, dueDaysOf(settings)),
        allowPartial: false,
        methods: settings.methods.invoices,
        account,
        kind: 'invoice',
        companyId: null,
        opportunityId: null,
        terms: null,
      });
      const contact = await contactInfo(db, place, row.contact_id);
      const links = await pageLinks(deps, place);
      const channels = row.channels.filter((c): c is 'email' | 'sms' => c === 'email' || c === 'sms');
      await sendInvoice(context, place, links, { row: made, name: contact?.name ?? '', email: contact?.email ?? null, phone: contact?.phone ?? null, takes: null }, channels);
      if (row.payment_method_id !== null) await chargeIssued(context, place, made.id, row.payment_method_id);
      const before = await snap(db, 'invoice-schedule', place, row.id);
      await db.query('UPDATE payments.schedules SET issued_invoice_ids = array_append(issued_invoice_ids, $4::uuid), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        row.id,
        made.id,
      ]);
      await logRow(context, 'invoice-schedule', place, row.id, before);
      await keepIssue(context, await scheduleRow(context, place, row.id));
      return { outcome: 'issued' as const, invoiceId: made.id };
    },
  });

  async function chargeIssued(context: ToolContext, place: Place, invoiceId: string, cardId: string): Promise<void> {
    const db = dbOf(context);
    const row = await invoiceRow(db, place, invoiceId, { lock: true });
    const card = await one<CardRow>(db, 'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, cardId]);
    if (!row || row.state === 'void' || dueOf(row) === 0) return;
    const account = row.payment_account_id ? await accountOf(db, context.tenant, row.payment_account_id) : null;
    let reason: string;
    if (!card || card.removed_at !== null || card.contact_id !== row.contact_id) reason = 'The saved card for automatic payment was removed.';
    else if (!account || !canTakePayments(account) || card.payment_account_id !== account.id) reason = "The saved card is not on the Payment account this invoice is paid on.";
    else {
      try {
        const amount = dueOf(row);
        const payment = await charge(context, deps, {
          place,
          account,
          amountMicros: amount,
          currency: row.currency,
          method: 'card',
          savedToken: card.provider_token,
          contactId: row.contact_id,
          customer: row.contact_id,
          description: `Invoice ${row.number}`,
          invoiceId: row.id,
          path: 'paymentMethodId',
          key: 'scheduled',
        });
        if (payment.again === true) return;
        await applyToInvoice(context, place, row.id, payment.status === 'succeeded' ? { paid: amount } : { processing: amount });
        if (payment.status === 'succeeded') await receipt(context, db, place, { kind: 'payment', id: payment.id }, row.contact_id, `invoice ${row.number}`, amount, row.currency);
        return;
      } catch (error) {
        if (!(error instanceof ToolError) || error.body.code !== 'invalid_input') throw error;
        reason = error.body.message;
      }
    }
    context.activity.event({
      type: 'payments.invoice.payment-failed',
      schemaVersion: 1,
      recordKind: 'invoice',
      recordId: row.id,
      data: {
        invoiceId: row.id,
        contactId: row.contact_id,
        attention: {
          key: `invoice-autopay:${row.id}`,
          kind: 'payment-failed',
          title: `Automatic payment of invoice ${row.number} failed`,
          detail: `${reason} The invoice was sent with its link, so the Contact can pay it there.`,
          about: { kind: 'invoice', id: row.id },
          fix: { label: 'Charge a saved card', tool: 'payments.invoices.pay', input: { id: row.id }, url: null },
          deadline: null,
          right: { module: 'payments', action: 'create' },
        },
      },
    });
  }

  const linkSend = payTool({
    name: 'payments.payment-link.send',
    title: 'Text a payment link',
    description:
      'Texts a Contact a link to pay, through conversations.send, with an invoice made behind it: catalogue items at their prices, or an amount. A Contact with no phone gets nothing and no invoice is made.',
    input: z.object({
      contactId: Id,
      items: z.array(z.object({ priceId: Id, quantity: wholeNumber({ min: 1 }).default(1) })).optional(),
      amount: MoneyInput.optional(),
      description: z.string().optional(),
    }),
    output: z.object({ invoice: Invoice, sent: z.boolean(), reason: z.string().nullable() }),
    tables: ['payments.invoices', 'payments.sequences'],
    actionClass: 'irreversible',
    action: 'send',
    includes: [SEND_MESSAGE, SMS_ESTIMATE],
    principals: [...STAFF, 'live-ai-agent'],
    spends: { estimate: (_input, price) => textsEstimate(price, 1, 'A text through conversations.send') },
    examples: [{ contactId: EXAMPLE_ID, amount: usd(10) }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (context.tenant.principal.kind === 'live-ai-agent' && input.amount !== undefined) {
        throw new ToolError({ code: 'forbidden', message: 'A Live AI agent texts links only for catalogue items at their catalogue prices.' });
      }
      await takeReferenced(context, place, [input.contactId]);
      const contact = await visibleContactOrMissing(context, place, input.contactId, 'contact');
      if (!contact.phone) throw invalid('contactId', `${contact.name || 'The Contact'} has no phone, so no link can be texted. Nothing was sent and no invoice was made.`);
      const lines: z.output<typeof LineInput>[] = input.items?.length
        ? input.items.map((i) => ({ priceId: i.priceId, quantity: i.quantity }))
        : input.amount
          ? [{ description: input.description ?? 'Payment', unitAmount: input.amount, quantity: 1 }]
          : [];
      if (lines.length === 0) throw invalid('items', 'Give catalogue items or an amount.');
      const settings = await settingsOf(db, place);
      const account = await salesAccountOf(context, place);
      const priced = await priceLines(db, place, lines, await buyerOf(context, place, contact.id), await taxBook(db, place, { settings, deps, paymentAccountId: account?.id ?? null }));
      const issuedOn = today(context);
      const row = await insertInvoice(context, place, {
        contactId: contact.id,
        priced,
        issuedOn,
        dueOn: addDays(issuedOn, dueDaysOf(settings)),
        allowPartial: false,
        methods: settings.methods.links.filter((m) => methodsOf(deps, account).includes(m)),
        account,
        kind: 'payment-link',
      });
      const message = invoiceMessage(await pageLinks(deps, place), row, context, await businessName(db, place));
      await priceTexts(context, [{ contactId: contact.id, to: contact.phone, body: message.body }]);
      const sent = await sendToContact(context, { contactId: contact.id, channel: 'sms', to: contact.phone, ...message, key: 'link' });
      if (sent.sent) {
        const before = await snap(db, 'invoice', place, row.id);
        await db.query(
          "UPDATE payments.invoices SET state = 'sent', sent_at = clock_timestamp(), last_sent_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3",
          [place.subAccountId, place.accountId, row.id],
        );
        await logRow(context, 'invoice', place, row.id, before);
      }
      const after = await invoiceRow(db, place, row.id);
      if (!after) throw notFound();
      return { invoice: invoiceOut(await pageLinks(deps, place), after, context), ...sent };
    },
  });

  return [create, update, duplicate, pdf, send, remind, pay, invoicePage, invoicePageView, attachmentAdd, attachmentRemove, recordPayment, voidTool, scheduleCreate, scheduleUpdate, scheduleIssue, dunning, linkSend];
}

async function soldLines(db: ReturnType<typeof dbOf>, place: Place, lines: readonly z.output<typeof LineGiven>[]): Promise<z.output<typeof LineInput>[]> {
  const out: z.output<typeof LineInput>[] = [];
  for (const line of lines) {
    const price = line.priceId === undefined ? null : await sellingPrice(db, place, line.priceId);
    if (line.priceId === undefined || (price !== null && price.product_trashed === null)) {
      out.push(line);
      continue;
    }
    const sold = await one<{ amount_micros: string; currency: string; name: string | null }>(
      db,
      `SELECT p.amount_micros, p.currency, pr.name FROM payments.prices p
         LEFT JOIN payments.products pr ON pr.sub_account_id = p.sub_account_id AND pr.account_id = p.account_id AND pr.id = p.product_id
        WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = $3`,
      [place.subAccountId, place.accountId, line.priceId],
    );
    if (!sold) throw invalid('lines', 'A line of this schedule names a price that never was in the catalogue.');
    out.push({
      description: line.description ?? sold.name ?? 'Item',
      quantity: line.quantity,
      unitAmount: line.unitAmount ?? { amountMicros: num(sold.amount_micros), currency: sold.currency },
      ...(line.optional ? { optional: true } : {}),
    });
  }
  return out;
}

async function keptLines(db: ReturnType<typeof dbOf>, place: Place, row: Pick<InvoiceRow, 'lines' | 'currency'>): Promise<(z.output<typeof LineInput> & { id: string })[]> {
  const rates = new Set((await taxRates(db, place)).map((r) => r.id));
  const out: (z.output<typeof LineInput> & { id: string })[] = [];
  for (const line of inputsOf(row.lines, row.currency)) {
    const price = line.priceId === undefined ? null : await sellingPrice(db, place, line.priceId);
    const sells = line.priceId !== undefined && price !== null && price.product_trashed === null && price.currency === row.currency;
    const variant =
      sells && price !== null && line.variantId !== undefined
        ? await one<VariantRow>(db, 'SELECT * FROM payments.variants WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND product_id = $4 AND deleted_at IS NULL', [place.subAccountId, place.accountId, line.variantId, price.product_id])
        : null;
    out.push({
      id: line.id,
      unitAmount: line.unitAmount,
      description: line.description,
      quantity: line.quantity,
      ...(line.optional ? { optional: true } : {}),
      ...(sells && line.priceId !== undefined ? { priceId: line.priceId } : {}),
      ...(variant && line.variantId !== undefined ? { variantId: line.variantId } : {}),
      ...(line.taxRateId !== undefined && rates.has(line.taxRateId) ? { taxRateId: line.taxRateId } : {}),
    });
  }
  return out;
}

function dueDate(parts: readonly StoredPart[] | null, named: string | undefined, otherwise: string): string {
  const last = parts?.[parts.length - 1]?.dueOn;
  if (last === undefined) return otherwise;
  if (named !== undefined && named !== last) throw invalid('dueOn', `With a payment schedule the invoice is due when its last part is (${last}): leave dueOn out, or give that date.`);
  return last;
}

function salesAccountOf(context: ToolContext, place: Place): Promise<AccountRow | null> {
  return salesAccount(dbOf(context), place);
}

export async function visibleContactOrMissing(
  context: ToolContext,
  place: Place,
  id: string,
  kind: 'contact' | 'company' | 'opportunity',
  options: { erased?: boolean } = {},
): Promise<{ id: string; name: string; email: string | null; phone: string | null; city: string | null }> {
  if (context.tenant.principal.kind === 'visitor') throw notFound();
  try {
    const record = await visibleRecord(context, place, id);
    if (record.kind !== kind) throw notFound();
  } catch (error) {
    if (!options.erased) throw error;
    const there = (await findRecords(dbOf(context), place, [id])).get(id);
    if (there && (there.deletedAt === null || !canSee(context, there))) throw error;
    return { id, name: '', email: null, phone: null, city: null };
  }
  const info = kind === 'contact' ? await contactInfo(dbOf(context), place, id) : null;
  return info ?? { id, name: '', email: null, phone: null, city: null };
}

async function agreedCard(context: ToolContext, place: Place, contactId: string, cardId: string): Promise<CardRow> {
  const card = await one<CardRow>(dbOf(context), 'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [
    place.subAccountId,
    place.accountId,
    cardId,
  ]);
  if (!card || card.removed_at !== null || card.contact_id !== contactId || card.agreement_text.trim() === '') {
    throw invalid('paymentMethodId', "There is no agreement to automatic payment: that is not one of this Contact's saved cards.");
  }
  return card;
}

export interface ScheduleRow {
  id: string;
  name: string | null;
  contact_id: string;
  interval: 'week' | 'month' | 'year';
  every: number;
  starts_on: Date | string;
  time_zone: string;
  count: number | null;
  ends_on: Date | string | null;
  lines: z.output<typeof LineGiven>[];
  channels: string[];
  payment_method_id: string | null;
  issued_invoice_ids: string[];
}

async function scheduleRow(context: ToolContext, place: Place, id: string, options: { lock?: boolean } = {}): Promise<ScheduleRow> {
  const row = await one<ScheduleRow>(
    dbOf(context),
    `SELECT * FROM payments.schedules WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL${options.lock ? ' FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
  if (!row) throw notFound();
  return row;
}

export function issueDates(startsOn: string, interval: 'week' | 'month' | 'year', every: number, count: number | null, endsOn: string | null): string[] {
  const [y, m, d] = startsOn.split('-').map(Number) as [number, number, number];
  const limit = count ?? (endsOn === null ? 12 : 1000);
  const out: string[] = [];
  for (let k = 0; out.length < limit; k++) {
    let date: string;
    if (interval === 'week') {
      const at = new Date(Date.UTC(y, m - 1, d + 7 * every * k));
      if (Number.isNaN(at.getTime()) || at.getUTCFullYear() > 9999) break;
      date = at.toISOString().slice(0, 10);
    } else {
      const months = interval === 'month' ? every * k : 12 * every * k;
      const year = y + Math.floor((m - 1 + months) / 12);
      const month = ((m - 1 + months) % 12) + 1;
      const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
      date = `${year}-${String(month).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
    }
    if (endsOn !== null && date > endsOn) break;
    if (date.length !== 10 || date > '9999-12-31') break;
    out.push(date);
  }
  return out;
}

const MOST_INVOICES = 1000;

function checkPlan(startsOn: string, interval: 'week' | 'month' | 'year', every: number, count: number | null, endsOn: string | null): void {
  if (count !== null && count > MOST_INVOICES) {
    throw invalid('count', `A schedule issues at most ${MOST_INVOICES} invoices; for more, leave the count open or give an end date.`);
  }
  const dates = issueDates(startsOn, interval, every, count, endsOn);
  const wanted = count ?? (endsOn === null ? 12 : 0);
  if (dates.length < wanted) throw invalid(count === null ? 'every' : 'count', 'The schedule would run past the year 9999. Give fewer invoices or a shorter interval.');
}

export function scheduleOut(row: ScheduleRow) {
  const startsOn = day(row.starts_on);
  const endsOn = row.ends_on === null ? null : day(row.ends_on);
  return {
    id: row.id,
    name: row.name ?? null,
    contactId: row.contact_id,
    interval: row.interval,
    every: row.every,
    startsOn,
    timeZone: row.time_zone,
    count: row.count,
    endsOn,
    lines: row.lines,
    upcoming: issueDates(startsOn, row.interval, row.every, row.count, endsOn),
    nextIssueOn: nextIssue(row),
    issuedInvoiceIds: row.issued_invoice_ids,
    autoCharge: row.payment_method_id !== null,
    paymentMethodId: row.payment_method_id,
    channels: row.channels.filter((c): c is 'email' | 'sms' => c === 'email' || c === 'sms'),
  };
}

async function invoicePdf(context: ToolContext, place: Place, row: InvoiceRow, out: ReturnType<typeof invoiceOut>, customer: string): Promise<{ bytes: Buffer; pages: number }> {
  const layout = starter('invoice');
  if (!layout) throw new Error('the invoice layout is missing');
  const currency = row.currency;
  const m = (amountMicros: number) => ({ amountMicros, currency });
  const taxes = new Map<number, number>();
  for (const line of row.lines) if (line.taxMicros !== 0) taxes.set(line.taxRateBps, (taxes.get(line.taxRateBps) ?? 0) + line.taxMicros);
  const data = {
    number: row.number,
    issuedOn: out.issuedOn,
    dueOn: out.dueOn,
    status: `Status: ${out.status}`,
    lines: row.lines.map((l) => ({ name: l.description, quantity: l.quantity, unitPrice: m(l.unitMicros), amount: m(l.unitMicros * l.quantity) })),
    totals: {
      subtotal: m(out.subtotal.amountMicros),
      taxes: [...taxes].sort(([a], [b]) => a - b).map(([bps, amount]) => ({ name: 'Tax', rate: bps / 100, amount: m(amount) })),
      discount: m(out.discountTotal.amountMicros),
      total: m(num(row.total_micros)),
      paid: m(out.amountPaid.amountMicros),
      refunded: m(out.amountRefunded.amountMicros),
      amountDue: m(out.amountDue.amountMicros),
      ...(out.paymentSchedule
        ? {
            parts: out.paymentSchedule.map((p, i) => {
              const left = p.amount.amountMicros - p.paid.amountMicros;
              const partly = p.paid.amountMicros > 0 && left > 0;
              return { label: partly ? `Part ${i + 1}, ${format(left, row.currency)} left${p.status === 'overdue' ? ', overdue' : ''}` : `Part ${i + 1}`, dueOn: p.dueOn, amount: m(p.amount.amountMicros) };
            }),
          }
        : {}),
      ...(out.tips ? { tipsNote: 'A tip can be added when paying online.' } : {}),
    },
  };
  const theme = await context.tools.call('brands.theme.get', {});
  const business = await one<{ name: string }>(dbOf(context), 'SELECT name FROM sub_accounts WHERE id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
  const values: Readonly<Record<string, string>> = { 'contact.full_name': customer, 'sub_account.name': business?.name ?? '' };
  const texts: Readonly<Record<string, string>> = { number: data.number, issuedOn: data.issuedOn, dueOn: data.dueOn, status: data.status };
  return renderPdf(layout.document, {
    title: `Invoice ${row.number}`,
    owner: place.subAccountId,
    savedAt: `${out.issuedOn}T00:00:00.000Z`,
    tokens: resolveTokens(theme.ok ? (theme.data as BrandTheme) : null),
    fill: { value: (field) => own(values, field) ?? (field.startsWith('data.') ? own(texts, field.slice(5)) : undefined), known: () => true },
    data,
  });
}
