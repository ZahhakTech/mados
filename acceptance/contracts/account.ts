// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Currency, CountryCode, Id, Instant, LocalDate, Money, PageInput, TimeZone, page } from './shared-stage3.ts';
import { contract, z } from './shared.ts';

export const Client = z.object({
  id: Id,
  name: z.string(),
  brandId: Id,
  timeZone: TimeZone,
  country: CountryCode.nullable(),
  currency: Currency,
  clientPlanId: Id.nullable(),
  tags: z.array(z.string()),
  pausedAt: Instant.nullable(),
  deletedAt: Instant.nullable(),
  createdAt: Instant,
});

export const ClientAddress = z.object({ lines: z.array(z.string()).min(1), city: z.string(), region: z.string().nullable().optional(), postalCode: z.string().nullable().optional(), country: CountryCode });

const ContactDetails = {
  phone: z.string().regex(/^\+[1-9]\d{6,14}$/),
  website: z.url({ protocol: /^https?$/ }),
  email: z.email(),
  contactName: z.string().trim().min(1).max(200),
};

export const ClientsCreate = contract({
  name: 'clients.create',
  input: z.object({
    name: z.string().trim().min(1),
    brandId: Id.optional(),
    timeZone: TimeZone,
    country: CountryCode.optional(),
    currency: Currency.optional(),
    address: ClientAddress.optional(),
    phone: ContactDetails.phone.optional(),
    website: ContactDetails.website.optional(),
    email: ContactDetails.email.optional(),
    contactName: ContactDetails.contactName.optional(),
    clientPlanId: Id.optional(),
    snapshotId: Id.optional(),
  }),
  output: Client.extend({
    paymentRequestUrl: z.url().nullable(),
  }),
  errors: {
    forbidden: 'no create in Clients, or Sub-account staff; with clientPlanId, no edit in Client plans (nothing is created)',
    approval_required: 'with clientPlanId, a caller whose client-plans.assign needs a person\'s approval (nothing is created until then)',
    invalid_input:
      'fields[].path "name": empty; "timeZone": not a named zone; "brandId": not a Brand of the Account; the Plan\'s Sub-account limit is reached (path "name", the message names the limit and the upgrade screen); "clientPlanId": a plan of another Brand or one that does not exist, or one that cannot be started (its Brand has no Payment account, or its provider runs no subscription page; nothing is created); "phone": not E.164; "website": not an http or https address; "email": not an email address; "contactName": blank or over 200 characters',
  },
});

export const ClientsUpdate = contract({
  name: 'clients.update',
  input: z.object({
    id: Id,
    name: z.string().trim().min(1).optional(),
    brandId: Id.optional(),
    timeZone: TimeZone.optional(),
    country: CountryCode.optional(),
    address: ClientAddress.optional(),
    logoFileId: Id.nullable().optional(),
    phone: ContactDetails.phone.nullable().optional(),
    website: ContactDetails.website.nullable().optional(),
    email: ContactDetails.email.nullable().optional(),
    contactName: ContactDetails.contactName.nullable().optional(),
  }),
  output: Client,
  errors: {
    forbidden: 'no edit in Clients; a Sub-account Admin changing a locked setting (the message says the Account manages it; the contact details are never locked)',
    invalid_input: 'fields[].path "timeZone": not a named zone; "brandId": not a Brand of the Account; "phone": not E.164; "website": not an http or https address; "email": not an email address; "contactName": blank or over 200 characters',
    not_found: 'out of the caller\'s reach',
  },
});

export const ClientsGet = contract({
  name: 'clients.get',
  input: z.object({ id: Id }),
  output: Client.extend({
    address: ClientAddress.nullable(),
    phone: z.string().nullable(),
    website: z.string().nullable(),
    email: z.string().nullable(),
    contactName: z.string().nullable(),
    logoFileId: Id.nullable(),
    locked: z.array(z.enum(['name', 'address', 'logo', 'timeZone', 'brand'])),
  }),
  errors: { not_found: 'out of the caller\'s reach, or another Sub-account than the session\'s' },
});

export const ClientBillingState = z.enum(['past-due', 'awaiting-payment', 'paused', 'cancelling', 'trialing', 'active', 'none']);

