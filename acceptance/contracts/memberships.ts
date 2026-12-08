// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Money, TimeZone } from './shared-stage3.ts';
import { Id, contract, z } from './shared.ts';

export const BULK_LIMIT = 20;
export const INVITE_DAYS = 7;
export const PRINCIPAL_MEMBER = 'member';

const When = z.string().datetime({ offset: true });
const Maybe = <T extends z.ZodType>(schema: T) => schema.nullable();

export const PARTS = ['courses', 'communities', 'pages', 'events', 'invoices', 'files', 'bookings', 'tickets', 'catalogue'] as const;
export const Part = z.enum(PARTS);

export const ITEM_KINDS = ['course', 'community', 'channel', 'page', 'event', 'file'] as const;
export const Item = z.object({ kind: z.enum(ITEM_KINDS), id: Id });

export const Actor = z.object({ kind: z.string(), id: z.string(), onBehalfOf: z.string().optional() });

export const Email = z.object({ subject: z.string(), body: z.string() });

export const Release = z.union([
  z.object({ kind: z.literal('immediate') }),
  z.object({ kind: z.literal('date'), at: When }),
  z.object({ kind: z.literal('days'), days: z.number().int().min(0) }),
  z.object({ kind: z.literal('after-previous') }),
  z.object({ kind: z.literal('after-lesson'), lessonId: Id, needs: z.enum(['complete', 'quiz-passed', 'assignment-approved']).optional() }),
]);

export const LESSON_KINDS = ['video', 'audio', 'text', 'file', 'page', 'quiz', 'assignment'] as const;
export const FieldQuestion = z.object({ key: z.string(), label: z.string(), type: z.enum(['choice', 'checkbox']), options: z.array(z.string()), correct: z.array(z.number().int()) });
export const ChoiceQuestion = z.object({ id: z.string(), text: z.string(), choices: z.array(z.string()), answer: z.number().int() });
export const Quiz = z.object({ questions: z.array(z.union([FieldQuestion, ChoiceQuestion])), passPercent: z.number().int().optional(), retakes: z.number().int().optional() });

export const Portal = z.object({
  portalId: Id,
  slug: z.string(),
  url: Maybe(z.string()),
  enabled: z.boolean(),
  published: z.boolean(),
  publishedAt: Maybe(When),
  name: Maybe(z.string()),
  parts: z.object(Object.fromEntries(PARTS.map((p) => [p, z.boolean()])) as Record<(typeof PARTS)[number], z.ZodBoolean>),
  emails: z.object({ invite: Email, signIn: Email }),
  domain: Maybe(z.string()),
  membersMayCancel: z.boolean(),
  uploads: z.object({ folderId: Maybe(Id), limitMb: z.number().int() }),
  calendarIds: z.array(Id),
  assistantAgentId: Maybe(Id),
  homePageId: Maybe(Id),
  version: z.number().int(),
});

export const PortalGet = contract({
  name: 'memberships.portal.get',
  input: z.object({}),
  output: Portal,
  errors: { forbidden: 'no view in memberships' },
});

export const PortalUpdate = contract({
  name: 'memberships.portal.update',
  input: z.object({
    enabled: z.boolean().optional(),
    name: z.string().nullable().optional(),
    parts: z.object(Object.fromEntries(PARTS.map((p) => [p, z.boolean().optional()]))).optional(),
    emails: z.object({ invite: Email.partial().optional(), signIn: Email.partial().optional() }).optional(),
    domain: z.string().nullable().optional(),
    membersMayCancel: z.boolean().optional(),
    uploads: z.object({ folderId: Id.nullable().optional(), limitMb: z.number().int().min(1).optional() }).optional(),
    calendarIds: z.array(Id).optional(),
    homePageId: Id.nullable().optional(),
  }),
  output: Portal,
  errors: {
    forbidden: 'no manage-settings in memberships',
    invalid_input:
      'fields[].path "domain": not a domain name, or not verified in Sites yet (the message says it must be verified first; the portal keeps its address); "emails.<email>.subject": empty; "emails.<email>.body": no {{ link }}',
  },
});

export const PortalPublish = contract({
  name: 'memberships.portal.publish',
  input: z.object({ published: z.boolean().optional() }),
  output: Portal,
  errors: { forbidden: 'no manage-settings in memberships' },
});

const HomeCourse = z.object({ id: Id, name: z.string(), description: z.string(), lessons: z.number().int(), completed: z.number().int(), nextLessonId: Maybe(Id) });
const Named = z.object({ id: Id, name: z.string() });

export const Home = z.object({
  portal: z.object({ id: Id, name: z.string(), url: Maybe(z.string()) }),
  member: z.object({ contactId: Id, name: Maybe(z.string()) }),
  parts: z.array(Part),
  courses: z.array(HomeCourse),
  communities: z.array(Named),
  pages: z.array(Named),
  events: z.array(z.object({ id: Id, name: z.string(), startsAt: Maybe(When) })),
  offers: z.array(Named),
  readOnly: z.boolean(),
  assistant: Maybe(z.object({ widgetKey: z.string() })).optional(),
  homePage: Maybe(z.object({ id: Id, name: z.string(), url: z.string(), expiresAt: When })),
});

export const PortalHome = contract({
  name: 'memberships.portal.home',
  input: z.object({}),
  output: Home,
  errors: { not_found: 'the portal is off or unpublished', forbidden: 'not a Member (a removed or deleted Member, or any principal but member)' },
});

export const PortalViewAs = contract({
  name: 'memberships.portal.view-as',
  input: z.object({ contactId: Id }),
  output: Home,
  errors: { forbidden: 'no view in memberships', not_found: 'not a Member, a Contact the caller may not see, or another Sub-account' },
});

export const PortalAssistantUpdate = contract({
  name: 'memberships.portal.assistant.update',
  input: z.object({ agentId: Id.nullable() }),
  output: Portal,
  errors: { forbidden: 'no manage-settings in memberships', not_found: 'no such Live AI agent in this Sub-account' },
});

export const PortalAssistantGet = contract({
  name: 'memberships.portal.assistant.get',
  input: z.object({ portal: z.string().optional() }),
  output: z.object({ widgetKey: z.string() }),
  errors: { not_found: 'the portal is unpublished or has no assistant' },
});

export const ChatMessage = z.object({ body: z.string(), from: z.enum(['visitor', 'staff', 'ai']), at: When, buttons: z.array(z.object({ text: z.string(), value: z.string() })).default([]) });

export const MemberChatWrite = contract({
  name: 'live-chat.member.write',
  input: z.object({ widgetKey: z.string(), body: z.string() }),
  output: z.object({ messageId: Id, at: When }),
  errors: { forbidden: 'not a signed-in Member', not_found: 'no such widget here' },
});

export const MemberChatRead = contract({
  name: 'live-chat.member.read',
  input: z.object({ widgetKey: z.string() }),
  output: z.object({ messages: z.array(ChatMessage), typing: z.boolean(), aiNotice: z.boolean() }),
  errors: { forbidden: 'not a signed-in Member' },
});

export const Profile = z.object({ timeZone: Maybe(z.string()), showMature: z.boolean() });

export const PortalProfileGet = contract({
  name: 'memberships.portal.profile.get',
  input: z.object({}),
  output: Profile,
  errors: { forbidden: 'not a signed-in Member', not_found: 'no published portal' },
});

export const PortalProfileUpdate = contract({
  name: 'memberships.portal.profile.update',
  input: z.object({ timeZone: TimeZone.nullable().optional(), showMature: z.boolean().optional() }),
  output: Profile,
  errors: { forbidden: 'not a signed-in Member', invalid_input: 'fields[].path "timeZone": not a named zone', not_found: 'no published portal' },
});

export const MEMBER_STATUSES = ['invited', 'active', 'removed', 'deleted'] as const;
export const Member = z.object({
  contactId: Id,
  name: Maybe(z.string()),
  status: z.enum(MEMBER_STATUSES),
  invitedAt: Maybe(When),
  joinedAt: Maybe(When),
  removedAt: Maybe(When),
});

export const MembersInvite = contract({
  name: 'memberships.members.invite',
  input: z.object({ contactIds: z.array(Id).min(1), offerIds: z.array(Id).optional() }),
  output: z.object({
    members: z.array(Member),
    alreadyMembers: z.array(Id),
    message: Maybe(z.string()),
  }),
  errors: {
    forbidden: 'no create in memberships',
    invalid_input: 'fields[].path "contactIds": a Contact with neither an email nor a phone (nothing is written); "offerIds": a draft Offer',
    not_found: 'a Contact missing, hidden by the Role, or in another Sub-account',
    approval_required: 'an internal agent inviting more than BULK_LIMIT (a bulk send)',
  },
});

