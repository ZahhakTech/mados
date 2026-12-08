// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Filter, Id, Tag, jsonParam, listParam } from '@mados/record-core';
import { moneyInput, moneyInputAnyCurrency } from '@mados/shared/money-input';
import { bearerText, bigWholeNumber, wholeNumber } from '@mados/tools';
import * as z from 'zod';
import { CheckoutTheme } from './checkout-theme.ts';
import { OfferedManualMethod } from './manual-methods.ts';
import { BoundedInstant, BoundedLocalDate, isNamedTimeZone } from '@mados/shared/local-time';

export { Filter, Id, jsonParam, listParam, z };

export const Currency = z.string().regex(/^[A-Z]{3}$/);
export const Money = z.object({ amountMicros: bigWholeNumber(), currency: Currency });
export const MoneyInput = moneyInput({ currency: Currency });
export const LineMoneyInput = moneyInputAnyCurrency({ currency: Currency });
export const Instant = BoundedInstant;
export const LocalDate = BoundedLocalDate;
export const CountryCode = z.string().regex(/^[A-Z]{2}$/);
export const TimeZone = z.string().refine(isNamedTimeZone, 'a named IANA time zone, such as Europe/London');
export const PostalAddress = z.object({
  lines: z.array(z.string()).min(1),
  city: z.string(),
  region: z.string().nullable(),
  postalCode: z.string().nullable(),
  country: CountryCode,
});
export const PageInput = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });
export function page<K extends string, T extends z.ZodType>(key: K, item: T) {
  return z.object({ [key]: z.array(item), cursor: z.string().nullable() } as Record<K, z.ZodArray<T>> & { cursor: z.ZodNullable<z.ZodString> });
}
export const Bps = wholeNumber();

export const PaymentMethodKind = z.enum(['card', 'apple-pay', 'google-pay', 'bank-debit', 'bank-transfer', 'pay-later']);
export const Channel = z.enum(['email', 'sms']);

export const PaymentAccount = z.object({
  id: Id,
  provider: z.string(),
  providerAccountId: z.string(),
  subAccountId: Id.nullable(),
  status: z.enum(['onboarding', 'ready', 'disconnected']),
  canTakePayments: z.boolean(),
  requirements: z.array(z.string()),
  lossesCarriedBy: z.enum(['provider', 'platform']).nullable(),
  isDefault: z.boolean(),
  createdAt: Instant,
});

export const Recurring = z.object({ interval: z.enum(['day', 'week', 'month', 'year']), every: wholeNumber({ min: 1 }).default(1) });
export const Price = z.object({ id: Id, amount: Money, recurring: Recurring.nullable(), active: z.boolean() });
export const PriceInput = z.object({ id: Id.optional(), amount: MoneyInput, recurring: Recurring.optional(), active: z.boolean().optional() });
export const Variant = z.object({ id: Id, options: z.record(z.string(), z.string()), sku: z.string(), stock: z.number().int().nullable(), price: Money.nullable() });
export const ProductSeo = z.object({ title: z.string().nullable(), description: z.string().nullable(), handle: z.string().nullable() });

export const Product = z.object({
  id: Id,
  name: z.string(),
  description: z.string().nullable(),
  imageUrl: z.string().nullable(),
  collection: z.string().nullable(),
  taxCode: z.string().nullable(),
  seo: ProductSeo,
  prices: z.array(Price),
  options: z.array(z.object({ option: z.string(), values: z.array(z.string()) })),
  variants: z.array(Variant),
  allowBackorders: z.boolean(),
  tags: z.array(Tag),
  fields: z.record(z.string(), z.unknown()),
  deletedAt: Instant.nullable(),
  createdAt: Instant,
});

export const TaxRate = z.object({
  id: Id,
  label: z.string(),
  rateBps: Bps,
  region: z.object({ country: CountryCode, city: z.string().nullable(), region: z.string().nullable() }).nullable(),
  productIds: z.array(Id),
});

export const Settings = z.object({
  currency: Currency,
  pricesIncludeTax: z.boolean(),
  automaticTax: z.boolean(),
  taxRates: z.array(TaxRate),
  reminderDays: z.array(z.number().int()),
  lateFee: z.object({ amount: Money, afterDays: z.number().int() }).nullable(),
  retries: z.object({ afterDays: z.array(z.number().int()), thenCancel: z.boolean() }),
  methods: z.object({ invoices: z.array(PaymentMethodKind), links: z.array(PaymentMethodKind), forms: z.array(PaymentMethodKind) }),
  guestCheckout: z.boolean(),
});