export const ClientBilling = z.object({
  state: ClientBillingState,
  clientPlanId: Id.nullable(),
  planName: z.string().nullable(),
  nextChargeAt: Instant.nullable(),
  nextCharge: Money.nullable(),
});

export const ClientsList = contract({
  name: 'clients.list',
  input: PageInput.extend({
    q: z.string().optional(),
    brandId: Id.optional(),
    clientPlanId: Id.optional(),
    tag: z.string().optional(),
    paused: z.boolean().optional(),
    trash: z.boolean().optional(),
    billingState: z.array(ClientBillingState).optional(),
    signedInSince: Instant.optional(),
    notSignedInSince: Instant.optional(),
    sort: z.enum(['name', 'createdAt', 'lastStaffSignInAt', 'billingState', 'nextChargeAt']).optional(),
    direction: z.enum(['asc', 'desc']).optional(),
  }),
  output: page(
    'clients',
    Client.extend({
      needsAttention: z.number().int(),
      lastStaffSignInAt: Instant.nullable(),
      billing: ClientBilling.nullable(),
    }),
  ).extend({ count: z.number().int() }),
  errors: { forbidden: 'Sub-account staff; billingState, or a sort by billingState or nextChargeAt, without view in client-plans', invalid_input: 'fields[].path "clientPlanId": no such Client plan' },
});

export const RebillItem = z.enum(['texts', 'calls', 'email', 'ai', 'numbers']);

export const RebillTarget = z.union([z.object({ subAccountId: Id }), z.object({ clientPlanId: Id }), z.object({ brandId: Id })]);

export const RebillingSet = contract({
  name: 'rebilling.set',
  input: z.object({
    target: RebillTarget,
    item: RebillItem,
    rebill: z.boolean(),
    markupBps: z.number().int().optional(),
    currency: Currency.optional(),
  }),
  output: z.object({ target: RebillTarget, item: RebillItem, rebill: z.boolean(), markupBps: z.number().int().nullable(), currency: Currency.nullable() }),
  errors: {
    forbidden: 'no manage-settings in Rebilling',
    approval_required: 'an internal agent: rebilling is a payment setting',
    invalid_input:
      'fields[].path "markupBps": below our price (the message says the markup must be at least our price); "currency": the Sub-account Wallet holds money in another currency (the message says so); "rebill": the Account\'s Payment account lets us carry its negative balances, or none is set (the message names the setting to change)',
    not_found: 'a target out of reach',
  },
});

export const PriceListLine = z.object({
  item: RebillItem,
  rebilled: z.boolean(),
  markupBps: z.number().int().nullable(),
  price: Money.nullable(),
  ourPrice: Money,
  from: z.enum(['sub-account', 'client-plan', 'brand', 'none']),
});

export const RebillingGet = contract({
  name: 'rebilling.get',
  input: z.object({ subAccountId: Id }),
  output: z.object({ subAccountId: Id, currency: Currency.nullable(), lines: z.array(PriceListLine) }),
  errors: { forbidden: 'no view in Rebilling, or Sub-account staff', not_found: 'out of reach' },
});

export const RebillDefaultTarget = z.union([z.object({ clientPlanId: Id }), z.object({ brandId: Id })]);

export const RebillingDefaultsGet = contract({
  name: 'rebilling.defaults.get',
  input: z.object({ target: RebillDefaultTarget }),
  output: z.object({
    target: RebillDefaultTarget,
    lines: z.array(
      z.object({
        item: RebillItem,
        rebill: z.boolean().nullable(),
        markupBps: z.number().int().nullable(),
      }),
    ),
  }),
  errors: {
    forbidden: 'no view in Rebilling, or Sub-account staff',
    invalid_input: 'fields[].path "target": a Sub-account (its list is rebilling.get)',
    not_found: 'a Brand or Client plan that does not exist or is another Account\'s',
  },
});

export const RebillingClear = contract({
  name: 'rebilling.clear',
  input: z.object({ subAccountId: Id, item: RebillItem }),
  output: z.object({ subAccountId: Id, line: PriceListLine }),
  errors: {
    forbidden: 'no manage-settings in Rebilling, or Sub-account staff',
    approval_required: 'an internal agent: rebilling is a payment setting',
    not_found: 'a Sub-account that does not exist or is out of reach',
  },
});

