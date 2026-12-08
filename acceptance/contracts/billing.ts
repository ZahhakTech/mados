// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, Instant, LocalDate, Money, PageInput, PostalAddress, page } from './shared-stage3.ts';
import { contract, z } from './shared.ts';

export const Plan = z.object({
  id: z.string().min(1),
  name: z.string(),
  price: Money,
  launchPrice: Money.nullable(),
  annualMonths: z.number().int().positive().nullable().optional(),
  includedSubAccounts: z.number().int().nonnegative().nullable(),
  subAccountLimit: z.number().int().positive().nullable(),
  extraMinimum: Money.nullable(),
  trialDays: z.number().int().nonnegative(),
  limits: z.object({
    contacts: z.number().int().nonnegative().nullable(),
    activeWorkflows: z.number().int().nonnegative().nullable(),
    sites: z.number().int().nonnegative().nullable(),
    calendars: z.number().int().nonnegative().nullable(),
  }),
});

export const PlansList = contract({
  name: 'billing.plans.list',
  input: z.object({}),
  output: z.object({ plans: z.array(Plan) }),
  errors: { forbidden: 'Sub-account staff, or no view in Billing' },
});

export const Card = z.object({ brand: z.string(), last4: z.string().regex(/^\d{4}$/), expMonth: z.number().int(), expYear: z.number().int() });

export const BillingDetails = z.object({
  name: z.string().nullable(),
  email: z.string().nullable(),
  address: PostalAddress.nullable(),
  taxId: z.string().nullable(),
});

export const Billing = z.object({
  enabled: z.boolean(),
  status: z.enum(['none', 'trialing', 'active', 'past_due', 'ended']),
  suspended: z.boolean(),
  subscriptionId: Id.nullable(),
  plan: Plan.nullable(),
  trialEndsAt: Instant.nullable(),
  trialUsed: z.boolean(),
  currentPeriodStart: Instant.nullable(),
  currentPeriodEnd: Instant.nullable(),
  cancelAt: Instant.nullable(),
  card: Card.nullable(),
  details: BillingDetails,
  credit: Money,
  openInvoiceId: Id.nullable(),
  pastDueSince: Instant.nullable(),
  suspendsAt: Instant.nullable(),
  suspendedAt: Instant.nullable(),
  interval: z.enum(['month', 'year']).optional(),
  nextInterval: z.enum(['month', 'year']).nullable().optional(),
});

export const BillingGet = contract({
  name: 'billing.get',
  input: z.object({}),
  output: Billing,
  errors: { forbidden: 'Sub-account staff, or no view in Billing' },
});

export const ActiveSubAccount = z.object({
  subAccountId: Id,
  name: z.string(),
  firstActiveAt: Instant,
  firstActivity: z.string(),
  usage: Money,
});

export const ActiveList = contract({
  name: 'billing.active.list',
  input: z.object({ at: Instant.optional() }),
  output: z.object({ periodStart: Instant, periodEnd: Instant, count: z.number().int(), subAccounts: z.array(ActiveSubAccount) }),
  errors: {
    forbidden: 'Sub-account staff, or no view in Billing',
    invalid_input: 'fields[].path "at": the Account had no billing period then, or that period has not begun (the message says which)',
  },
});

export const ExtraLine = z.object({ subAccountId: Id, usage: Money, owed: Money });

export const Estimate = z.object({
  periodStart: Instant,
  periodEnd: Instant,
  plan: Plan,
  planPrice: Money,
  active: z.number().int(),
  included: z.number().int(),
  extras: z.array(ExtraLine),
  extrasTotal: Money,
  credit: Money,
  subtotal: Money,
  tax: Money,
  total: Money,
  workings: z.array(z.string()).min(1),
});

export const EstimateGet = contract({
  name: 'billing.estimate.get',
  input: z.object({ at: Instant.optional() }),
  output: Estimate,
  errors: {
    forbidden: 'Sub-account staff, or no view in Billing',
    invalid_input: 'fields[].path "at": the Account had no billing period then (the message says so)',
  },
});

export const InvoiceLine = z.object({
  kind: z.enum(['plan', 'extra', 'proration', 'credit', 'resale']),
  description: z.string(),
  amount: Money,
  subAccountId: Id.nullable(),
  usage: Money.nullable(),
});

export const Attempt = z.object({ at: Instant, outcome: z.enum(['paid', 'declined']), reason: z.string().nullable() });

export const Invoice = z.object({
  id: Id,
  number: z.string().min(1),
  status: z.enum(['open', 'paid', 'void']),
  periodStart: Instant,
  periodEnd: Instant,
  issuedAt: Instant,
  lines: z.array(InvoiceLine),
  subtotal: Money,
  tax: Money,
  total: Money,
  billedTo: BillingDetails,
  attempts: z.array(Attempt),
  nextAttemptAt: Instant.nullable(),
  paidAt: Instant.nullable(),
  paymentId: z.string().nullable(),
  paidWith: z.object({ brand: z.string(), last4: z.string() }).nullable(),
  receiptId: Id.nullable(),
});

export const InvoicesList = contract({
  name: 'billing.invoices.list',
  input: PageInput.extend({ from: LocalDate.optional(), to: LocalDate.optional() }),
  output: page('invoices', Invoice),
  errors: {
    forbidden: 'Sub-account staff, or no view in Billing',
    invalid_input: 'fields[].path "to": the range ends before it starts (the message says so)',
  },
});