export const MembersList = contract({
  name: 'memberships.members.list',
  input: z.object({ status: z.enum(MEMBER_STATUSES).optional(), includeRemoved: z.boolean().optional(), offerId: Id.optional() }),
  output: z.object({ members: z.array(Member) }),
  errors: { forbidden: 'no view in memberships' },
});

export const MembersGet = contract({
  name: 'memberships.members.get',
  input: z.object({ contactId: Id }),
  output: Member,
  errors: { forbidden: 'no view in memberships', not_found: 'not a Member (or removed), hidden, or in another Sub-account' },
});

export const MembersRemove = contract({
  name: 'memberships.members.remove',
  input: z.object({ contactIds: z.array(Id).min(1), cancelSubscriptionIds: z.array(Id).optional() }),
  output: z.object({ members: z.array(Member), subscriptions: z.array(z.object({ id: Id, contactId: Id, offerId: Maybe(Id), cancelled: z.boolean() })).optional() }),
  errors: {
    forbidden: 'no delete in memberships',
    not_found: 'not a Member (removed already: the message says so), hidden, or in another Sub-account',
    approval_required: 'an internal agent removing more than BULK_LIMIT',
  },
});

export const LinksResend = contract({
  name: 'memberships.links.resend',
  input: z.object({ contactId: Id }),
  output: z.object({ contactId: Id, purpose: z.enum(['invite', 'sign-in']) }),
  errors: { forbidden: 'no create in memberships', not_found: 'not a Member' },
});

export const MembersDeleteSelf = contract({
  name: 'memberships.members.delete-self',
  input: z.object({ password: z.string().optional(), portal: z.string().optional(), email: z.string().optional(), code: z.string().optional() }),
  output: z.object({ deleted: z.literal(true), kept: z.array(z.string()), ending: z.array(z.object({ subscriptionId: Id, offerId: Maybe(Id), offerName: Maybe(z.string()) })).optional() }),
  errors: { unauthenticated: 'a wrong password or code; nothing is deleted', invalid_input: 'neither a password nor a code' },
});

export const MembersDeleteSelfPreview = contract({
  name: 'memberships.members.delete-self.preview',
  input: z.object({}),
  output: z.object({ ending: z.array(z.object({ subscriptionId: Id, offerId: Maybe(Id), offerName: Maybe(z.string()) })), kept: z.array(z.string()) }),
  errors: {},
});

export const AuthDeleteCode = contract({
  name: 'memberships.auth.delete-code',
  input: z.object({ portal: z.string(), email: z.string() }),
  output: z.object({ requested: z.literal(true) }),
  errors: {},
});

export const ErasureRequest = z.object({
  id: Id,
  contactId: Id,
  status: z.enum(['open', 'completed', 'declined']),
  deadline: When,
  reason: Maybe(z.string()),
});

export const ErasureRequestsList = contract({
  name: 'memberships.erasure-requests.list',
  input: z.object({ status: z.enum(['open', 'completed', 'declined']).optional() }),
  output: z.object({ requests: z.array(ErasureRequest) }),
  errors: { forbidden: 'no view in contacts' },
});

export const ErasureRequestsDecide = contract({
  name: 'memberships.erasure-requests.decide',
  input: z.object({ id: Id, action: z.enum(['complete', 'decline']), reason: z.string().optional() }),
  output: z.object({ id: Id, status: z.enum(['completed', 'declined']) }),
  errors: { forbidden: 'no delete in contacts', invalid_input: 'fields[].path "reason": declining needs a reason', not_found: 'missing or in another Sub-account', approval_required: 'an internal agent completing one (an erasure)' },
});

export const AuthSignIn = contract({
  name: 'memberships.auth.sign-in',
  input: z.object({ portal: z.string(), email: z.string().optional(), password: z.string().optional(), link: z.string().optional(), newPassword: z.string().optional(), authRequest: z.string().optional() }),
  output: z.object({ contactId: Id, subject: z.string(), signedIn: z.literal(true), callbackUrl: Maybe(z.string()).optional() }),
  errors: {
    unauthenticated: 'a wrong password, an unknown address, a used or lapsed link, or a removed Member: all alike',
    quota_exceeded: 'too many wrong passwords for the address: paused for a while',
    invalid_input: 'neither a password nor a link',
  },
});

export const AuthMagicLink = contract({
  name: 'memberships.auth.magic-link',
  input: z.object({ portal: z.string(), email: z.string() }),
  output: z.object({ requested: z.literal(true) }),
  errors: {},
});

export const AuthResetPassword = contract({
  name: 'memberships.auth.reset-password',
  input: z.object({ portal: z.string(), email: z.string() }),
  output: z.object({ requested: z.literal(true) }),
  errors: {},
});

export const Plan = z.object({
  id: Id,
  offerId: Id,
  name: z.string(),
  amount: Money,
  recurring: Maybe(z.object({ interval: z.enum(['day', 'week', 'month', 'year']), every: z.number().int() })),
  trialDays: z.number().int(),
  status: z.enum(['on-sale', 'withdrawn']),
});

export const Offer = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  status: z.enum(['draft', 'published']),
  items: z.array(Item),
  paid: z.boolean(),
  plans: z.array(Plan),
  opensAt: Maybe(When),
  closesAt: Maybe(When),
  accessDays: Maybe(z.number().int()),
  hidden: z.boolean(),
  paymentAccountId: Maybe(Id),
  physical: z.boolean(),
  version: z.number().int(),
});

const PlanInput = z.object({
  name: z.string().optional(),
  amount: Money,
  recurring: z.object({ interval: z.enum(['day', 'week', 'month', 'year']), every: z.number().int().optional() }).nullable().optional(),
  trialDays: z.number().int().optional(),
});

export const OffersCreate = contract({
  name: 'memberships.offers.create',
  input: z.object({
    name: z.string(),
    description: z.string().optional(),
    items: z.array(Item).optional(),
    plans: z.array(PlanInput).optional(),
    opensAt: When.nullable().optional(),
    closesAt: When.nullable().optional(),
    accessDays: z.number().int().nullable().optional(),
    hidden: z.boolean().optional(),
    physical: z.boolean().optional(),
  }),
  output: Offer,
  errors: { forbidden: 'no create in memberships', invalid_input: 'fields[].path "name": empty or taken; "items": an item missing or in another Sub-account; "plans": a bad amount' },
});

export const OffersUpdate = contract({
  name: 'memberships.offers.update',
  input: z.object({
    id: Id,
    name: z.string().optional(),
    description: z.string().optional(),
    items: z.array(Item).optional(),
    addItems: z.array(Item).optional(),
    removeItems: z.array(Item).optional(),
    opensAt: When.nullable().optional(),
    closesAt: When.nullable().optional(),
    accessDays: z.number().int().nullable().optional(),
    hidden: z.boolean().optional(),
    physical: z.boolean().optional(),
    paymentAccountId: Id.nullable().optional(),
    upsellOfferId: Id.nullable().optional(),
  }),
  output: Offer,
  errors: {
    forbidden: 'no edit in memberships',
    not_found: 'missing or in another Sub-account',
    approval_required: 'an internal agent changing its Payment account',
  },
});

export const OffersPublish = contract({
  name: 'memberships.offers.publish',
  input: z.object({ id: Id, published: z.boolean().optional() }),
  output: Offer,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account', invalid_input: 'a paid Offer with no Payment account or no plan on sale (the message says which)' },
});

export const OffersGet = contract({ name: 'memberships.offers.get', input: z.object({ id: Id }), output: Offer, errors: { forbidden: 'no view in memberships', not_found: 'missing or in another Sub-account' } });

export const OffersList = contract({
  name: 'memberships.offers.list',
  input: z.object({ status: z.enum(['draft', 'published']).optional() }),
  output: z.object({ offers: z.array(Offer) }),
  errors: { forbidden: 'no view in memberships' },
});

export const PlansCreate = contract({
  name: 'memberships.offers.plans.create',
  input: PlanInput.extend({ offerId: Id }),
  output: Plan,
  errors: { forbidden: 'no edit in memberships', not_found: 'no such Offer', invalid_input: 'fields[].path "amount": negative, or a currency other than the Offer\'s' },
});

export const PlansUpdate = contract({
  name: 'memberships.offers.plans.update',
  input: z.object({ id: Id, name: z.string().optional(), amount: Money.optional(), trialDays: z.number().int().optional(), onSale: z.boolean().optional() }),
  output: Plan,
  errors: { forbidden: 'no edit in memberships', not_found: 'no such plan' },
});