export const RebillingList = contract({
  name: 'rebilling.list',
  input: PageInput.extend({
    item: RebillItem,
    q: z.string().optional(),
  }),
  output: page(
    'rows',
    PriceListLine.extend({
      subAccountId: Id,
      name: z.string(),
      brandId: Id,
      clientPlanId: Id.nullable(),
    }),
  ).extend({
    count: z.number().int(),
  }),
  errors: {
    forbidden: 'no view in Rebilling, or Sub-account staff',
    invalid_input: 'fields[].path "item": no such kind; "limit": below 1 or above 200',
  },
});

export const AccountState = z.object({
  id: Id,
  name: z.string(),
  closedAt: Instant.nullable(),
  purgeAt: Instant.nullable(),
});

export const AccountsClose = contract({
  name: 'accounts.close',
  input: z.object({ confirmName: z.string() }),
  output: AccountState.extend({
    walletNotice: z.string(),
  }),
  errors: {
    forbidden: 'anyone but an Owner',
    approval_required: 'an internal agent: always',
    invalid_input: 'fields[].path "confirmName": not the Account\'s name; a Client plan subscription is still running or a handover is unfinished (path "confirmName", the message names them)',
  },
});

export const CreatedAccount = z.object({
  id: Id,
  name: z.string(),
  brand: z.object({ id: Id, name: z.string(), host: z.string() }),
});

export const AccountsCreate = contract({
  name: 'accounts.create',
  input: z.object({
    name: z.string(),
    ownerEmail: z.string(),
    ownerName: z.string().optional(),
    kind: z.enum(['agency', 'single-business']).optional(),
    appHost: z.string().optional(),
  }),
  output: CreatedAccount.extend({
    owner: z.object({ email: z.string(), invitationExpiresAt: Instant }),
  }),
  errors: {
    not_found: 'anyone but an Operator: answered exactly as a tool that does not exist',
    invalid_input: 'fields[].path "ownerEmail": not an email address; "name": empty; "appHost": not an app host the install offers',
  },
});

export const FirstRunCreate = contract({
  name: 'accounts.first-run',
  input: z.object({ name: z.string(), ownerEmail: z.string(), password: z.string(), setupToken: z.string() }),
  output: CreatedAccount.extend({
    next: z.string(),
  }),
  errors: {
    not_found: 'the install already holds (or held) an Account: answered exactly as a page that does not exist',
    invalid_input: 'fields[].path "ownerEmail": not an email address; "name": empty; "password": refused by the sign-in service (the message says why)',
  },
});

export const SignupCreate = contract({
  name: 'accounts.signup.create',
  input: z.object({
    name: z.string(),
    accountName: z.string(),
    email: z.string(),
    acceptTerms: z.boolean(),
    kind: z.enum(['agency', 'single-business']).optional(),
    currency: Currency.optional(),
    planId: z.string().optional(),
    interval: z.enum(['month', 'year']).optional(),
    acceptedPriceMicros: z.number().int().nonnegative().optional(),
    paymentMethodToken: z.string().optional(),
  }),
  output: z.object({ status: z.enum(['created', 'confirm-email', 'check', 'check-email']), email: z.string(), next: z.string().optional(), check: z.object({ url: z.string() }).optional() }),
  errors: {
    invalid_input: 'fields[].path "email": not an email address; "accountName" or "name": empty; "acceptTerms": missing or not true ("Agree to the terms of service and privacy policy to sign up."); "paymentMethodToken": the card was declined, or none where every Plan takes one',
    quota_exceeded: 'more than 10 cards from one address in an hour or 5 for one email, or more than 5 sign-ups from one address in an hour or 5 with one email in a day; retryAfterSeconds says when to try again',
  },
});

export const AccountsReopen = contract({
  name: 'accounts.reopen',
  input: z.object({}),
  output: AccountState,
  errors: { forbidden: 'anyone but an Owner', invalid_input: 'fields[].path "": past the 30 days, it cannot be reopened' },
});

export const ClientDeleted = Client.extend({ purgeAt: Instant.nullable() });

export const ClientsDelete = contract({
  name: 'clients.delete',
  input: z.object({ id: Id, confirmName: z.string() }),
  output: ClientDeleted,
  errors: {
    forbidden: 'no delete in Clients, or Sub-account staff',
    approval_required: 'an internal agent: always, since it deletes many Records',
    invalid_input: 'fields[].path "confirmName": not its name; "id": a Client plan subscription is active (the message says to cancel it first), or already in the trash',
    not_found: 'out of the caller\'s reach',
  },
});