export const Coupon = z.object({
  id: Id,
  code: z.string(),
  name: z.string().nullable(),
  percentOffBps: Bps.nullable(),
  amountOff: Money.nullable(),
  productIds: z.array(Id),
  startsAt: Instant.nullable(),
  endsAt: Instant.nullable(),
  maxRedemptions: z.number().int().nullable(),
  perCustomer: z.number().int().nullable(),
  duration: z.enum(['once', 'repeating', 'forever']),
  cycles: z.number().int().nullable(),
  redemptions: z.number().int(),
  active: z.boolean(),
  createdAt: Instant,
});

export const PaymentMethodUsed = z.enum(['card', 'apple-pay', 'google-pay', 'bank-debit', 'bank-transfer', 'pay-later', 'cash', 'check', 'gift-card', 'other']);

export const Payment = z.object({
  id: Id,
  providerPaymentId: z.string().nullable(),
  paymentAccountId: Id.nullable(),
  amount: Money,
  tax: Money,
  tip: Money,
  fee: Money,
  refunded: Money,
  refunding: Money,
  method: PaymentMethodUsed,
  status: z.enum(['processing', 'succeeded', 'failed']),
  note: z.string().nullable(),
  contactId: Id.nullable(),
  invoiceId: Id.nullable(),
  orderId: Id.nullable(),
  subscriptionId: Id.nullable(),
  imported: z.boolean(),
  createdAt: Instant,
  check: z.object({ url: z.string() }).optional(),
});

export const InvoiceLine = z.object({
  id: Id,
  kind: z.enum(['item', 'late-fee']),
  productId: Id.nullable(),
  priceId: Id.nullable(),
  description: z.string(),
  quantity: z.number().int(),
  unitAmount: Money,
  discount: Money.nullable(),
  taxRateId: Id.nullable(),
  taxRateBps: Bps,
  tax: Money,
  total: Money,
  optional: z.boolean(),
});

export const Discount = z.object({ amount: Money.nullable(), bps: Bps.nullable() });
export const Tips = z.object({ percentBps: z.array(Bps).nullable(), amounts: z.array(Money).nullable() });
export const PaymentPart = z.object({
  id: Id,
  dueOn: LocalDate,
  amount: Money,
  fee: Money,
  bps: Bps.nullable(),
  paid: Money,
  status: z.enum(['paid', 'partly-paid', 'due', 'overdue', 'upcoming']),
});
export const FeeEvery = z.object({ count: wholeNumber({ min: 1, max: 365 }), unit: z.enum(['day', 'month']) });
export const LateFee = z.object({
  kind: z.enum(['none', 'amount', 'percent']),
  amount: Money.nullable(),
  bps: Bps.nullable(),
  graceDays: z.number().int(),
  every: FeeEvery.nullable(),
  max: Money.nullable(),
});
export const InvoiceAttachment = z.object({ fileId: Id, name: z.string(), contentType: z.string(), size: z.number().int() });

export const InvoiceStatus = z.enum(['draft', 'sent', 'processing', 'partly-paid', 'paid', 'refunded', 'partly-refunded', 'overdue', 'void']);

export const Invoice = z.object({
  id: Id,
  number: z.string(),
  name: z.string().nullable(),
  contactId: Id,
  companyId: Id.nullable(),
  opportunityId: Id.nullable(),
  subscriptionId: Id.nullable(),
  status: InvoiceStatus,
  currency: Currency,
  lines: z.array(InvoiceLine),
  subtotal: Money,
  tax: Money,
  total: Money,
  amountPaid: Money,
  amountRefunded: Money,
  amountRefunding: Money,
  amountDue: Money,
  issuedOn: LocalDate,
  dueOn: LocalDate,
  allowPartial: z.boolean(),
  methods: z.array(PaymentMethodKind),
  paymentAccountId: Id.nullable(),
  payUrl: z.string(),
  sentAt: Instant.nullable(),
  voidedAt: Instant.nullable(),
  createdAt: Instant,
  terms: z.string().nullable(),
  discount: Discount.nullable(),
  discountTotal: Money,
  automaticTax: z.boolean().nullable(),
  tips: Tips.nullable(),
  paymentSchedule: z.array(PaymentPart).nullable(),
  nextDueOn: LocalDate,
  lateFee: LateFee.nullable(),
  attachments: z.array(InvoiceAttachment),
});

export const InvoiceFigure = z.object({ count: z.number().int().min(0), totals: z.array(Money) });
export const InvoiceFigures = z.object({ draft: InvoiceFigure, due: InvoiceFigure, overdue: InvoiceFigure, received: InvoiceFigure });