export const InvoicesGet = contract({
  name: 'billing.invoices.get',
  input: z.object({ id: Id }),
  output: Invoice,
  errors: { forbidden: 'Sub-account staff, or no view in Billing', not_found: "no such invoice, or another Account's" },
});

export const InvoicesPay = contract({
  name: 'billing.invoices.pay',
  input: z.object({ id: Id }),
  output: z.object({ invoice: Invoice, billing: Billing }),
  errors: {
    forbidden: 'Sub-account staff, or no edit in Billing',
    invalid_input: 'fields[].path "id": the invoice is not open, or the card was declined (the message gives the provider\'s reason; the attempt is recorded)',
    not_found: "no such invoice, or another Account's",
  },
});

export const SubscriptionStart = contract({
  name: 'billing.subscription.start',
  input: z.object({ planId: z.string().min(1), paymentMethodToken: z.string().min(1).optional(), code: z.string().min(1).max(100).optional(), interval: z.enum(['month', 'year']).optional() }),
  output: z.object({ billing: Billing, invoice: Invoice.nullable() }),
  errors: {
    forbidden: 'Sub-account staff, or no edit in Billing',
    invalid_input:
      'fields[].path "paymentMethodToken": no card on file and none given (the message says a card is needed), the provider refused the token, or the card was declined (the provider\'s reason); "planId": no such Plan (a Plan not on offer named without its code answers the same), or the Account is already on another Plan (use billing.plan.change); "interval": a year on a Plan billed by the month only; the message says billing is off on an install without it',
    approval_required: 'an internal agent',
  },
});

export const Proration = z.object({ charged: Money.nullable(), credited: Money.nullable() });

export const PlanChange = contract({
  name: 'billing.plan.change',
  input: z.object({ planId: z.string().min(1), code: z.string().min(1).max(100).optional(), paymentMethodToken: z.string().min(1).optional(), keepActive: z.array(Id).optional(), interval: z.enum(['month', 'year']).optional() }),
  output: z.object({ billing: Billing, proration: Proration, invoice: Invoice.nullable() }),
  errors: {
    forbidden: 'Sub-account staff, or no edit in Billing',
    invalid_input:
      'fields[].path "planId": no such Plan (a Plan not on offer named without its code answers the same), the Account\'s own Plan, no Plan yet, or the Plan\'s Sub-account limit is below the open unpaused Sub-accounts with none named in keepActive (the message names how many to pause or delete); "paymentMethodToken": from Free to a paid Plan with no card (the message says a card is needed); the card was declined (the provider\'s reason; the Plan is unchanged); "interval": a year on a Plan billed by the month only',
    approval_required: 'an internal agent',
  },
});

export const SubscriptionCancel = contract({
  name: 'billing.subscription.cancel',
  input: z.object({}),
  output: Billing,
  errors: {
    forbidden: 'anyone but an Owner of the Account',
    invalid_input: 'no Plan, or the Plan is already cancelled (the message says when it ends)',
    approval_required: 'an internal agent',
  },
});

export const SignupPlanStart = contract({
  name: 'billing.signup.start',
  input: z.object({
    planId: z.string().min(1).max(100).optional(),
    interval: z.enum(['month', 'year']).optional(),
    card: z.object({ ref: z.string(), brand: z.string(), last4: z.string(), expMonth: z.number().int(), expYear: z.number().int() }).optional(),
    acceptedPriceMicros: z.number().int().nonnegative().optional(),
  }),
  output: z.object({ started: z.boolean(), planId: z.string().nullable(), trialEndsAt: Instant.nullable() }),
  errors: {
    forbidden: 'a direct call, not nested in accounts.signup.create',
    invalid_input: 'fields[].path "paymentMethodToken": no card; "acceptedPriceMicros": the price is now higher (the message names it)',
  },
});

export const PaymentMethodsSet = contract({
  name: 'billing.payment-methods.set',
  input: z.object({ token: z.string().min(1) }),
  output: z.object({ billing: Billing, invoice: Invoice.nullable() }),
  errors: {
    forbidden: 'Sub-account staff, or no edit in Billing',
    invalid_input: 'fields[].path "token": the provider refused the card (the message gives its reason; the old card stays)',
    approval_required: 'an internal agent',
  },
});

export const DetailsUpdate = contract({
  name: 'billing.details.update',
  input: z.object({
    name: z.string().min(1).nullable().optional(),
    email: z.email().nullable().optional(),
    address: PostalAddress.nullable().optional(),
    taxId: z.string().min(1).nullable().optional(),
  }),
  output: Billing,
  errors: {
    forbidden: 'Sub-account staff, or no edit in Billing',
    invalid_input: 'fields[].path "taxId": not a valid tax id for the address\'s country; "email": not an email address',
  },
});

export const BILLING_CONTRACTS = [
  PlansList, BillingGet, ActiveList, EstimateGet, InvoicesList, InvoicesGet, InvoicesPay, SubscriptionStart, PlanChange, SubscriptionCancel,
  PaymentMethodsSet, DetailsUpdate, SignupPlanStart,
];

export { Id, Instant, Money };