export const ClientsRestore = contract({
  name: 'clients.restore',
  input: z.object({ id: Id }),
  output: Client,
  errors: { forbidden: 'no delete in Clients', not_found: 'not in the trash, purged, or out of reach' },
});

export const ClientsPause = contract({
  name: 'clients.pause',
  input: z.object({ id: Id }),
  output: Client,
  errors: {
    forbidden: 'no edit in Clients',
    invalid_input: 'fields[].path "id": already paused (the message says so)',
    not_found: 'out of reach',
  },
});

export const ClientsResume = contract({
  name: 'clients.resume',
  input: z.object({ id: Id }),
  output: Client,
  errors: { forbidden: 'no edit in Clients', invalid_input: 'fields[].path "id": not paused', not_found: 'out of reach' },
});

export const LockableSetting = z.enum(['name', 'address', 'logo', 'timeZone', 'brand']);

export const ClientsSettingsLock = contract({
  name: 'clients.settings.lock',
  input: z.object({ id: Id, settings: z.array(LockableSetting).min(1), locked: z.boolean() }),
  output: z.object({ id: Id, locked: z.array(LockableSetting) }),
  errors: { forbidden: 'no manage-settings in Clients', not_found: 'out of reach' },
});

const TagsInput = z.object({ ids: z.array(Id).min(1), tags: z.array(z.string().trim().min(1)).min(1) });

export const ClientsTagsAdd = contract({
  name: 'clients.tags.add',
  input: TagsInput,
  output: z.object({ clients: z.array(Client) }),
  errors: { forbidden: 'no edit in Clients', not_found: 'an id out of reach (the message names it)' },
});

export const ClientsTagsRemove = contract({
  name: 'clients.tags.remove',
  input: TagsInput,
  output: z.object({ clients: z.array(Client) }),
  errors: { forbidden: 'no edit in Clients', not_found: 'an id out of reach (the message names it)' },
});

export const FeatureSwitch = z.object({
  module: z.string(),
  on: z.boolean(),
  setBy: z.enum(['account', 'client-plan', 'sub-account', 'default']),
  subAccountMayChange: z.boolean(),
});

export const ClientsFeaturesSet = contract({
  name: 'clients.features.set',
  input: z.object({ target: z.union([z.object({ subAccountId: Id }), z.object({ clientPlanId: Id })]), features: z.record(z.string(), z.boolean()) }),
  output: z.object({ features: z.array(FeatureSwitch) }),
  errors: {
    forbidden: 'no edit in Clients; a Sub-account Admin changing a switch the Account set (the message says the Account manages it)',
    invalid_input: 'fields[].path "features.<module>": no such module (the message names it); "features": empty',
    not_found: 'a target out of reach',
  },
});

export const BulkChange = z.object({
  features: z.record(z.string(), z.boolean()).optional(),
  addTags: z.array(z.string().trim().min(1)).optional(),
  removeTags: z.array(z.string().trim().min(1)).optional(),
  rebilling: z.object({ item: RebillItem, rebill: z.boolean(), markupBps: z.number().int().optional() }).optional(),
});

export const BulkItem = z.object({
  subAccountId: Id,
  name: z.string(),
  status: z.enum(['pending', 'done', 'skipped', 'failed']),
  reason: z.string().nullable(),
});

export const BulkJob = z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), change: BulkChange, items: z.array(BulkItem) });

const BulkInput = z.object({ subAccountIds: z.array(Id).min(1), change: BulkChange });

export const ClientsBulkPreview = contract({
  name: 'clients.bulk.preview',
  input: BulkInput,
  output: z.object({ items: z.array(z.object({ subAccountId: Id, name: z.string() })), change: BulkChange }),
  errors: {
    forbidden: 'no edit in Clients',
    invalid_input: 'fields[].path "change": no change chosen (the message says a change is needed)',
    not_found: 'an id out of reach or missing (the message names it); nothing starts',
  },
});