export const LineInput = z.object({
  priceId: Id.optional(),
  variantId: Id.optional(),
  description: z.string().optional(),
  quantity: wholeNumber({ min: 1 }).default(1),
  unitAmount: LineMoneyInput.optional(),
  taxRateId: Id.optional(),
  optional: z.boolean().optional(),
});
export type LineInput = z.output<typeof LineInput>;
export const LineGiven = LineInput.extend({ unitAmount: Money.optional() });

export const SendResult = z.object({ channel: Channel, sent: z.boolean(), reason: z.string().nullable() });

export const InvoiceSchedule = z.object({
  id: Id,
  name: z.string().nullable(),
  contactId: Id,
  interval: z.enum(['week', 'month', 'year']),
  every: z.number().int(),
  startsOn: LocalDate,
  timeZone: TimeZone,
  count: z.number().int().nullable(),
  endsOn: LocalDate.nullable(),
  lines: z.array(LineGiven),
  upcoming: z.array(LocalDate),
  nextIssueOn: LocalDate.nullable(),
  issuedInvoiceIds: z.array(Id),
  autoCharge: z.boolean(),
  paymentMethodId: Id.nullable(),
  channels: z.array(Channel),
});

export const Estimate = z.object({
  id: Id,
  number: z.string(),
  status: z.enum(['draft', 'sent', 'accepted', 'declined', 'expired']),
  lines: z.array(InvoiceLine),
  total: Money,
  expiresOn: LocalDate,
  convertToInvoice: z.boolean(),
  title: z.string().nullable(),
  terms: z.string().nullable(),
  recipients: z.array(z.object({ contactId: Id, url: bearerText().nullable() })),
  answeredBy: Id.nullable(),
  declineReason: z.string().nullable(),
  invoiceId: Id.nullable(),
  createdAt: Instant,
});

export const PaymentLink = z.object({
  id: Id,
  name: z.string().nullable(),
  url: z.string(),
  active: z.boolean(),
  items: z.array(z.object({ priceId: Id, quantity: z.number().int(), adjustable: z.object({ min: z.number().int(), max: z.number().int() }).nullable() })),
  paymentAccountId: Id.nullable(),
  createdAt: Instant,
});
export const LinkItem = z.object({ priceId: Id, quantity: wholeNumber({ min: 1 }).default(1), adjustable: z.object({ min: wholeNumber({ min: 1 }), max: wholeNumber({ min: 1 }) }).optional() });

export const ShippingRate = z.object({
  id: Id,
  label: z.string(),
  countries: z.array(CountryCode),
  kind: z.enum(['flat', 'weight', 'total', 'pickup']),
  amount: Money.nullable(),
  freeAbove: Money.nullable(),
  active: z.boolean(),
});

export const OrderLine = z.object({
  id: Id,
  productId: Id.nullable(),
  priceId: Id.nullable(),
  variantId: Id.nullable(),
  description: z.string(),
  quantity: z.number().int(),
  fulfilled: z.number().int(),
  unitAmount: Money,
  total: Money,
});

export const Order = z.object({
  id: Id,
  number: z.string(),
  contactId: Id.nullable(),
  status: z.enum(['unpaid', 'paid', 'partly-refunded', 'refunded']),
  fulfilment: z.enum(['unfulfilled', 'partial', 'fulfilled']),
  lines: z.array(OrderLine),
  shipping: Money.nullable(),
  pickup: z.boolean(),
  tax: Money,
  discount: Money,
  total: Money,
  couponCode: z.string().nullable(),
  tracking: z.object({ carrier: z.string().nullable(), number: z.string() }).nullable(),
  paymentIds: z.array(Id),
  paymentAccountId: Id.nullable(),
  subscriptionId: Id.nullable(),
  imported: z.boolean(),
  source: z.string().nullable(),
  createdAt: Instant,
});

export const CheckoutStatus = z.enum(['open', 'awaiting-payment', 'paid', 'failed', 'abandoned', 'recovered', 'closed']);

export const Checkout = z.object({
  id: Id,
  status: CheckoutStatus,
  email: z.string().nullable(),
  phone: z.string().nullable(),
  contactId: Id.nullable(),
  lines: z.array(OrderLine),
  subtotal: Money,
  discount: Money,
  shipping: Money.nullable(),
  tax: Money,
  total: Money,
  couponCode: z.string().nullable(),
  shippingOptions: z.array(ShippingRate),
  changes: z.array(z.object({ lineId: Id.nullable(), kind: z.enum(['price', 'sold-out', 'removed']), message: z.string() })),
  orderId: Id.nullable(),
  subscriptionId: Id.nullable(),
  payUrl: z.string(),
  createdAt: Instant,
});

export const BankCheck = z.object({ url: z.string() });