export const PlansWithdraw = contract({
  name: 'memberships.offers.plans.withdraw',
  input: z.object({ id: Id, delete: z.boolean().optional() }),
  output: Plan,
  errors: { forbidden: 'no edit in memberships', not_found: 'no such plan', invalid_input: 'the last plan on sale of a published paid Offer' },
});

export const ENTITLEMENT_SOURCES = ['hand', 'purchase', 'workflow', 'import', 'store', 'level', 'app'] as const;
export const ENTITLEMENT_STATUSES = ['active', 'scheduled', 'expired', 'revoked', 'refunded', 'removed', 'deleted', 'cancelled'] as const;
export const Entitlement = z.object({
  id: Id,
  contactId: Id,
  offerId: Maybe(Id),
  offerName: Maybe(z.string()),
  item: Maybe(Item),
  source: z.enum(ENTITLEMENT_SOURCES),
  grantedBy: Maybe(Actor),
  status: z.enum(ENTITLEMENT_STATUSES),
  startsAt: When,
  endsAt: Maybe(When),
  endedAt: Maybe(When),
  paid: z.boolean(),
  subscriptionId: Maybe(Id).optional(),
});

export const EntitlementsGrant = contract({
  name: 'memberships.entitlements.grant',
  input: z.object({ offerId: Id, contactIds: z.array(Id).min(1), endsAt: When.optional(), startedAt: When.optional() }),
  output: z.object({ entitlements: z.array(Entitlement), alreadyHeld: z.array(Id), message: Maybe(z.string()) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'an Offer or Contact missing or in another Sub-account', invalid_input: 'fields[].path "offerId": a draft Offer' },
});

export const EntitlementsRevoke = contract({
  name: 'memberships.entitlements.revoke',
  input: z.object({ offerId: Id, contactIds: z.array(Id).min(1) }),
  output: z.object({ entitlements: z.array(Entitlement) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'no such Offer, or the Contact holds none', approval_required: 'an internal agent revoking from more than BULK_LIMIT' },
});

export const EntitlementsList = contract({
  name: 'memberships.entitlements.list',
  input: z.object({ contactId: Id.optional(), offerId: Id.optional(), includeEnded: z.boolean().optional() }),
  output: z.object({ entitlements: z.array(Entitlement) }),
  errors: { forbidden: 'no view in memberships' },
});

export const CheckoutStart = contract({
  name: 'memberships.checkout.start',
  input: z.object({ portal: z.string().optional(), offerId: Id, planId: Id.optional(), customer: z.object({ email: z.string(), firstName: z.string().optional(), lastName: z.string().optional(), phone: z.string().optional(), address: z.object({ lines: z.array(z.string()), city: z.string(), region: z.string().nullable().optional(), postalCode: z.string().nullable().optional(), country: z.string() }).optional() }).optional(), couponCode: z.string().optional() }),
  output: z.object({
    checkoutId: Id, offerId: Id, planId: Id, checkout: z.record(z.string(), z.unknown()),
    upsell: Maybe(z.object({ offerId: Id, name: z.string(), planId: Id, priceId: Id })).optional(),
  }),
  errors: { not_found: 'no such published Offer or plan on sale', invalid_input: 'a free Offer, a withdrawn plan, or no Payment account' },
});

export const UpsellAccept = contract({
  name: 'payments.upsells.accept',
  input: z.object({ checkoutId: Id, priceId: Id.optional(), quantity: z.number().int().optional() }),
  output: z.object({ order: z.record(z.string(), z.unknown()), payment: z.record(z.string(), z.unknown()).nullable(), subscriptionId: Maybe(Id) }),
  errors: { not_found: 'no such paid checkout', invalid_input: 'past the hour after paying, or no upsell offered' },
});

export const SURFACES = ['web', 'ios-neutral', 'android-neutral', 'ios-branded', 'android-branded'] as const;

export const CatalogueList = contract({
  name: 'memberships.catalogue.list',
  input: z.object({ surface: z.enum(SURFACES).optional() }),
  output: z.object({
    offers: z.array(
      z.object({
        id: Id,
        name: z.string(),
        description: z.string(),
        items: z.array(Item),
        held: z.boolean(),
        paid: z.boolean(),
        plans: z.array(z.object({ id: Id, name: z.string(), amount: Money, recurring: Maybe(z.object({ interval: z.enum(['day', 'week', 'month', 'year']), every: z.number().int() })) })),
        canBuy: z.boolean(),
      }),
    ),
    someOnTheWeb: z.boolean(),
  }),
  errors: { not_found: 'the catalogue part is off, or the portal unpublished' },
});

export const MemberPage = z.object({
  id: Id,
  name: z.string(),
  projectId: Id,
  pageId: Id,
  offerIds: z.array(Id),
  status: z.enum(['draft', 'published']),
  url: Maybe(z.string()),
  publishedAt: Maybe(When),
  version: z.number().int(),
});

export const PagesCreate = contract({
  name: 'memberships.pages.create',
  input: z.object({ name: z.string(), offerIds: z.array(Id).optional(), projectId: Id.optional(), pageId: Id.optional() }),
  output: MemberPage,
  errors: { forbidden: 'no create in memberships', not_found: 'an Offer or page missing' },
});

export const PagesPublish = contract({
  name: 'memberships.pages.publish',
  input: z.object({ id: Id, offerIds: z.array(Id).optional() }),
  output: MemberPage,
  errors: { forbidden: 'no publish in memberships', not_found: 'missing or in another Sub-account' },
});

export const PagesUnpublish = contract({
  name: 'memberships.pages.unpublish',
  input: z.object({ id: Id }),
  output: MemberPage,
  errors: { forbidden: 'no publish in memberships', not_found: 'missing or in another Sub-account' },
});

export const PagesList = contract({
  name: 'memberships.pages.list',
  input: z.object({ status: z.enum(['draft', 'published']).optional() }),
  output: z.object({ pages: z.array(MemberPage) }),
  errors: { forbidden: 'no view in memberships' },
});

export const PagesOpen = contract({
  name: 'memberships.pages.open',
  input: z.object({ id: Id }),
  output: z.object({ id: Id, name: z.string(), url: z.string(), expiresAt: When }),
  errors: { not_found: 'not opened to this Member (no entitlement, unpublished, or missing), exactly as for a missing id' },
});

export const Lesson = z.object({
  id: Id,
  moduleId: Id,
  name: z.string(),
  position: z.number().int(),
  kind: z.enum(LESSON_KINDS),
  body: z.string(),
  videoId: Maybe(Id),
  fileIds: z.array(Id),
  pageId: Maybe(Id),
  release: Release,
  quiz: Maybe(Quiz),
});

export const Course = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  status: z.enum(['draft', 'published']),
  comments: z.boolean(),
  certificateTemplateId: Maybe(Id),
  modules: z.array(z.object({ id: Id, name: z.string(), position: z.number().int(), release: Release, lessons: z.array(Lesson) })),
  lessonCount: z.number().int(),
  deletedAt: Maybe(When),
  version: z.number().int(),
});

const LessonInput = z.object({
  name: z.string(),
  kind: z.enum(LESSON_KINDS).optional(),
  body: z.string().optional(),
  videoId: Id.nullable().optional(),
  fileIds: z.array(Id).optional(),
  pageId: Id.nullable().optional(),
  release: Release.optional(),
  quiz: Quiz.nullable().optional(),
  assignment: z.object({ instructions: z.string().optional() }).nullable().optional(),
});

export const CoursesCreate = contract({
  name: 'memberships.courses.create',
  input: z.object({
    name: z.string(),
    description: z.string().optional(),
    comments: z.boolean().optional(),
    autoAdvance: z.boolean().optional(),
    modules: z.array(z.object({ name: z.string(), release: Release.optional(), lessons: z.array(LessonInput).optional() })).optional(),
  }),
  output: Course,
  errors: { forbidden: 'no create in memberships', invalid_input: 'fields[].path "name": empty; a lesson\'s video or file missing' },
});