export const ClientsBulkStart = contract({
  name: 'clients.bulk.start',
  input: BulkInput,
  output: BulkJob,
  errors: {
    forbidden: 'no edit in Clients (or no manage-settings in Rebilling for a rebilling change)',
    approval_required: 'an internal agent changing rebilling: a payment setting',
    invalid_input: 'fields[].path "change": no change chosen (the message says a change is needed)',
    not_found: 'an id out of reach or missing (the message names it); no job starts',
  },
});

export const ClientsBulkGet = contract({
  name: 'clients.bulk.get',
  input: z.object({ id: Id }),
  output: BulkJob,
  errors: { not_found: 'another Account\'s job' },
});

export const HomeFigures = z.object({ newContacts: z.number().int(), bookedAppointments: z.number().int(), wonRevenue: z.array(Money) });

export const HomeGet = contract({
  name: 'account.home.get',
  input: z.object({ from: LocalDate.optional(), to: LocalDate.optional() }),
  output: z.object({
    clients: z.array(z.object({ subAccountId: Id, name: z.string(), needsAttention: z.number().int(), figures: HomeFigures })),
    totals: HomeFigures,
  }),
  errors: { forbidden: 'Sub-account staff (the message offers the Sub-account\'s own home page)', invalid_input: 'fields[].path "to": before "from" (the message names the range)' },
});

export const ChecklistStep = z.object({
  id: Id,
  title: z.string(),
  kind: z.string().nullable(),
  done: z.boolean(),
  skipped: z.boolean(),
});

export const Checklist = z.object({
  brandId: Id,
  on: z.boolean(),
  steps: z.array(ChecklistStep),
  visible: z.boolean(),
});

export const ChecklistGet = contract({
  name: 'onboarding-checklists.get',
  input: z.object({ brandId: Id.optional() }),
  output: Checklist,
  errors: { not_found: 'another Account\'s Brand' },
});

export const ChecklistUpdate = contract({
  name: 'onboarding-checklists.update',
  input: z.object({
    brandId: Id.optional(),
    on: z.boolean().optional(),
    steps: z.array(z.object({ id: Id.optional(), title: z.string().trim().min(1), kind: z.string().optional() })).optional(),
    skip: z.boolean().optional(),
  }),
  output: Checklist,
  errors: { forbidden: 'changing a Brand\'s checklist without manage-settings in Clients', invalid_input: 'fields[].path "steps.<n>.title": empty (the message says a step needs a title)' },
});

export const Interval = z.enum(['month', 'year']);

export const Coupon = z.object({ id: Id, code: z.string(), percentOff: z.number().int().nullable(), amountOff: Money.nullable(), months: z.number().int().nullable() });

export const ClientPlan = z.object({
  id: Id,
  brandId: Id,
  name: z.string(),
  price: Money,
  interval: Interval,
  setupFee: Money.nullable(),
  trialDays: z.number().int(),
  perSeat: z.boolean(),
  seats: z.number().int().nullable(),
  limits: z.object({ contacts: z.number().int().nullable() }),
  modules: z.array(z.string()),
  snapshotId: Id.nullable(),
  approveSignups: z.boolean(),
  coupons: z.array(Coupon),
  createdAt: Instant,
});

export const PlanCreate = contract({
  name: 'client-plans.create',
  input: z.object({
    brandId: Id,
    name: z.string().trim().min(1),
    price: Money,
    interval: Interval,
    setupFee: Money.optional(),
    trialDays: z.number().int().min(0).optional(),
    perSeat: z.boolean().optional(),
    seats: z.number().int().min(1).optional(),
    limits: z.object({ contacts: z.number().int().min(1).optional() }).optional(),
    modules: z.array(z.string()).optional(),
    snapshotId: Id.optional(),
    approveSignups: z.boolean().optional(),
  }),
  output: ClientPlan,
  errors: {
    forbidden: 'no manage-settings in Client plans',
    invalid_input: 'fields[].path "price.amountMicros": negative; "price.currency": a currency the Brand\'s Payment account cannot take (the message names it); "snapshotId": no such Snapshot',
  },
});

export const PlanUpdate = contract({
  name: 'client-plans.update',
  input: z.object({
    id: Id,
    name: z.string().trim().min(1).optional(),
    price: Money.optional(),
    trialDays: z.number().int().min(0).optional(),
    seats: z.number().int().min(1).optional(),
    limits: z.object({ contacts: z.number().int().min(1).optional() }).optional(),
    modules: z.array(z.string()).optional(),
    approveSignups: z.boolean().optional(),
  }),
  output: ClientPlan,
  errors: {
    forbidden: 'no manage-settings in Client plans',
    approval_required: 'an internal agent changing a price: a payment setting',
    invalid_input: 'fields[].path "price.amountMicros": negative; "price.currency": not taken by the Brand\'s Payment account',
  },
});