export const ProcessingFeeShown = z
  .object({ basisPoints: z.number().int(), flat: Money.nullable(), methods: z.array(PaymentMethodKind), onDueNow: Money })
  .nullable();

export const CheckoutPage = z.object({
  business: z.string(),
  theme: CheckoutTheme,
  checkout: Checkout,
  fieldsUrl: z.string().nullable(),
  returnUrl: z.string().nullable(),
  agreement: z.string().nullable(),
  askPayer: z.boolean(),
  ships: z.boolean(),
  check: BankCheck.nullable(),
  manualMethods: z.array(OfferedManualMethod),
  processingFee: ProcessingFeeShown,
  awaiting: OfferedManualMethod.extend({ released: z.boolean() }).nullable(),
  upsells: z.array(z.object({ priceId: Id, name: z.string(), amount: Money, interval: z.enum(['day', 'week', 'month', 'year']).nullable() })),
});

export const Customer = z.object({ email: z.string().optional(), phone: z.string().optional(), firstName: z.string().optional(), lastName: z.string().optional(), address: PostalAddress.optional() });

export const ExportJob = z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), count: z.number().int(), fileId: Id.nullable() });

export const TransactionSource = z.enum(['invoice', 'payment-link', 'checkout', 'subscription', 'import', 'direct', 'account-sale', 'payout']);

export const Transaction = z.object({
  id: Id,
  kind: z.enum(['payment', 'refund', 'payout']),
  amount: Money,
  method: z.string(),
  status: z.enum(['processing', 'succeeded', 'failed', 'pending']),
  paymentAccountId: Id.nullable(),
  contactId: Id.nullable(),
  companyId: Id.nullable(),
  opportunityId: Id.nullable(),
  invoiceId: Id.nullable(),
  orderId: Id.nullable(),
  subscriptionId: Id.nullable(),
  reference: z.object({ module: z.string(), id: Id }).nullable(),
  at: Instant,
  provider: z.string().nullable(),
  source: TransactionSource,
  refunded: Money.nullable(),
  refunding: Money.nullable(),
  refundable: Money.nullable(),
  tip: Money.nullable(),
  fee: Money.nullable(),
  dispute: z.object({ status: z.enum(['created', 'won', 'lost']), amount: Money }).nullable(),
});

export const Subscription = z.object({
  id: Id,
  contactId: Id,
  priceId: Id,
  quantity: z.number().int(),
  status: z.enum(['active', 'paused', 'past-due', 'cancelled', 'moving']),
  paymentAccountId: Id,
  paymentMethodId: Id.nullable(),
  currentPeriodEnd: Instant,
  cancelAtPeriodEnd: z.boolean(),
  resumesOn: LocalDate.nullable(),
  couponCode: z.string().nullable(),
  movedToId: Id.nullable(),
  scheduledChange: z.object({ priceId: Id, quantity: z.number().int(), at: Instant }).nullable(),
  createdAt: Instant,
  startsAt: Instant.nullable(),
});

export const SubscriptionListed = Subscription.extend({
  provider: z.string().nullable(),
  source: z.enum(['checkout', 'move', 'manual']),
  productId: Id.nullable(),
  productName: z.string().nullable(),
  unitAmount: Money.nullable(),
  recurring: Recurring.nullable(),
});

export const Refund = z.object({
  id: Id,
  paymentId: Id,
  amount: Money,
  fee: Money,
  status: z.enum(['pending', 'succeeded', 'failed']),
  paymentAccountId: Id.nullable(),
  reason: z.string().nullable(),
  failure: z.string().nullable(),
});

export const SavedCard = z.object({
  id: Id,
  contactId: Id,
  brand: z.string(),
  last4: z.string().regex(/^\d{4}$/),
  expMonth: z.number().int(),
  expYear: z.number().int(),
  paymentAccountId: Id,
  agreement: z.object({ text: z.string(), at: Instant }),
  removedAt: Instant.nullable(),
});

export const CardLinkPage = z.object({
  business: z.string(),
  theme: CheckoutTheme,
  agreement: z.string(),
  status: z.enum(['open', 'agreed', 'saved']),
  fieldsUrl: z.string().nullable(),
  card: z.object({ brand: z.string(), last4: z.string(), expMonth: z.number().int(), expYear: z.number().int() }).nullable(),
  expiresAt: Instant,
  check: BankCheck.nullable().optional(),
});

export const GiftCard = z.object({ id: Id, code: z.string(), initial: Money, balance: Money, contactId: Id.nullable() });
export const GiftCardListed = z.object({ id: Id, last4: z.string(), initial: Money, balance: Money, contactId: Id.nullable() });

export const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
export const usd = (units: number) => ({ amountMicros: Math.round(units * 1_000_000), currency: 'USD' });