export const CoursesUpdate = contract({
  name: 'memberships.courses.update',
  input: z.object({
    id: Id,
    name: z.string().optional(),
    description: z.string().optional(),
    comments: z.boolean().optional(),
    autoAdvance: z.boolean().optional(),
    certificateTemplateId: Id.nullable().optional(),
    operations: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
  output: Course,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account', invalid_input: 'an operation naming a module or lesson of another course' },
});

export const CoursesPublish = contract({
  name: 'memberships.courses.publish',
  input: z.object({ id: Id, published: z.boolean().optional() }),
  output: Course,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account', invalid_input: 'a course with no lesson' },
});

export const CoursesDelete = contract({
  name: 'memberships.courses.delete',
  input: z.object({ id: Id }),
  output: z.object({ id: Id, kind: z.enum(['course', 'module', 'lesson']), deletedAt: When }),
  errors: { forbidden: 'no delete in memberships', not_found: 'missing or in another Sub-account' },
});

export const CoursesExport = contract({
  name: 'memberships.courses.export',
  input: z.object({ id: Id }),
  output: z.object({ id: Id, definition: z.unknown() }),
  errors: { forbidden: 'no view in memberships', not_found: 'missing or in another Sub-account' },
});

export const CoursesCopy = contract({
  name: 'memberships.courses.copy',
  input: z.object({ id: Id.optional(), definition: z.unknown().optional(), name: z.string().optional(), into: Id.optional() }),
  output: Course.extend({ notCopied: z.array(z.object({ lesson: z.string(), what: z.string(), name: z.string(), why: z.string() })), parts: z.record(z.string(), Id) }),
  errors: { forbidden: 'no create in memberships', not_found: 'the course is missing or in another Sub-account', invalid_input: 'neither id nor definition' },
});

export const CoursesGet = contract({ name: 'memberships.courses.get', input: z.object({ id: Id }), output: Course, errors: { forbidden: 'no view in memberships', not_found: 'missing or in another Sub-account' } });

export const CoursesList = contract({
  name: 'memberships.courses.list',
  input: z.object({ status: z.enum(['draft', 'published']).optional() }),
  output: z.object({ courses: z.array(Course) }),
  errors: { forbidden: 'no view in memberships' },
});

export const ScheduleUpdate = contract({
  name: 'memberships.courses.schedule.update',
  input: z.object({ id: Id, release: Release }),
  output: z.object({ id: Id, kind: z.enum(['module', 'lesson']), release: Release }),
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account', invalid_input: 'fields[].path "release": a lesson it waits on in another course, or itself' },
});

export const LessonsUnlock = contract({
  name: 'memberships.lessons.unlock',
  input: z.object({ id: Id, contactId: Id }),
  output: z.object({ contactId: Id, lessonIds: z.array(Id) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'missing, not a Member holding the course, or in another Sub-account' },
});

export const LessonsGet = contract({
  name: 'memberships.lessons.get',
  input: z.object({ id: Id }),
  output: z.object({
    id: Id,
    courseId: Id,
    name: z.string(),
    kind: z.enum(LESSON_KINDS),
    body: z.string(),
    videoId: Maybe(Id),
    quiz: Maybe(z.object({ questions: z.array(z.strictObject({ id: z.string(), text: z.string(), choices: z.array(z.string()), multiple: z.boolean() })), passPercent: z.number().int(), retakes: z.number().int() })),
    completedAt: Maybe(When),
    comments: z.boolean(),
    attempt: Maybe(
      z.object({
        attempt: z.number().int(),
        kind: z.enum(['quiz', 'assignment']),
        status: z.enum(['marked', 'submitted', 'approved', 'rejected']),
        scorePercent: z.number().int().nullable(),
        passed: z.boolean().nullable(),
        comment: z.string().nullable(),
        reviewedAt: z.string().nullable(),
        submittedAt: When,
      }),
    ),
  }),
  errors: { not_found: 'not opened to this Member (no entitlement, ended, or not yet released), exactly as for a missing id' },
});

export const ProgressUpdate = contract({
  name: 'memberships.progress.update',
  input: z.object({ lessonId: Id, completed: z.boolean().optional(), positionSeconds: z.number().int().optional(), videoEnded: z.boolean().optional() }),
  output: z.object({ lessonId: Id, completed: z.boolean(), courseCompleted: z.boolean(), progress: z.object({ completed: z.number().int(), lessons: z.number().int() }), nextLessonId: Maybe(Id) }),
  errors: { not_found: 'a lesson not opened to the Member', forbidden: 'any principal but member (a staff view as member is read-only)' },
});

export const ProgressGet = contract({
  name: 'memberships.progress.get',
  input: z.object({ courseId: Id.optional(), contactId: Id.optional() }),
  output: z.object({
    contactId: Id,
    courses: z.array(
      z.object({
        id: Id,
        name: z.string(),
        lessons: z.number().int(),
        completed: z.number().int(),
        completedAt: Maybe(When),
        modules: z.array(z.object({ id: Id, name: z.string(), lessons: z.array(z.object({ id: Id, name: z.string(), open: z.boolean(), opensAt: Maybe(When), waitingFor: Maybe(z.string()), completedAt: Maybe(When) })) })),
      }),
    ),
  }),
  errors: { forbidden: 'no view in memberships', not_found: 'not a Member, or a course they do not hold' },
});

export const AssessmentsUpdate = contract({
  name: 'memberships.assessments.update',
  input: z.object({ lessonId: Id, quiz: Quiz.nullable().optional(), assignment: z.object({ instructions: z.string().optional() }).nullable().optional() }),
  output: z.object({ lessonId: Id, quiz: Maybe(Quiz), assignment: Maybe(z.object({ instructions: z.string() })) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account' },
});

export const Attempt = z.object({
  id: Id,
  contactId: Id,
  lessonId: Id,
  kind: z.enum(['quiz', 'assignment']),
  attempt: z.number().int(),
  scorePercent: Maybe(z.number()),
  passed: Maybe(z.boolean()),
  status: z.enum(['marked', 'submitted', 'approved', 'rejected']),
  comment: Maybe(z.string()),
  retakesLeft: Maybe(z.number().int()),
  createdAt: When,
});

export const AssessmentsSubmit = contract({
  name: 'memberships.assessments.submit',
  input: z.object({ lessonId: Id, answers: z.record(z.string(), z.union([z.number().int(), z.array(z.number().int())])).optional(), fileIds: z.array(Id).optional(), text: z.string().optional() }),
  output: Attempt,
  errors: { not_found: 'a lesson not opened to the Member', forbidden: 'no retakes left (the message says how to ask for more)' },
});

export const AssignmentsReview = contract({
  name: 'memberships.assignments.review',
  input: z.object({ id: Id, approve: z.boolean(), comment: z.string().optional() }),
  output: Attempt,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account' },
});

export const CoursesGenerate = contract({
  name: 'memberships.courses.generate',
  input: z.object({ description: z.string(), lessons: z.number().int().min(1).optional(), quizzes: z.boolean().optional() }),
  output: Course,
  errors: {
    forbidden: 'no create in memberships',
    quota_exceeded: 'the Wallet is short (the message says how to fund it); nothing is generated or charged',
    approval_required: "an internal agent past its Grant's spending cap",
    internal: 'the generation failed: nothing saved, the Reservation released, try again',
  },
});

export const VIDEO_STATUSES = ['uploading', 'processing', 'ready', 'failed'] as const;
export const Caption = z.object({ language: z.string(), label: z.string(), status: z.enum(['draft', 'published']), source: z.enum(['upload', 'generated']) });
export const Video = z.object({
  id: Id,
  name: z.string(),
  status: z.enum(VIDEO_STATUSES),
  failure: Maybe(z.string()),
  sizeBytes: z.number().int(),
  durationSeconds: Maybe(z.number()),
  renditions: z.array(z.object({ name: z.string(), height: z.number().int(), width: z.number().int(), bandwidth: z.number().int() })),
  captions: z.array(Caption),
  createdAt: When,
  deletedAt: Maybe(When),
});

export const VideosUpload = contract({
  name: 'memberships.videos.upload',
  input: z.object({ name: z.string(), contentType: z.string().optional(), contentBase64: z.string() }),
  output: Video,
  errors: { forbidden: 'no create in memberships', invalid_input: 'fields[].path "contentBase64": not a video, or past the size limit' },
});

export const VideosGet = contract({ name: 'memberships.videos.get', input: z.object({ id: Id }), output: Video, errors: { forbidden: 'no view in memberships', not_found: 'missing or in another Sub-account' } });

export const VideosList = contract({ name: 'memberships.videos.list', input: z.object({}), output: z.object({ videos: z.array(Video) }), errors: { forbidden: 'no view in memberships' } });

export const VideosDelete = contract({
  name: 'memberships.videos.delete',
  input: z.object({ id: Id }),
  output: Video,
  errors: { forbidden: 'no delete in memberships', not_found: 'missing or in another Sub-account' },
});

export const Stream = z.object({
  videoId: Id,
  url: z.string(),
  query: z.string(),
  expiresAt: When,
  captions: z.array(z.object({ language: z.string(), label: z.string(), url: z.string() })),
  session: z.string(),
});

export const VideosStream = contract({
  name: 'memberships.videos.stream',
  input: z.object({ lessonId: Id }),
  output: Stream,
  errors: { not_found: 'a lesson not open to the Member now, or one with no ready video' },
});

export const VideosPreview = contract({
  name: 'memberships.videos.preview',
  input: z.object({ id: Id }),
  output: Stream,
  errors: { forbidden: 'no view in memberships', not_found: 'missing, not ready, or in another Sub-account' },
});

export const VideosEvents = contract({
  name: 'memberships.videos.events',
  input: z.object({ videoId: Id, session: z.string(), events: z.array(z.object({ kind: z.enum(['play', 'progress', 'seek', 'ended']), positionSeconds: z.number() })) }),
  output: z.object({ accepted: z.number().int(), lessonCompleted: z.boolean() }),
  errors: { not_found: 'a session of another Member, video or lesson, or a lapsed one' },
});

export const CaptionsUpload = contract({
  name: 'memberships.videos.captions.upload',
  input: z.object({ videoId: Id, language: z.string(), label: z.string().optional(), text: z.string() }),
  output: Video,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account', invalid_input: 'fields[].path "text": not a caption file (the message names the first bad line); published captions stay' },
});

export const CaptionsGenerate = contract({
  name: 'memberships.videos.captions.generate',
  input: z.object({ videoId: Id, language: z.string().optional(), label: z.string().optional() }),
  output: Video,
  errors: {
    forbidden: 'no edit in memberships',
    quota_exceeded: 'the Wallet is short; nothing is generated or charged',
    approval_required: "an internal agent past its Grant's spending cap",
  },
});

export const CaptionsPublish = contract({
  name: 'memberships.videos.captions.publish',
  input: z.object({ videoId: Id, language: z.string().optional() }),
  output: Video,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing, or no draft in that language' },
});

export const VideoAnalytics = contract({
  name: 'memberships.videos.analytics.get',
  input: z.object({ videoId: Id.optional(), lessonId: Id.optional(), contactId: Id.optional() }),
  output: z.object({
    starts: z.number().int(),
    completions: z.number().int(),
    averageWatchedPercent: z.number(),
    dropOff: z.array(z.object({ fromPercent: z.number().int(), viewers: z.number().int() })),
    rewatches: z.number().int(),
    history: z.array(z.object({ videoId: Id, lessonId: Maybe(Id), watchedPercent: z.number(), finished: z.boolean(), lastAt: When })),
  }),
  errors: { forbidden: 'no view in memberships', not_found: 'missing or in another Sub-account' },
});

export const Channel = z.object({
  id: Id,
  communityId: Id,
  name: z.string(),
  description: z.string(),
  kind: z.enum(['open', 'private', 'announcement']),
  premium: z.boolean(),
  memberIds: z.array(Id),
  position: z.number().int(),
});

export const JoinQuestion = z.object({ key: z.string(), label: z.string(), type: z.enum(['text', 'choice', 'checkbox']), required: z.boolean().optional(), multiline: z.boolean().optional(), options: z.array(z.string()).optional() });
const JoinQuestionsIn = z.array(z.union([z.string(), JoinQuestion]));
const JoinAnswers = z.union([z.array(z.string()), z.record(z.string(), z.union([z.string(), z.array(z.string()), z.boolean()]))]);

export const Community = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  joinPolicy: z.enum(['invite', 'request', 'open']),
  questions: z.array(z.string()),
  fields: z.array(JoinQuestion),
  listed: z.boolean(),
  allowDms: z.boolean(),
  terms: z.string(),
  ownerId: Maybe(Id),
  hostIds: z.array(Id),
  mature: z.boolean(),
  channels: z.array(Channel),
  version: z.number().int(),
});

export const CommunitiesCreate = contract({
  name: 'memberships.communities.create',
  input: z.object({ name: z.string(), description: z.string().optional(), joinPolicy: z.enum(['invite', 'request', 'open']).optional(), questions: JoinQuestionsIn.optional(), allowDms: z.boolean().optional(), terms: z.string().optional() }),
  output: Community,
  errors: { forbidden: 'no create in memberships', invalid_input: 'fields[].path "name": empty, or another community of this Sub-account has it' },
});

export const CommunitiesUpdate = contract({
  name: 'memberships.communities.update',
  input: z.object({ id: Id, name: z.string().optional(), description: z.string().optional(), listed: z.boolean().optional(), joinPolicy: z.enum(['invite', 'request', 'open']).optional(), questions: JoinQuestionsIn.optional(), allowDms: z.boolean().optional(), terms: z.string().optional(), ownerId: Id.optional(), hostIds: z.array(Id).optional(), mature: z.boolean().optional() }),
  output: Community,
  errors: { forbidden: 'no edit in memberships (ownership: only the owner or an Admin)', not_found: 'missing or in another Sub-account' },
});

export const CommunitiesGet = contract({ name: 'memberships.communities.get', input: z.object({ id: Id }), output: Community, errors: { forbidden: 'no view in memberships', not_found: 'missing or in another Sub-account' } });
export const CommunitiesList = contract({ name: 'memberships.communities.list', input: z.object({}), output: z.object({ communities: z.array(Community) }), errors: { forbidden: 'no view in memberships' } });

export const CommunitiesMembers = contract({
  name: 'memberships.communities.members',
  input: z.object({ id: Id, status: z.enum(['requested', 'active', 'left', 'banned', 'declined']).optional() }),
  output: z.object({ members: z.array(z.object({ contactId: Id, name: Maybe(z.string()), status: z.string(), answers: z.array(z.object({ question: z.string(), answer: z.string() })), joinedAt: Maybe(When) })) }),
  errors: { forbidden: 'no view in memberships', not_found: 'missing or in another Sub-account' },
});

export const CommunitiesJoin = contract({
  name: 'memberships.communities.join',
  input: z.object({ id: Id, answers: JoinAnswers.optional() }),
  output: z.object({ communityId: Id, status: z.enum(['requested', 'active']) }),
  errors: { not_found: 'a community this Member may not see (invite only, banned)', forbidden: 'a group taking Members by invitation only', invalid_input: 'fields[].path "answers.<key>": a required question unanswered, an answer that does not fit its question, or a key the group does not ask' },
});

export const JoinRequestsDecide = contract({
  name: 'memberships.join-requests.decide',
  input: z.object({ communityId: Id, contactId: Id, approve: z.boolean() }),
  output: z.object({ communityId: Id, contactId: Id, status: z.enum(['active', 'declined']) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'no such request' },
});

export const CommunitiesLeave = contract({
  name: 'memberships.communities.leave',
  input: z.object({ id: Id }),
  output: z.object({ communityId: Id, status: z.literal('left') }),
  errors: { not_found: 'not in it' },
});

export const CommunitiesOpen = contract({
  name: 'memberships.communities.open',
  input: z.object({ id: Id }),
  output: z.object({ id: Id, name: z.string(), terms: z.string(), termsAccepted: z.boolean(), channels: z.array(z.object({ id: Id, name: z.string(), kind: z.enum(['open', 'private', 'announcement']), locked: z.boolean() })) }),
  errors: { not_found: 'a community the Member is not in and no Offer opens' },
});

export const ChannelsCreate = contract({
  name: 'memberships.channels.create',
  input: z.object({ communityId: Id, name: z.string(), description: z.string().optional(), kind: z.enum(['open', 'private', 'announcement']).optional(), memberIds: z.array(Id).optional() }),
  output: Channel,
  errors: { forbidden: 'no edit in memberships', not_found: 'no such community', invalid_input: 'fields[].path "name": empty or taken in the community' },
});

export const ChannelsUpdate = contract({
  name: 'memberships.channels.update',
  input: z.object({ id: Id, name: z.string().optional(), description: z.string().optional(), kind: z.enum(['open', 'private', 'announcement']).optional(), memberIds: z.array(Id).optional(), addMemberIds: z.array(Id).optional(), removeMemberIds: z.array(Id).optional(), premium: z.boolean().optional() }),
  output: Channel,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account' },
});

export const ChannelsDelete = contract({
  name: 'memberships.channels.delete',
  input: z.object({ id: Id }),
  output: Channel,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing', invalid_input: "a community's last channel" },
});

export const Post = z.object({
  id: Id,
  kind: z.enum(['post', 'comment']),
  communityId: Maybe(Id),
  channelId: Maybe(Id),
  lessonId: Maybe(Id),
  parentId: Maybe(Id),
  author: z.object({ kind: z.enum(['member', 'user']), id: Id, badges: z.array(z.object({ id: Id, name: z.string(), icon: Maybe(z.string()) })).optional() }),
  body: z.string(),
  poll: Maybe(z.object({ question: z.string(), choices: z.array(z.object({ text: z.string(), votes: z.number().int() })), myVote: Maybe(z.number().int()) })),
  mature: z.boolean(),
  pinned: z.boolean(),
  commentsClosed: z.boolean(),
  status: z.enum(['visible', 'held', 'hidden', 'removed']),
  heldReason: Maybe(z.string()),
  reactions: z.record(z.string(), z.number().int()),
  createdAt: When,
  updatedAt: When,
});

export const PostsCreate = contract({
  name: 'memberships.posts.create',
  input: z.object({
    channelId: Id,
    body: z.string(),
    poll: z.object({ question: z.string().optional(), choices: z.array(z.string()) }).optional(),
    attachments: z.array(z.object({ kind: z.enum(['image', 'gif', 'voice', 'file']), fileId: Id })).optional(),
    mentions: z.array(z.object({ kind: z.enum(['member', 'channel', 'event', 'course']), id: Id })).optional(),
    mature: z.boolean().optional(),
    acceptTerms: z.boolean().optional(),
    email: z.boolean().optional(),
  }),
  output: Post,
  errors: { not_found: 'a channel the caller may not post in (locked, premium without the Offer, another community)', forbidden: 'an announcement channel for a Member; banned', invalid_input: 'fields[].path "acceptTerms": the community\'s terms not yet accepted' },
});

export const PostsUpdate = contract({
  name: 'memberships.posts.update',
  input: z.object({ id: Id, body: z.string().optional(), mature: z.boolean().optional(), pinned: z.boolean().optional(), commentsClosed: z.boolean().optional() }),
  output: Post,
  errors: { not_found: 'missing, or another Member\'s post', forbidden: 'pinning or closing as a Member' },
});

export const CommentsCreate = contract({
  name: 'memberships.comments.create',
  input: z.object({ postId: Id.optional(), lessonId: Id.optional(), parentId: Id.optional(), body: z.string(), acceptTerms: z.boolean().optional() }),
  output: Post,
  errors: { not_found: 'a post or lesson the caller may not see', forbidden: 'comments closed on the post, or off on the course' },
});

export const ReactionsSet = contract({
  name: 'memberships.reactions.set',
  input: z.object({ postId: Id, emoji: z.string().nullable() }),
  output: z.object({ postId: Id, emoji: Maybe(z.string()), reactions: z.record(z.string(), z.number().int()) }),
  errors: { not_found: 'a post the caller may not see' },
});

export const PostsList = contract({
  name: 'memberships.posts.list',
  input: z.object({ channelId: Id.optional(), lessonId: Id.optional(), limit: z.number().int().optional() }),
  output: z.object({ posts: z.array(Post.extend({ comments: z.array(Post) })) }),
  errors: { not_found: 'a channel or lesson the caller may not see' },
});

export const PostsSearch = contract({
  name: 'memberships.posts.search',
  input: z.object({ query: z.string(), communityId: Id.optional() }),
  output: z.object({ results: z.array(Post) }),
  errors: {},
});

export const ModerationRule = z.union([
  z.object({ id: z.string(), kind: z.literal('words'), words: z.array(z.string()), on: z.boolean() }),
  z.object({ id: z.string(), kind: z.literal('links-from-new-members'), days: z.number().int(), on: z.boolean() }),
]);

export const ModerationRulesUpdate = contract({
  name: 'memberships.moderation.rules.update',
  input: z.object({
    communityId: Id,
    rules: z.array(
      z.union([
        z.object({ id: z.string(), kind: z.literal('words'), words: z.array(z.string()), on: z.boolean().optional() }),
        z.object({ id: z.string(), kind: z.literal('links-from-new-members'), days: z.number().int(), on: z.boolean().optional() }),
      ]),
    ),
  }),
  output: z.object({ communityId: Id, rules: z.array(ModerationRule) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'no such community' },
});

export const ModerationRulesTest = contract({
  name: 'memberships.moderation.rules.test',
  input: z.object({ communityId: Id, text: z.string(), joinedDaysAgo: z.number().int().optional() }),
  output: z.object({ held: z.boolean(), rule: Maybe(z.string()), reason: Maybe(z.string()) }),
  errors: { forbidden: 'no view in memberships', not_found: 'no such community' },
});

export const ReportsCreate = contract({
  name: 'memberships.reports.create',
  input: z.object({ postId: Id.optional(), contactId: Id.optional(), dmId: Id.optional(), reason: z.enum(['harassment', 'spam', 'hate', 'violence', 'sexual', 'self-harm', 'other']), note: z.string().optional() }),
  output: z.object({ id: Id, received: z.literal(true) }),
  errors: { not_found: 'a post, Member or message the reporter may not see' },
});

export const Report = z.object({
  id: Id,
  communityId: Maybe(Id),
  target: z.object({ kind: z.enum(['post', 'member', 'dm']), id: Id }),
  reason: z.string(),
  note: Maybe(z.string()),
  status: z.enum(['open', 'dismissed', 'actioned']),
  createdAt: When,
  context: z.array(z.object({ id: Id, from: Id, body: z.string(), at: When })),
});

export const ReportsList = contract({
  name: 'memberships.reports.list',
  input: z.object({ status: z.enum(['open', 'dismissed', 'actioned']).optional(), communityId: Id.optional() }),
  output: z.object({ reports: z.array(Report) }),
  errors: { forbidden: 'no view in memberships' },
});

export const ReportsDecide = contract({
  name: 'memberships.reports.decide',
  input: z.object({ id: Id, action: z.enum(['dismiss', 'hide', 'ban']) }),
  output: z.object({ id: Id, status: z.enum(['open', 'dismissed', 'actioned']) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account' },
});

export const BlocksCreate = contract({
  name: 'memberships.blocks.create',
  input: z.object({ contactId: Id, blocked: z.boolean().optional() }),
  output: z.object({ contactId: Id, blocked: z.boolean() }),
  errors: { not_found: 'not a Member they share a community with' },
});

export const BansCreate = contract({
  name: 'memberships.bans.create',
  input: z.object({ communityId: Id, contactId: Id }),
  output: z.object({ communityId: Id, contactId: Id, status: z.literal('banned') }),
  errors: { forbidden: 'no edit in memberships', not_found: 'no such community or Member' },
});

export const PostsHide = contract({
  name: 'memberships.posts.hide',
  input: z.object({ id: Id, hidden: z.boolean().optional(), neutralOnly: z.boolean().optional() }),
  output: z.object({ id: Id, status: z.enum(['visible', 'held', 'hidden', 'removed']), hiddenFromNeutralApps: z.boolean() }),
  errors: { forbidden: 'no edit in memberships; an Operator within 24 hours or outside the neutral apps', not_found: 'missing or in another Sub-account' },
});

export const Dm = z.object({ id: Id, from: z.object({ kind: z.enum(['member', 'user']), id: Id }), to: Id, body: z.string(), at: When });

export const DmsSend = contract({
  name: 'memberships.dms.send',
  input: z.object({ toContactId: Id, body: z.string(), attachments: z.array(z.object({ kind: z.enum(['image', 'voice', 'file']), fileId: Id })).optional() }),
  output: Dm,
  errors: { not_found: 'not a Member of a shared community, blocked either way, or DMs off in every shared community' },
});

export const DmsList = contract({
  name: 'memberships.dms.list',
  input: z.object({ withContactId: Id.optional(), limit: z.number().int().optional() }),
  output: z.object({ messages: z.array(Dm) }),
  errors: {},
});

export const OnboardingStep = z.object({ id: z.string(), label: z.string(), kind: z.enum(['introduce', 'post', 'lesson', 'event', 'custom']), lessonId: Maybe(Id) });

export const WelcomeUpdate = contract({
  name: 'memberships.welcome.update',
  input: z.object({ communityId: Id, on: z.boolean().optional(), message: z.string().optional(), hostId: Id.nullable().optional(), steps: z.array(OnboardingStep.partial({ lessonId: true })).optional() }),
  output: z.object({ communityId: Id, on: z.boolean(), message: z.string(), hostId: Maybe(Id), steps: z.array(OnboardingStep) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'no such community' },
});

export const OnboardingGet = contract({
  name: 'memberships.onboarding.get',
  input: z.object({ communityId: Id }),
  output: z.object({ steps: z.array(z.object({ id: z.string(), label: z.string(), done: z.boolean() })), members: z.array(z.object({ contactId: Id, name: Maybe(z.string()), done: z.number().int(), finished: z.boolean() })) }),
  errors: { not_found: 'no such community, or one the Member is not in' },
});

export const PointsRules = z.object({
  post: z.number().int(),
  comment: z.number().int(),
  reactionReceived: z.number().int(),
  lessonCompleted: z.number().int(),
  quizPassed: z.number().int(),
  levels: z.array(z.object({ level: z.number().int(), points: z.number().int(), unlocks: z.array(Item) })),
});

export const PointsRulesUpdate = contract({
  name: 'memberships.points.rules.update',
  input: PointsRules.partial().extend({ levels: z.array(z.object({ level: z.number().int(), points: z.number().int(), unlocks: z.array(Item).optional() })).optional() }),
  output: PointsRules,
  errors: { forbidden: 'no edit in memberships', invalid_input: 'levels out of order' },
});

export const PointsAdjust = contract({
  name: 'memberships.points.adjust',
  input: z.object({ contactId: Id, points: z.number().int(), note: z.string().optional() }),
  output: z.object({ contactId: Id, balance: z.number().int(), level: z.number().int() }),
  errors: { forbidden: 'no edit in memberships', not_found: 'not a Member' },
});

export const LeaderboardsGet = contract({
  name: 'memberships.leaderboards.get',
  input: z.object({ period: z.enum(['7d', '30d', 'all']).optional(), communityId: Id.optional(), limit: z.number().int().optional() }),
  output: z.object({ period: z.enum(['7d', '30d', 'all']), leaders: z.array(z.object({ rank: z.number().int(), contactId: Id, name: Maybe(z.string()), points: z.number().int(), level: z.number().int() })), me: Maybe(z.object({ balance: z.number().int(), level: z.number().int(), rank: Maybe(z.number().int()) })) }),
  errors: {},
});

export const BadgeRule = z.union([
  z.object({ on: z.literal('course-completed'), courseId: Id.nullable().optional() }),
  z.object({ on: z.literal('level'), level: z.number().int() }),
  z.object({ on: z.literal('group-joined'), communityId: Id.nullable().optional() }),
]);
export const Badge = z.object({ id: Id, name: z.string(), description: z.string(), icon: Maybe(z.string()), rule: Maybe(BadgeRule), expiresDays: Maybe(z.number().int()) });
export const BadgeAward = z.object({ id: Id, badgeId: Id, contactId: Id, source: z.enum(['rule', 'hand', 'workflow']), awardedAt: When, expiresAt: Maybe(When) });

export const BadgesCreate = contract({
  name: 'memberships.badges.create',
  input: z.object({ name: z.string(), description: z.string().optional(), icon: z.string().optional(), rule: BadgeRule.optional(), expiresDays: z.number().int().optional() }),
  output: Badge,
  errors: { forbidden: 'no create in memberships', invalid_input: 'fields[].path "name": empty or taken' },
});

export const BadgesAward = contract({
  name: 'memberships.badges.award',
  input: z.object({ badgeId: Id, contactIds: z.array(Id).min(1) }),
  output: z.object({ awards: z.array(BadgeAward), alreadyHeld: z.array(Id), message: Maybe(z.string()) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'no such badge or Member' },
});

export const BadgesRevoke = contract({
  name: 'memberships.badges.revoke',
  input: z.object({ badgeId: Id, contactId: Id }),
  output: z.object({ badgeId: Id, contactId: Id, held: z.literal(false) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'no such badge, or not held' },
});

export const BadgesList = contract({
  name: 'memberships.badges.list',
  input: z.object({ contactIds: z.array(Id).optional() }),
  output: z.object({ badges: z.array(Badge), awards: z.array(BadgeAward) }),
  errors: {},
});

export const Location = z.union([z.object({ kind: z.literal('live') }), z.object({ kind: z.literal('venue'), venue: z.string() })]);
export const Repeat = z.object({ every: z.enum(['day', 'week', 'month']), until: When.nullable().optional() });
export const MemberEvent = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  status: z.enum(['scheduled', 'cancelled']),
  communityId: Maybe(Id),
  offerId: Maybe(Id),
  startsAt: When,
  endsAt: When,
  timeZone: z.string(),
  repeat: Maybe(Repeat),
  location: Location,
  recordingVideoIds: z.array(Id),
});

export const EventsCreate = contract({
  name: 'memberships.events.create',
  input: z.object({ name: z.string(), description: z.string().optional(), communityId: Id.optional(), offerId: Id.optional(), startsAt: When, endsAt: When, timeZone: TimeZone, repeat: Repeat.optional(), location: Location.optional() }),
  output: MemberEvent,
  errors: { forbidden: 'no create in memberships', invalid_input: 'fields[].path "endsAt": before startsAt; "timeZone": not a named zone', not_found: 'no such community or Offer' },
});

export const EventsUpdate = contract({
  name: 'memberships.events.update',
  input: z.object({ id: Id, name: z.string().optional(), description: z.string().optional(), startsAt: When.optional(), endsAt: When.optional(), timeZone: TimeZone.optional(), repeat: Repeat.nullable().optional(), location: Location.optional() }),
  output: MemberEvent,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account' },
});

export const EventsCancel = contract({
  name: 'memberships.events.cancel',
  input: z.object({ id: Id, occurrence: When.optional() }),
  output: MemberEvent,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account' },
});

export const EventsRsvp = contract({
  name: 'memberships.events.rsvp',
  input: z.object({ id: Id, answer: z.enum(['going', 'maybe', 'not-going']), reminders: z.boolean().optional() }),
  output: z.object({ eventId: Id, answer: z.enum(['going', 'maybe', 'not-going']), reminders: z.boolean() }),
  errors: { not_found: 'an event this Member may not see', invalid_input: 'a cancelled event' },
});

export const EventsList = contract({
  name: 'memberships.events.list',
  input: z.object({ communityId: Id.optional(), includeCancelled: z.boolean().optional() }),
  output: z.object({ events: z.array(MemberEvent.extend({ next: Maybe(z.object({ startsAt: When, endsAt: When, local: z.string(), joinable: z.boolean() })) })) }),
  errors: {},
});

export const LiveSession = z.object({
  id: Id,
  title: z.string(),
  status: z.enum(['live', 'ended']),
  communityId: Maybe(Id),
  eventId: Maybe(Id),
  recording: z.boolean(),
  recordingVideoId: Maybe(Id),
  startedAt: When,
  endedAt: Maybe(When),
});

export const LiveStart = contract({
  name: 'memberships.live.start',
  input: z.object({ title: z.string(), communityId: Id.optional(), eventId: Id.optional(), record: z.boolean().optional() }),
  output: LiveSession.extend({ joinToken: z.string() }),
  errors: { forbidden: 'no edit in memberships', invalid_input: 'no live room service' },
});

export const LiveJoin = contract({
  name: 'memberships.live.join',
  input: z.object({ id: Id }),
  output: LiveSession.extend({ joinToken: z.string(), recordingNotice: z.boolean() }),
  errors: { not_found: "a session of a community the Member is not in, or an Offer they don't hold", invalid_input: 'the session has ended' },
});

export const LiveEnd = contract({
  name: 'memberships.live.end',
  input: z.object({ id: Id }),
  output: LiveSession,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account' },
});

export const LiveGet = contract({ name: 'memberships.live.get', input: z.object({ id: Id }), output: LiveSession, errors: { forbidden: 'no view in memberships', not_found: 'missing' } });

export const CertificateTemplate = z.object({ id: Id, name: z.string(), title: z.string(), body: z.string(), fallbacks: z.record(z.string(), z.string()), expiresDays: Maybe(z.number().int()), reminderDays: Maybe(z.number().int()), projectId: Maybe(Id) });
export const Certificate = z.object({
  id: Id,
  templateId: Id,
  contactId: Id,
  number: z.string(),
  holderName: z.string(),
  title: z.string(),
  body: z.string(),
  status: z.enum(['valid', 'expired', 'revoked']),
  issuedAt: When,
  expiresAt: Maybe(When),
  revokedAt: Maybe(When),
  verification: Maybe(z.string()),
});

export const CertificateTemplatesUpdate = contract({
  name: 'memberships.certificates.templates.update',
  input: z.object({ id: Id.optional(), name: z.string().optional(), title: z.string().optional(), body: z.string().optional(), fallbacks: z.record(z.string(), z.string()).optional(), expiresDays: z.number().int().nullable().optional(), reminderDays: z.number().int().nullable().optional(), projectId: Id.nullable().optional() }),
  output: CertificateTemplate,
  errors: { forbidden: 'no edit in memberships', invalid_input: 'fields[].path "body": an unknown field', not_found: 'missing' },
});

export const CertificatesIssue = contract({
  name: 'memberships.certificates.issue',
  input: z.object({ templateId: Id, contactIds: z.array(Id).min(1), courseId: Id.optional() }),
  output: z.object({ certificates: z.array(Certificate) }),
  errors: { forbidden: 'no edit in memberships', not_found: 'no such template or Member' },
});

export const CertificatesRevoke = contract({
  name: 'memberships.certificates.revoke',
  input: z.object({ id: Id }),
  output: Certificate,
  errors: { forbidden: 'no edit in memberships', not_found: 'missing or in another Sub-account' },
});

export const CertificatesList = contract({ name: 'memberships.certificates.list', input: z.object({ templateId: Id.optional(), contactId: Id.optional() }), output: z.object({ certificates: z.array(Certificate) }), errors: {} });
export const CertificatesPdf = contract({ name: 'memberships.certificates.pdf', input: z.object({ id: Id }), output: z.object({ fileName: z.string(), pdfBase64: z.string() }), errors: { not_found: 'missing, or another Member\'s' } });

export const CertificatesVerify = contract({
  name: 'memberships.certificates.verify',
  input: z.object({ token: z.string() }),
  output: z.object({ number: z.string(), holderName: z.string(), title: z.string(), issuedAt: When, expiresAt: Maybe(When), status: z.enum(['valid', 'expired', 'revoked']) }),
  errors: { not_found: 'no such certificate' },
});

export const CertificatesExport = contract({
  name: 'memberships.certificates.export',
  input: z.object({ templateId: Id.optional() }),
  output: z.object({ fileName: z.string(), csv: z.string(), count: z.number().int() }),
  errors: { forbidden: 'no export in memberships', approval_required: 'an internal agent (a bulk export)' },
});

export const AppPortalsList = contract({
  name: 'memberships.app.portals.list',
  input: z.object({}),
  output: z.object({ portals: z.array(z.object({ portalId: Id, name: z.string(), brand: z.object({ name: z.string(), logoUrl: Maybe(z.string()) }), signedIn: z.boolean() })) }),
  errors: {},
});

export const BrandedAppConfigure = contract({
  name: 'memberships.app.branded.configure',
  input: z.object({ name: z.string().optional(), iconFileId: Id.optional(), storeText: z.string().optional(), developerAccount: z.object({ platform: z.enum(['ios', 'android']), owner: z.string() }).optional() }),
  output: z.object({ name: Maybe(z.string()), iconFileId: Maybe(Id), storeText: Maybe(z.string()), developerAccounts: z.array(z.object({ platform: z.enum(['ios', 'android']), owner: z.string(), invited: z.boolean() })) }),
  errors: { forbidden: 'no manage-settings in memberships', invalid_input: "fields[].path \"developerAccount\": the Account's own developer account; a business publishes under its own" },
});

export const BrandedAppBuild = contract({
  name: 'memberships.app.branded.build',
  input: z.object({ platform: z.enum(['ios', 'android']) }),
  output: z.object({ id: Id, platform: z.enum(['ios', 'android']), status: z.enum(['queued', 'building', 'uploaded', 'failed']), developerAccount: z.string(), reviewNotes: z.string() }),
  errors: { forbidden: 'no manage-settings in memberships', invalid_input: "no developer account of the business's own (the message says it must publish under its own)" },
});

export const PortalInvoice = z.object({
  id: Id,
  number: z.string(),
  status: z.string(),
  total: Money,
  amountDue: Money,
  dueAt: Maybe(When),
  payUrl: Maybe(z.string()),
});

export const PortalInvoicesList = contract({
  name: 'memberships.portal.invoices.list',
  input: z.object({ invoiceId: Id.optional() }),
  output: z.object({
    invoices: z.array(PortalInvoice),
    estimates: z.array(z.object({ id: Id, number: z.string(), status: z.string(), total: Money })),
    subscriptions: z.array(z.object({
      id: Id, name: z.string(), status: z.string(), currentPeriodEnd: Maybe(When), cancelAtPeriodEnd: z.boolean(), mayCancel: z.boolean(),
      offerId: Maybe(Id).optional(), planId: Maybe(Id).optional(), switching: Maybe(z.object({ planId: Maybe(Id), name: z.string(), at: When })).optional(),
    })),
  }),
  errors: { not_found: "the invoices part is off, or invoiceId names another Contact's invoice or none" },
});

export const PortalEstimatesDecide = contract({
  name: 'memberships.portal.estimates.decide',
  input: z.object({ id: Id, decision: z.enum(['accept', 'decline']), note: z.string().optional() }),
  output: z.object({ id: Id, status: z.enum(['accepted', 'declined']), decidedAt: When }),
  errors: { not_found: "another Contact's estimate, or none" },
});

export const PortalSubscriptionsCancel = contract({
  name: 'memberships.portal.subscriptions.cancel',
  input: z.object({ id: Id }),
  output: z.object({ id: Id, status: z.string(), endsAt: When }),
  errors: { forbidden: 'the business does not let Members cancel (the message says how to ask it)', not_found: "another Contact's subscription" },
});

export const PortalSubscriptionsSwitch = contract({
  name: 'memberships.portal.subscriptions.switch',
  input: z.object({ id: Id, planId: Id }),
  output: z.object({ id: Id, status: z.string(), currentPeriodEnd: When, switching: Maybe(z.object({ planId: Id, at: When })) }),
  errors: { not_found: "another Contact's subscription, or a plan not on sale of its Offer", invalid_input: 'fields[].path "id": the subscription is ending or ended' },
});

const FileTargets = z.object({ contactId: Id.optional(), fileIds: z.array(Id).optional(), folderIds: z.array(Id).optional(), fileId: Id.optional(), folderId: Id.optional() });
const FileShare = z.object({ kind: z.enum(['file', 'folder']), id: Id, name: z.string() });
const SharedFile = z.object({ id: Id, shareId: Id, sourceFileId: Id, name: z.string(), contentType: z.string(), sizeBytes: z.number().int(), folder: Maybe(z.string()) });
const ShareRow = z.object({ id: Id, kind: z.enum(['file', 'folder']), targetId: Id, name: z.string(), sharedAt: When });

export const PortalFilesShare = contract({
  name: 'memberships.portal.files.share',
  input: FileTargets,
  output: z.object({ contactId: Id, shared: z.array(FileShare) }),
  errors: {
    forbidden: 'no edit in contacts',
    not_found: 'a file, folder or Member missing or in another Sub-account',
    invalid_input: 'on contactId, a Contact who is not a Member (yet): it names memberships.members.invite, then share',
  },
});

export const PortalFilesUnshare = contract({
  name: 'memberships.portal.files.unshare',
  input: FileTargets,
  output: z.object({ unshared: z.array(ShareRow) }),
  errors: { forbidden: 'no edit in contacts', not_found: 'a file, folder or Member missing or in another Sub-account' },
});

export const PortalFilesList = contract({
  name: 'memberships.portal.files.list',
  input: z.object({ contactId: Id.optional() }),
  output: z.object({ contactId: Id, files: z.array(SharedFile), shares: z.array(ShareRow) }),
  errors: { not_found: 'the files part is off, or another Contact' },
});

export const PortalFilesLink = contract({
  name: 'memberships.portal.files.link',
  input: z.object({ fileId: Id }),
  output: z.object({ url: z.string(), expiresAt: When }),
  errors: { not_found: 'a file not shared with this Member, exactly as for a missing id' },
});

export const PortalFilesUpload = contract({
  name: 'memberships.portal.files.upload',
  input: z.object({ name: z.string(), contentType: z.string().optional(), contentBase64: z.string() }),
  output: z.object({ fileId: Id, name: z.string(), sizeBytes: z.number().int(), folderId: Maybe(Id) }),
  errors: { invalid_input: 'fields[].path "contentBase64": past the portal\'s upload limit (the message names it) or a type not allowed', not_found: 'the files part is off' },
});

export const PortalBooking = z.object({ id: Id, calendarId: Id, startsAt: When, endsAt: When, status: z.string() });

export const PortalBookingsList = contract({
  name: 'memberships.portal.bookings.list',
  input: z.object({ filter: z.enum(['upcoming', 'all']).optional() }),
  output: z.object({ bookings: z.array(PortalBooking), calendars: z.array(z.object({ id: Id, name: z.string() })) }),
  errors: { not_found: "the portal's bookings part is off" },
});

export const PortalBookingsCreate = contract({
  name: 'memberships.portal.bookings.create',
  input: z.object({ calendarId: Id, startsAt: When, timeZone: TimeZone.optional() }),
  output: PortalBooking,
  errors: { not_found: 'a Calendar the portal does not show', invalid_input: 'fields[].path "startsAt": the slot is taken (the message offers the next free slots)' },
});

export const PortalBookingsUpdate = contract({
  name: 'memberships.portal.bookings.update',
  input: z.object({ id: Id, startsAt: When.optional(), cancel: z.boolean().optional() }),
  output: PortalBooking,
  errors: { not_found: "another Contact's booking", invalid_input: "the Calendar's change rule (the message quotes it)" },
});