export const CouponCreate = contract({
  name: 'client-plans.coupons.create',
  input: z.object({ clientPlanId: Id, code: z.string().trim().min(1), percentOff: z.number().int().min(1).max(100).optional(), amountOff: Money.optional(), months: z.number().int().min(1).optional() }),
  output: ClientPlan,
  errors: { forbidden: 'no manage-settings in Client plans', invalid_input: 'fields[].path "code": taken on this plan; "percentOff": neither or both of percentOff and amountOff' },
});

export const Subscription = z.object({
  id: Id,
  subAccountId: Id,
  clientPlanId: Id,
  status: z.enum(['awaiting-payment', 'trialing', 'active', 'past-due', 'cancelling', 'ended']),
  price: Money,
  seats: z.number().int().nullable(),
  paymentAccountId: Id,
  currentPeriodEnd: Instant.nullable(),
  cancelAt: Instant.nullable(),
  coupon: z.object({ code: z.string(), monthsLeft: z.number().int().nullable() }).nullable(),
});

export const PlanCheckout = contract({
  name: 'client-plans.checkout',
  input: z.object({ clientPlanId: Id, businessName: z.string().trim().min(1), email: z.email(), couponCode: z.string().optional() }),
  output: z.object({
    checkoutId: z.string(),
    checkoutUrl: z.url(),
    amountDue: Money,
    paymentAccountId: Id,
    signupId: Id,
  }),
  errors: {
    invalid_input: 'fields[].path "couponCode": no such coupon on the plan',
    not_found: 'no such Client plan on this host\'s Brand',
  },
});

export const SignupApprove = contract({
  name: 'client-plans.signups.approve',
  input: z.object({ signupId: Id }),
  output: Client,
  errors: { forbidden: 'no edit in Client plans', invalid_input: 'fields[].path "signupId": not paid yet, or already approved', not_found: 'another Account\'s sign-up' },
});

export const PlanAssign = contract({
  name: 'client-plans.assign',
  input: z.object({ subAccountId: Id, clientPlanId: Id, couponCode: z.string().optional() }),
  output: z.object({ subscription: Subscription, paymentRequestUrl: z.url() }),
  errors: {
    forbidden: 'no edit in Client plans',
    invalid_input: 'fields[].path "clientPlanId": a plan of another Brand (the message says only its own Brand\'s plans apply)',
    not_found: 'a Sub-account out of reach',
  },
});

export const PlanChange = contract({
  name: 'client-plans.change',
  input: z.object({ subAccountId: Id, clientPlanId: Id }),
  output: z.object({ subscription: Subscription, proration: Money, switchedOff: z.array(z.string()) }),
  errors: {
    forbidden: 'no edit in Client plans',
    invalid_input: 'fields[].path "clientPlanId": a plan of another Brand (the message says the Sub-account can use only its own Brand\'s plans); "subAccountId": on no plan',
    not_found: 'out of reach',
  },
});

export const PriceOverrideSet = contract({
  name: 'client-plans.price-override.set',
  input: z.object({ subAccountId: Id, price: Money.nullable() }),
  output: Subscription,
  errors: {
    forbidden: 'no edit in Client plans',
    approval_required: 'an internal agent: a payment setting',
    invalid_input: 'fields[].path "price.amountMicros": negative; "price.currency": not the subscription\'s',
    not_found: 'out of reach, or on no plan',
  },
});

export const PlanCancel = contract({
  name: 'client-plans.cancel',
  input: z.object({ subAccountId: Id }),
  output: Subscription,
  errors: { forbidden: 'no edit in Client plans, and not the Sub-account\'s Owner', invalid_input: 'fields[].path "subAccountId": on no plan, or already cancelling' },
});

export const SeatsGet = contract({
  name: 'client-plans.seats.get',
  input: z.object({ subAccountId: Id.optional() }),
  output: z.object({
    subAccountId: Id,
    clientPlanId: Id.nullable(),
    subscription: Subscription.nullable(),
    users: z.object({ used: z.number().int(), limit: z.number().int().nullable() }),
    contacts: z.object({ used: z.number().int(), limit: z.number().int().nullable() }),
    seatsAtRenewal: z.number().int().nullable(),
    seatPrice: z.object({ price: Money, interval: Interval }).nullable(),
  }),
  errors: { not_found: 'out of reach' },
});

export const SubscriptionsMove = contract({
  name: 'client-plans.subscriptions.move',
  input: z.object({ subscriptionIds: z.array(Id).min(1), paymentAccountId: Id }),
  output: z.object({ subscriptions: z.array(Subscription) }),
  errors: {
    forbidden: 'no manage-settings in Client plans',
    approval_required: 'an internal agent: always (a payment setting)',
    invalid_input: 'fields[].path "paymentAccountId": cannot take payments yet (the message names it)',
    not_found: 'a subscription out of reach',
  },
});

export const RebillingReport = contract({
  name: 'rebilling.report',
  input: z.object({
    from: LocalDate,
    to: LocalDate,
    subAccountId: Id.optional(),
    kind: RebillItem.optional(),
    by: z.enum(['day', 'month']).optional(),
  }),
  output: z.object({
    rows: z.array(
      z.object({
        subAccountId: Id,
        name: z.string(),
        period: z.string(),
        kind: RebillItem,
        units: z.number().int(),
        cost: Money,
        charged: Money.nullable(),
        margin: Money.nullable(),
      }),
    ),
  }),
  errors: {
    forbidden: 'no view in Rebilling, or Sub-account staff (the message says they see only the Account\'s prices in their usage)',
    invalid_input: 'fields[].path "kind": no such kind (the message names it); "to": before "from"',
    not_found: 'a Sub-account out of reach',
  },
});

export const ResaleProduct = z.object({
  key: z.string(),
  title: z.string(),
  ourPrice: Money.nullable(),
  prices: z.array(z.object({ brandId: Id, price: Money, interval: Interval })),
  subscription: z
    .object({ id: Id, status: z.enum(['pending', 'active', 'past-due', 'cancelling', 'ended']), price: Money, nextPrice: Money.nullable(), cancelAt: Instant.nullable() })
    .nullable(),
});

export const ResaleProductsList = contract({
  name: 'reselling.products.list',
  input: z.object({}),
  output: z.object({ products: z.array(ResaleProduct) }),
  errors: {},
});

export const ResalePriceSet = contract({
  name: 'reselling.price.set',
  input: z.object({ productKey: z.string(), brandId: Id, price: Money, interval: Interval.default('month') }),
  output: z.object({ productKey: z.string(), brandId: Id, price: Money, interval: Interval }),
  errors: {
    forbidden: 'no manage-settings in Reselling',
    invalid_input: 'fields[].path "productKey": not a product we sell, such as Wallet top-ups (the message says it cannot be resold); "price.amountMicros": negative; "price.currency": not a currency the Brand sells in',
  },
});

export const ResaleSubscribe = contract({
  name: 'reselling.subscribe',
  input: z.object({ productKey: z.string() }),
  output: z.object({ id: Id, productKey: z.string(), status: z.enum(['pending', 'active']), price: Money, checkoutId: z.string(), checkoutUrl: z.url() }),
  errors: { forbidden: 'no manage-settings in Reselling', approval_required: 'an internal agent above its Grant\'s money cap', invalid_input: 'fields[].path "productKey": not resold by the Account' },
});

export const ResaleCancel = contract({
  name: 'reselling.cancel',
  input: z.object({ id: Id }),
  output: z.object({ id: Id, status: z.enum(['cancelling', 'ended']), cancelAt: Instant.nullable() }),
  errors: { forbidden: 'no manage-settings in Reselling', not_found: 'another Sub-account\'s' },
});

export const RevenueGet = contract({
  name: 'revenue.get',
  input: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }),
  output: z.object({
    month: z.string(),
    mrr: z.array(Money),
    net: z.array(Money),
    lines: z.array(
      z.object({
        subAccountId: Id,
        source: z.enum(['client-plan', 'resale']),
        mrr: Money,
        movement: z.enum(['new', 'expanded', 'contracted', 'lost', 'steady']),
        how: z.string(),
      }),
    ),
    trials: z.array(z.object({ subAccountId: Id })),
    failedPayments: z.array(z.object({ subAccountId: Id, amount: Money })),
    refunds: z.array(z.object({ subAccountId: Id, amount: Money })),
    cancellations: z.array(z.object({ subAccountId: Id, at: Instant })),
  }),
  errors: { forbidden: 'no view in Client plans, or Sub-account staff', invalid_input: 'fields[].path "month": not started yet (the message names it)' },
});

export const Handover = z.object({
  id: Id,
  subAccountId: Id,
  fromAccountId: Id,
  toAccountId: Id,
  kind: z.enum(['offer', 'request']),
  status: z.enum(['open', 'moving', 'accepted', 'cancelled']),
  preview: z.object({ moves: z.array(z.string()), stays: z.array(z.string()) }),
  createdAt: Instant,
});

export const HandoverStart = contract({
  name: 'handovers.start',
  input: z.object({ subAccountId: Id, toAccountId: Id }),
  output: Handover,
  errors: {
    forbidden: 'anyone but an Owner; the Sub-account\'s Owner while handovers are locked (the message says the Account manages handovers and that the data export is still offered)',
    approval_required: 'an internal agent: always',
    invalid_input: 'fields[].path "toAccountId": no such Account (the message names the id), or the same Account',
    not_found: 'a Sub-account out of reach',
  },
});

export const HandoverGet = contract({
  name: 'handovers.get',
  input: z.object({ id: Id }),
  output: Handover,
  errors: { not_found: 'neither side\'s, or withdrawn (for the receiving side)' },
});

export const HandoverCancel = contract({
  name: 'handovers.cancel',
  input: z.object({ id: Id }),
  output: Handover,
  errors: { forbidden: 'not the offering side\'s Owner', invalid_input: 'fields[].path "id": already accepted' },
});

export const HandoverLockSet = contract({
  name: 'handovers.lock.set',
  input: z.object({ locked: z.boolean() }),
  output: z.object({ locked: z.boolean() }),
  errors: { forbidden: 'anyone but an Owner' },
});

export const HandoverLockGet = contract({
  name: 'handovers.lock.get',
  input: z.object({}),
  output: z.object({ locked: z.boolean() }),
  errors: { forbidden: 'Sub-account staff' },
});

export const HandoverList = contract({
  name: 'handovers.list',
  input: z.object({ status: z.enum(['open', 'moving', 'accepted', 'cancelled']).optional(), subAccountId: Id.optional() }),
  output: z.object({ handovers: z.array(Handover.extend({ names: z.object({ subAccount: z.string().nullable(), fromAccount: z.string().nullable(), toAccount: z.string().nullable() }) })) }),
  errors: { forbidden: 'anyone but an Owner of the Account' },
});

export const HandoverAccept = contract({
  name: 'handovers.accept',
  input: z.object({ id: Id }),
  output: Handover,
  errors: {
    forbidden: 'anyone but the receiving Account\'s Owner',
    invalid_input: 'fields[].path "id": its Sub-account Wallet holds a balance the Account has not settled with its client (the message names it); withdrawn',
    not_found: 'not offered to this Account',
  },
});

export const ACCOUNT_CONTRACTS = [
  ClientsCreate, ClientsUpdate, ClientsGet, ClientsList, ClientsDelete, ClientsRestore, ClientsPause, ClientsResume, ClientsSettingsLock, ClientsTagsAdd,
  ClientsTagsRemove, ClientsFeaturesSet, ClientsBulkPreview, ClientsBulkStart, ClientsBulkGet, HomeGet, ChecklistGet, ChecklistUpdate,
  RebillingSet, RebillingGet, RebillingReport, PlanCreate, PlanUpdate, CouponCreate, PlanCheckout, SignupApprove, PlanAssign, PlanChange,
  PriceOverrideSet, PlanCancel, SeatsGet, SubscriptionsMove, ResaleProductsList, ResalePriceSet, ResaleSubscribe, ResaleCancel, RevenueGet,
  AccountsClose, AccountsReopen, AccountsCreate, FirstRunCreate, SignupCreate,
  HandoverStart, HandoverGet, HandoverCancel, HandoverLockSet, HandoverLockGet, HandoverList, HandoverAccept,
];

export { Currency, Id, Instant, Money };
