// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, randomUUID } from 'node:crypto';
import * as z from 'zod';
import type { ProviderConnection } from '@mados/db';
import { sameValue, twilioSignatureMatches } from '@mados/tools';
import { withDetails } from '@mados/shared';
import { TwilioError, type Call, type Form, type TwilioClient } from './client.ts';
import { carrierWords, registrationWords } from './errors.ts';
import type { FrontRoute } from './front.ts';
import { NotWritten } from './http.ts';
import { formParams } from './params.ts';
import { REVIEWS_PATH } from './paths.ts';
import type { ReviewDetail, ReviewLimit, ReviewProblem, ReviewRow, Store } from './store.ts';

const PROVIDER = 'twilio';
const PHONE_RECEIVE = '/phone/events/receive';

const CallbackParams = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.string().max(4000));

const POLICY = {
  secondaryProfile: 'RNdfbf3fae0e1107f8aded0e7cead80bf5',
  starterProfile: 'RN806dd6cd175f314e1f96a9727ee271f4',
  a2pProfile: 'RNb0d4771c2c98518d916a3d4cd70a8f8b',
  soleProprietor: 'RN670d5d2e282a6130ae063b234b6019c8',
} as const;

const CALL_OVER: Readonly<Record<string, string>> = {
  completed: "The call was answered but the code was not typed on the phone's keypad.",
  'no-answer': "Nobody answered the carrier's call.",
  busy: 'The number was busy.',
  failed: 'The carrier could not call the number.',
  canceled: 'The call was cancelled.',
};

const REGISTRATION_TYPES: Readonly<Record<string, 'pending' | 'registered' | 'failed'>> = {
  'com.twilio.messaging.compliance.number-registration.pending': 'pending',
  'com.twilio.messaging.compliance.number-registration.successful': 'registered',
  'com.twilio.messaging.compliance.number-registration.failed': 'failed',
};

const DEREGISTRATION_TYPES: Readonly<Record<string, 'pending' | 'done' | 'failed'>> = {
  'com.twilio.messaging.compliance.number-deregistration.pending': 'pending',
  'com.twilio.messaging.compliance.number-deregistration.successful': 'done',
  'com.twilio.messaging.compliance.number-deregistration.failed': 'failed',
};

const MOVE_HOURS = 72;

const STREAM_TYPES = [
  'com.twilio.messaging.compliance.brand-registration.brand-registered',
  'com.twilio.messaging.compliance.brand-registration.brand-failure',
  'com.twilio.messaging.compliance.brand-registration.brand-unverified',
  'com.twilio.messaging.compliance.brand-registration.brand-verified',
  'com.twilio.messaging.compliance.brand-registration.brand-vetted-verified',
  'com.twilio.messaging.compliance.brand-registration.brand-secondary-vetting-failure',
  'com.twilio.messaging.compliance.campaign-registration.campaign-approved',
  'com.twilio.messaging.compliance.campaign-registration.campaign-failure',
  'com.twilio.messaging.compliance.campaign-registration.campaign-suspended',
] as const;

const ENTITY: Readonly<Record<string, string>> = {
  corporation: 'Corporation',
  llc: 'Limited Liability Corporation',
  partnership: 'Partnership',
  'co-operative': 'Co-operative',
  'non-profit': 'Non-profit Corporation',
  government: 'Non-profit Corporation',
  'sole-proprietorship': 'Sole Proprietorship',
};
const COMPANY_TYPE: Readonly<Record<string, string>> = { 'non-profit': 'non-profit', government: 'government' };
const INDUSTRY_OF: Readonly<Record<string, string>> = { 'non-profit': 'NOT_FOR_PROFIT', government: 'GOVERNMENT' };
const VERTICAL: Readonly<Record<string, string>> = {
  agriculture: 'AGRICULTURE',
  energy: 'ENERGY',
  'oil-and-gas': 'ENERGY',
  banking: 'FINANCIAL',
  financial: 'FINANCIAL',
  fintech: 'FINANCIAL',
  government: 'GOVERNMENT',
  healthcare: 'HEALTHCARE',
  hospitality: 'HOSPITALITY',
  'food-and-beverage': 'HOSPITALITY',
  travel: 'HOSPITALITY',
  insurance: 'INSURANCE',
  legal: 'LEGAL',
  manufacturing: 'MANUFACTURING',
  'not-for-profit': 'NGO',
  religion: 'NGO',
  'professional-services': 'PROFESSIONAL',
  'real-estate': 'REAL_ESTATE',
  retail: 'RETAIL',
  consumer: 'RETAIL',
  'fast-moving-consumer-goods': 'RETAIL',
  jewelry: 'RETAIL',
  'raw-materials': 'MANUFACTURING',
  technology: 'TECHNOLOGY',
  online: 'TECHNOLOGY',
  electronics: 'TECHNOLOGY',
  telecommunications: 'COMMUNICATION',
  media: 'ENTERTAINMENT',
  transportation: 'TRANSPORTATION',
  automotive: 'TRANSPORTATION',
};

const REGISTRATION_KIND: Readonly<Record<string, string>> = { US: 'EIN', CA: 'CBN', GB: 'CN', AU: 'ACN', IN: 'CIN', EE: 'VAT', RO: 'VATRN', IL: 'RN' };
const registrationKind = (country: string): string => REGISTRATION_KIND[country.toUpperCase()] ?? 'Other';

const REGIONS: readonly [string, string][] = [
  ['EUROPE', 'AD AL AM AT AZ BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GE GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS SE SI SK SM UA VA XK'],
  ['LATIN_AMERICA', 'AR BO BR BZ CL CO CR CU DO EC GT HN HT JM MX NI PA PE PY SV TT UY VE'],
  ['AFRICA', 'AO BF BI BJ BW CD CF CG CI CM CV DJ DZ EG ER ET GA GH GM GN GQ GW KE KM LR LS LY MA MG ML MR MU MW MZ NA NE NG RW SC SD SL SN SO SS ST SZ TD TG TN TZ UG ZA ZM ZW'],
  ['ASIA', 'AE AF BD BH BN BT CN HK ID IL IN IQ IR JO JP KG KH KR KW KZ LA LB LK MM MN MO MV MY NP OM PH PK PS QA SA SG SY TH TJ TL TM TR TW UZ VN YE'],
];
const regionOf = (country: string): string => REGIONS.find(([, codes]) => codes.split(' ').includes(country.toUpperCase()))?.[0] ?? 'USA_AND_CANADA';
const USE_CASE: Readonly<Record<string, string>> = {
  'appointment-reminders': 'ACCOUNT_NOTIFICATION',
  'customer-care': 'CUSTOMER_CARE',
  marketing: 'MARKETING',
  notifications: 'ACCOUNT_NOTIFICATION',
  'delivery-notifications': 'DELIVERY_NOTIFICATION',
  'two-factor': '2FA',
  'security-alerts': 'SECURITY_ALERT',
  'fraud-alerts': 'FRAUD_ALERT',
  'higher-education': 'HIGHER_EDUCATION',
  'polling-voting': 'POLLING_VOTING',
  'public-service-announcements': 'PUBLIC_SERVICE_ANNOUNCEMENT',
  mixed: 'MIXED',
  'low-volume-mixed': 'LOW_VOLUME',
  charity: 'CHARITY',
  emergency: 'EMERGENCY',
  'k12-education': 'K12_EDUCATION',
  proxy: 'PROXY',
  social: 'SOCIAL',
  'agents-franchises': 'AGENTS_FRANCHISES',
};

const CAMPAIGN_FIELD: Readonly<Record<string, string>> = {
  MESSAGE_FLOW: 'optIn',
  USE_CASE_DESCRIPTION: 'description',
  DESCRIPTION: 'description',
  OPT_IN_MESSAGE: 'optIn',
  OPT_OUT_MESSAGE: 'optOutReply',
  HELP_MESSAGE: 'helpReply',
  PRIVACY_POLICY_URL: 'privacyPolicyUrl',
  TERMS_AND_CONDITIONS_URL: 'termsUrl',
  USE_CASE: 'useCase',
  AGE_GATED: 'ageGated',
  DIRECT_LENDING: 'directLending',
};
const campaignField = (twilio: string): string => {
  const sample = /^SAMPLE_MESSAGE_?(\d+)$/.exec(twilio);
  return sample ? `samples.${Math.max(0, Number(sample[1]) - 1)}` : (CAMPAIGN_FIELD[twilio] ?? twilio.toLowerCase().replace(/_/g, '-'));
};

function problemsOf(errors: unknown): ReviewProblem[] {
  return (Array.isArray(errors) ? (errors as unknown[]) : [])
    .flatMap((e) => {
      const error = (e ?? {}) as { error_code?: unknown; description?: unknown; fields?: unknown };
      const description = text(error.description).trim().slice(0, 2000);
      if (description === '') return [];
      const errorCode = typeof error.error_code === 'number' || typeof error.error_code === 'string' ? String(error.error_code) : null;
      const fields = (Array.isArray(error.fields) ? (error.fields as unknown[]) : []).map(text).filter((f) => f !== '').map(campaignField).slice(0, 20);
      return [{ errorCode, description, fields }];
    })
    .slice(0, 50);
}

function limitsOf(rateLimits: unknown, sole: boolean): ReviewLimit[] {
  const r = (rateLimits ?? {}) as { att?: { mps?: unknown; tpm?: unknown; msg_class?: unknown } | null; tmobile?: { brand_tier?: unknown; daily_cap?: unknown; brand_daily_cap?: unknown } | null };
  const count = (value: unknown): number | null => {
    const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const out: ReviewLimit[] = [];
  if (r.att) out.push({ carrier: 'AT&T', perSecond: count(r.att.mps), perMinute: count(r.att.tpm), perDay: null, tier: text(r.att.msg_class) || null, shared: false });
  if (r.tmobile) out.push({ carrier: 'T-Mobile', perSecond: null, perMinute: null, perDay: count(r.tmobile.daily_cap) ?? count(r.tmobile.brand_daily_cap), tier: text(r.tmobile.brand_tier) || null, shared: !sole });
  return out;
}

const CAMPAIGN_STATUS: Readonly<Record<string, ReviewRow['status']>> = { VERIFIED: 'approved', FAILED: 'rejected', SUSPENDED: 'suspended', EXPIRED: 'expired' };

const answered = (status: ReviewRow['status']): ReviewAnswer['status'] => (status === 'pending' || status === 'rejected' ? status : status === 'withdrawn' ? 'rejected' : 'approved');

export interface ReviewAnswer {
  ref: string;
  status: 'pending' | 'approved' | 'rejected';
  reason: string | null;
  field: string | null;
  unknown?: true;
  mock?: true;
  inPlace?: true;
}

const answerOf = (row: { ref: string; status: ReviewRow['status']; reason: string | null }, mock = false): ReviewAnswer => ({
  ref: row.ref,
  status: answered(row.status),
  reason: row.reason,
  field: null,
  ...(row.ref.startsWith(UNKNOWN) && row.status === 'pending' ? { unknown: true as const } : {}),
  ...(mock ? { mock: true as const } : {}),
});

export interface BrandFacts {
  status: 'pending' | 'in-review' | 'approved' | 'failed' | 'suspended' | 'deletion-pending' | 'deleted' | 'deletion-failed';
  identity?: 'self-declared' | 'unverified' | 'verified' | 'vetted-verified' | null;
  score?: number | null;
  registryId?: string | null;
  russell3000?: boolean | null;
  at?: string | null;
  feedback?: string[];
  reason?: string | null;
  errors?: { errorCode: string | null; description: string }[];
  vetting?: 'pending' | 'vetted' | 'failed' | null;
  authentication?: 'pending' | 'verified' | 'expired' | 'failed' | null;
  confirmation?: 'sent' | 'confirmed' | null;
}

export type BrandAsk = { kind: 'resend-code' } | { kind: 'vet' } | { kind: 'retry-authentication'; email: string } | { kind: 'appeal'; category: string; explanation: string } | { kind: 'delete' };

export type BrandAnswer = { ok: true; facts: BrandFacts | null; byHand?: true } | { ok: false; reason: string; unknown?: true };

const BY_HAND: Readonly<Record<string, string>> = {
  vet: 'secondary vetting of a low-volume standard brand, making it standard (charged the vetting fee)',
  appeal: 'an appeal of the brand’s identity check or vetting score',
  delete: 'deleting the brand (its campaigns are gone)',
};

const BRAND_STATUS: Readonly<Record<string, BrandFacts['status']>> = {
  PENDING: 'pending',
  IN_REVIEW: 'in-review',
  APPROVED: 'approved',
  FAILED: 'failed',
  SUSPENDED: 'suspended',
  DELETION_PENDING: 'deletion-pending',
  DELETION_FAILED: 'deletion-failed',
  DELETED: 'deleted',
};
const IDENTITY: Readonly<Record<string, NonNullable<BrandFacts['identity']>>> = { SELF_DECLARED: 'self-declared', UNVERIFIED: 'unverified', VERIFIED: 'verified', VETTED_VERIFIED: 'vetted-verified' };
const AUTHENTICATION_ERRORS = /^(2173[6-9]|2174[01])$/;

function brandErrors(value: unknown): { errorCode: string | null; description: string }[] {
  return (Array.isArray(value) ? value : []).flatMap((e: unknown) => {
    const o = (e ?? {}) as Record<string, unknown>;
    const code = o['error_code'] ?? o['code'] ?? o['registrationerrorcode'];
    const description = text(o['description'] ?? o['registrationerrordescription'] ?? o['message']).trim();
    const named = typeof code === 'number' || typeof code === 'string' ? String(code) : null;
    return description === '' && named === null ? [] : [{ errorCode: named, description }];
  });
}

const hasAsk = (resources: Record<string, string>, kind: string): boolean => Object.keys(resources).some((key) => key.startsWith(`ask:${kind}:`));

function askedAt(resources: Record<string, string>, kind: string): number | null {
  let latest: number | null = null;
  for (const [key, note] of Object.entries(resources)) {
    if (!key.startsWith(`ask:${kind}:`)) continue;
    let at = Number.NaN;
    try {
      const said = JSON.parse(note) as unknown;
      if (typeof said === 'object' && said !== null && typeof (said as { at?: unknown }).at === 'string') at = Date.parse((said as { at: string }).at);
    } catch {
    }
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

const digestOf = (facts: BrandFacts): string => createHash('sha256').update(JSON.stringify({ ...facts, at: undefined })).digest('hex').slice(0, 16);

export interface ReviewsOptions {
  client: TwilioClient;
  store: Store;
  hookBase: string;
  isvProfile: (account: string) => Promise<string | null>;
  findConnection: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  deliver: (path: string, body: string) => Promise<Response>;
  onError?: (error: unknown) => void;
  noticesEmail?: string | null;
  portingEnabled?: boolean;
  mockBrands?: boolean;
  parentOf?: (account: string) => Promise<string>;
  takeNumber?: (number: string, account: string) => Promise<{ ok: true; ref: string } | { ok: false; reason: string }>;
  campaignUpdates?: boolean;
}

interface Upload {
  kind?: string;
  fileName: string;
  contentType: string;
  contentBase64: string;
}

interface Address {
  lines: string[];
  city: string;
  region: string | null;
  postalCode: string | null;
  country: string;
}

const UNKNOWN = 'unknown:';
const UNKNOWN_HOURS = 1;
const NOT_KEPT_AFTER_SECONDS = 24 * 3_600;

const WATCH_HOURS = 24;

const REGULATION_KEPT_MS = 60 * 60 * 1000;
const REGULATION_READS = 6;

const carrierNumberType = (numberType: string): string => numberType || 'local';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const sidOf = (answer: unknown, prefix: string): string => {
  const sid = (answer as { sid?: unknown } | null)?.sid;
  if (typeof sid !== 'string' || !sid.startsWith(prefix)) throw new TwilioError(502, `The carrier did not say which ${prefix} resource it made.`, null);
  return sid;
};
const reasonOf = (error: unknown): string => carrierWords(error);

export function reviewsPart(options: ReviewsOptions) {
  const { client, store } = options;
  const base = options.hookBase.replace(/\/+$/, '');
  const callback = `${base}${REVIEWS_PATH}`;
  const fail = (error: unknown) => options.onError?.(error);

  async function signIn(account: string): Promise<{ auth: { username: string; password: string }; connection: ProviderConnection }> {
    const connection = await options.findConnection(PROVIDER, account);
    const token = connection?.secrets[0];
    if (!connection || token === undefined) throw new Error(`The carrier account ${account} has no connection to sign in with.`);
    return { auth: { username: account, password: token }, connection };
  }

  const as = (auth: { username: string; password: string }) => (host: 'trusthub' | 'messaging' | 'events' | 'numbers' | 'numbersUpload', method: 'GET' | 'POST' | 'DELETE', path: string, form?: Form, extra: Pick<Call, 'query' | 'multipart'> = {}) =>
    client.call({ host, method, path, ...(form ? { form } : {}), ...extra, auth });

  async function streamsFor(account: string, call: ReturnType<typeof as>): Promise<string> {
    const name = `mados reviews ${account}`;
    const sinks = (await call('events', 'GET', '/v1/Sinks')) as { sinks?: { sid?: unknown; description?: unknown }[] } | null;
    const found = (sinks?.sinks ?? []).find((s) => s.description === name);
    if (typeof found?.sid === 'string') return found.sid;
    const sink = sidOf(await call('events', 'POST', '/v1/Sinks', { Description: name, SinkType: 'webhook', SinkConfiguration: JSON.stringify({ destination: callback, method: 'POST', batch_events: false }) }), 'DG');
    await call('events', 'POST', '/v1/Subscriptions', { Description: name, SinkSid: sink, Types: STREAM_TYPES.map((type) => JSON.stringify({ type })) });
    return sink;
  }

  async function registrationStreamsFor(account: string, call: ReturnType<typeof as>): Promise<void> {
    const sink = await streamsFor(account, call);
    const name = `mados registrations ${account}`;
    const subscriptions = (await call('events', 'GET', '/v1/Subscriptions', undefined, { query: { SinkSid: sink } })) as { subscriptions?: { description?: unknown }[] } | null;
    if ((subscriptions?.subscriptions ?? []).some((s) => s.description === name)) return;
    await call('events', 'POST', '/v1/Subscriptions', { Description: name, SinkSid: sink, Types: [...Object.keys(REGISTRATION_TYPES), ...Object.keys(DEREGISTRATION_TYPES)].map((type) => JSON.stringify({ type })) });
  }

  async function fileBundle(call: ReturnType<typeof as>, kind: 'CustomerProfiles' | 'TrustProducts', sid: string, policy: string, assign: readonly string[]): Promise<string | null> {
    for (const object of assign) await call('trusthub', 'POST', `/v1/${kind}/${sid}/EntityAssignments`, { ObjectSid: object });
    const evaluation = (await call('trusthub', 'POST', `/v1/${kind}/${sid}/Evaluations`, { PolicySid: policy })) as { status?: unknown; results?: { friendly_name?: unknown; passed?: unknown; fields?: { friendly_name?: unknown; passed?: unknown }[] }[] } | null;
    if (evaluation?.status === 'noncompliant') {
      const missing = (evaluation.results ?? []).flatMap((r) => (r.passed === false ? (r.fields ?? []).filter((f) => f.passed === false).map((f) => text(f.friendly_name)) : [])).filter((f) => f !== '');
      return `The carrier finds the registration incomplete${missing.length ? `: ${missing.join(', ')}` : ''}.`;
    }
    await call('trusthub', 'POST', `/v1/${kind}/${sid}`, { Status: 'pending-review' });
    return null;
  }

  async function addressIn(account: string, name: string, a: Address): Promise<string> {
    const region = (a.region ?? '').trim() || (a.country === 'US' || a.country === 'CA' ? '' : a.city.trim());
    return sidOf(
      await client.call({
        method: 'POST',
        path: `/2010-04-01/Accounts/${account}/Addresses.json`,
        form: { CustomerName: name, Street: a.lines[0] ?? '', StreetSecondary: a.lines.slice(1).join(', ') || undefined, City: a.city, Region: region, PostalCode: a.postalCode ?? '', IsoCountry: a.country },
      }),
      'AD',
    );
  }

  function brandFiling(d: Record<string, unknown>) {
    const contact = (d['contact'] ?? {}) as { name?: string; email?: string; phone?: string; title?: string };
    const [first = '', ...rest] = text(contact.name).trim().split(/\s+/);
    const last = rest.join(' ') || first;
    const address = d['address'] as Address | null;
    const legalName = text(d['legalName']);
    const sole = d['type'] === 'sole-proprietor';
    const stock = { exchange: text((d['stock'] as { exchange?: unknown } | undefined)?.exchange), ticker: text((d['stock'] as { ticker?: unknown } | undefined)?.ticker) };
    const listed = !sole && stock.exchange !== '' && stock.ticker !== '';
    const entity = text(d['entityType']);
    const industry = INDUSTRY_OF[entity] ?? (text(d['industry']).toUpperCase().replace(/-/g, '_') || 'PROFESSIONAL_SERVICES');
    const vertical = VERTICAL[text(d['industry'])];
    const country = address?.country ?? 'US';
    return {
      legalName,
      sole,
      listed,
      address,
      email: text(contact.email),
      contactName: text(contact.name),
      info: sole
        ? { type: 'starter_customer_profile_information', attributes: { first_name: first, last_name: last, email: text(contact.email), phone_number: text(contact.phone) } }
        : {
            type: 'customer_profile_business_information',
            attributes: {
              business_name: legalName,
              business_identity: 'direct_customer',
              business_type: ENTITY[entity] ?? 'Limited Liability Corporation',
              business_industry: industry,
              business_registration_identifier: registrationKind(country),
              business_registration_number: text(d['taxId']),
              business_regions_of_operation: regionOf(country),
              website_url: text(d['website']),
              social_media_profile_urls: '',
            },
          },
      representative: sole ? null : { first_name: first, last_name: last, email: text(contact.email), phone_number: text(contact.phone), business_title: contact.title ?? 'Owner', job_position: 'Other' },
      messaging: sole
        ? { type: 'sole_proprietor_information', attributes: { brand_name: legalName, ...(vertical === undefined ? {} : { vertical }), mobile_phone_number: text(contact.phone) } }
        : {
            type: 'us_a2p_messaging_profile_information',
            attributes: listed
              ? { company_type: 'public', stock_exchange: stock.exchange, stock_ticker: stock.ticker, brand_contact_email: text(contact.email) }
              : { company_type: COMPANY_TYPE[entity] ?? 'private' },
          },
    };
  }

  async function fileBrand(account: string, d: Record<string, unknown>, resources: Record<string, string>): Promise<{ ok: true; resources: Record<string, string> } | { ok: false; reason: string; field: string | null }> {
    const isvProfile = await options.isvProfile(account);
    if (isvProfile === null) return { ok: false, reason: 'A2P registration is not set up on this server yet (our ISV profile in this carrier parent account, TWILIO_ISV_PROFILE_SID or TWILIO_LIGHT_ISV_PROFILE_SID).', field: null };
    const { auth } = await signIn(account);
    const call = as(auth);
    const filing = brandFiling(d);
    const { legalName, sole, address } = filing;
    if (!address) return { ok: false, reason: 'An A2P brand needs the business address.', field: 'address' };
    if (sole) resources['sole'] = '1';
    if (filing.listed) resources['listed'] = '1';
    if (options.mockBrands === true) resources['mock'] = '1';
    const addressSid = await addressIn(account, legalName, address);
    resources['address'] = addressSid;
    const profile = sidOf(
      await call('trusthub', 'POST', '/v1/CustomerProfiles', { FriendlyName: `mados ${legalName}`.slice(0, 64), Email: filing.email, PolicySid: sole ? POLICY.starterProfile : POLICY.secondaryProfile, StatusCallback: callback }),
      'BU',
    );
    resources['profile'] = profile;
    const info = sidOf(await call('trusthub', 'POST', '/v1/EndUsers', { FriendlyName: legalName, Type: filing.info.type, Attributes: JSON.stringify(filing.info.attributes) }), 'IT');
    resources['info'] = info;
    const assign = [info];
    if (filing.representative !== null) {
      const representative = sidOf(await call('trusthub', 'POST', '/v1/EndUsers', { FriendlyName: filing.contactName, Type: 'authorized_representative_1', Attributes: JSON.stringify(filing.representative) }), 'IT');
      resources['representative'] = representative;
      assign.push(representative);
    }
    const addressDocument = sidOf(await call('trusthub', 'POST', '/v1/SupportingDocuments', { FriendlyName: `${legalName} address`, Type: 'customer_profile_address', Attributes: JSON.stringify({ address_sids: addressSid }) }), 'RD');
    resources['addressDocument'] = addressDocument;
    assign.push(addressDocument);
    assign.push(isvProfile);
    const incomplete = await fileBundle(call, 'CustomerProfiles', profile, sole ? POLICY.starterProfile : POLICY.secondaryProfile, assign);
    if (incomplete !== null) return { ok: false, reason: incomplete, field: null };
    const messaging = sidOf(await call('trusthub', 'POST', '/v1/TrustProducts', { FriendlyName: `mados ${legalName} A2P`.slice(0, 64), Email: filing.email, PolicySid: sole ? POLICY.soleProprietor : POLICY.a2pProfile, StatusCallback: callback }), 'BU');
    resources['messagingProfile'] = messaging;
    const messagingInfo = sidOf(await call('trusthub', 'POST', '/v1/EndUsers', { FriendlyName: legalName, Type: filing.messaging.type, Attributes: JSON.stringify(filing.messaging.attributes) }), 'IT');
    resources['messagingInfo'] = messagingInfo;
    const notReady = await fileBundle(call, 'TrustProducts', messaging, sole ? POLICY.soleProprietor : POLICY.a2pProfile, [messagingInfo, profile]);
    if (notReady !== null) return { ok: false, reason: notReady, field: null };
    const lowVolume = d['type'] === 'low-volume';
    const brand = sidOf(
      await call('messaging', 'POST', '/v1/a2p/BrandRegistrations', { CustomerProfileBundleSid: profile, A2PProfileBundleSid: messaging, BrandType: sole ? 'SOLE_PROPRIETOR' : 'STANDARD', ...(lowVolume ? { SkipAutomaticSecVet: true } : {}), ...(options.mockBrands === true ? { Mock: true } : {}) }),
      'BN',
    );
    resources['brand'] = brand;
    await streamsFor(account, call).catch(fail);
    return { ok: true, resources };
  }

  async function contactEmailIn(call: ReturnType<typeof as>, r: Record<string, string>, email: string): Promise<void> {
    if (email === '') return;
    const sid = r['messagingInfo'] ?? (r['messagingProfile'] === undefined ? undefined : (await endUsersOf(call, 'TrustProducts', r['messagingProfile']))['us_a2p_messaging_profile_information']);
    if (sid === undefined) return;
    const got = (await call('trusthub', 'GET', `/v1/EndUsers/${sid}`)) as { attributes?: unknown } | null;
    const attributes = typeof got?.attributes === 'object' && got.attributes !== null ? (got.attributes as Record<string, unknown>) : {};
    if (attributes['brand_contact_email'] === email) return;
    await call('trusthub', 'POST', `/v1/EndUsers/${sid}`, { Attributes: JSON.stringify({ ...attributes, brand_contact_email: email }) });
  }

  async function endUsersOf(call: ReturnType<typeof as>, kind: 'CustomerProfiles' | 'TrustProducts', bundle: string): Promise<Record<string, string>> {
    const listed = (await call('trusthub', 'GET', `/v1/${kind}/${bundle}/EntityAssignments`)) as { results?: { object_sid?: unknown }[] } | null;
    const out: Record<string, string> = {};
    for (const a of listed?.results ?? []) {
      const sid = text(a.object_sid);
      const path = sid.startsWith('IT') ? `/v1/EndUsers/${sid}` : sid.startsWith('RD') ? `/v1/SupportingDocuments/${sid}` : null;
      if (path === null) continue;
      const got = (await call('trusthub', 'GET', path)) as { type?: unknown } | null;
      if (text(got?.type) !== '') out[text(got?.type)] = sid;
    }
    return out;
  }

  async function resubmitBrand(account: string, d: Record<string, unknown>, earlier: ReviewRow, askedAs: string): Promise<Filed | null> {
    const r = earlier.resources;
    const brandSid = r['brand'];
    if (brandSid === undefined || r['profile'] === undefined || r['messagingProfile'] === undefined) return null;
    const { auth } = await signIn(account);
    const call = as(auth);
    const got = (await call('messaging', 'GET', `/v1/a2p/BrandRegistrations/${brandSid}`)) as { status?: unknown; tcr_id?: unknown } | null;
    const failed = got?.status === 'FAILED' || got?.status === 'DELETION_FAILED';
    if (failed && text(got.tcr_id) === '') return null;
    if (!failed) {
      const resources: Record<string, string> = { ...r, resubmitted: askedAs };
      await store.reopenReview(earlier.ref, resources);
      return { ok: true, resources };
    }
    const filing = brandFiling(d);
    const { address } = filing;
    if (!address) return { ok: false, reason: 'An A2P brand needs the business address.', field: 'address' };
    const known = { ...r };
    if (known['info'] === undefined || known['messagingInfo'] === undefined || known['addressDocument'] === undefined) {
      const profileUsers = await endUsersOf(call, 'CustomerProfiles', r['profile']);
      const messagingUsers = await endUsersOf(call, 'TrustProducts', r['messagingProfile']);
      const info = profileUsers[filing.info.type];
      const representative = profileUsers['authorized_representative_1'];
      const addressDocument = profileUsers['customer_profile_address'];
      const messagingInfo = messagingUsers[filing.messaging.type];
      if (info !== undefined && known['info'] === undefined) known['info'] = info;
      if (representative !== undefined && known['representative'] === undefined) known['representative'] = representative;
      if (addressDocument !== undefined && known['addressDocument'] === undefined) known['addressDocument'] = addressDocument;
      if (messagingInfo !== undefined && known['messagingInfo'] === undefined) known['messagingInfo'] = messagingInfo;
    }
    const update = async (sid: string | undefined, name: string, attributes: Record<string, unknown>) => {
      if (sid !== undefined) await call('trusthub', 'POST', `/v1/EndUsers/${sid}`, { FriendlyName: name, Attributes: JSON.stringify(attributes) });
    };
    await update(known['info'], filing.legalName, filing.info.attributes);
    if (filing.representative !== null) await update(known['representative'], filing.contactName, filing.representative);
    await update(known['messagingInfo'], filing.legalName, filing.messaging.attributes);
    const addressSid = await addressIn(account, filing.legalName, address);
    known['address'] = addressSid;
    if (known['addressDocument'] !== undefined) await call('trusthub', 'POST', `/v1/SupportingDocuments/${known['addressDocument']}`, { FriendlyName: `${filing.legalName} address`, Attributes: JSON.stringify({ address_sids: addressSid }) });
    for (const [kind, bundle, policy] of [
      ['CustomerProfiles', r['profile'], filing.sole ? POLICY.starterProfile : POLICY.secondaryProfile],
      ['TrustProducts', r['messagingProfile'], filing.sole ? POLICY.soleProprietor : POLICY.a2pProfile],
    ] as const) {
      const incomplete = await fileBundle(call, kind, bundle, policy, []);
      if (incomplete !== null) return { ok: false, reason: incomplete, field: null };
    }
    const claim = `ask:resubmit:${askedAs}`;
    if (await store.claimAsk(earlier.ref, claim, '{}')) {
      try {
        await call('messaging', 'POST', `/v1/a2p/BrandRegistrations/${brandSid}`);
      } catch (error) {
        if (error instanceof TwilioError && error.status >= 400 && error.status < 500) await store.dropAsk(earlier.ref, claim);
        throw error;
      }
    }
    const resources: Record<string, string> = { ...known, resubmitted: askedAs, ...(filing.listed ? { listed: '1' } : {}) };
    await store.reopenReview(earlier.ref, resources);
    return { ok: true, resources };
  }
  const serviceName = (askedAs: string): string => `mados campaign ${askedAs}`.slice(0, 64);
  const gone = (error: unknown): boolean => error instanceof TwilioError && error.status === 404;
  const refusal = (error: unknown): boolean => error instanceof TwilioError && error.status >= 400 && error.status < 500;

  const campaignRefOf = (account: string, askedAs: string): string => `campaign:${createHash('sha256').update(`${account}:${askedAs}`).digest('hex').slice(0, 40)}`;

  async function serviceNamed(call: ReturnType<typeof as>, askedAs: string): Promise<string | undefined> {
    const services = (await call('messaging', 'GET', '/v1/Services', undefined, { query: { PageSize: 1000 } })) as { services?: { sid?: unknown; friendly_name?: unknown }[] } | null;
    const named = (services?.services ?? []).find((s) => s.friendly_name === serviceName(askedAs));
    return typeof named?.sid === 'string' ? named.sid : undefined;
  }

  type Held = { sid: string; tcr: string | null; brand: string | null };
  const heldOf = (c: { sid?: unknown; campaign_id?: unknown; brand_registration_sid?: unknown } | null | undefined): Held | null =>
    typeof c?.sid === 'string' && c.sid.startsWith('QE') ? { sid: c.sid, tcr: text(c.campaign_id) || null, brand: text(c.brand_registration_sid) || null } : null;

  async function campaignIn(call: ReturnType<typeof as>, service: string): Promise<Held | null> {
    const listed = (await call('messaging', 'GET', `/v1/Services/${service}/Compliance/Usa2p`)) as { compliance?: { sid?: unknown; campaign_id?: unknown; brand_registration_sid?: unknown }[] } | null;
    return (listed?.compliance ?? []).map(heldOf).find((c) => c !== null) ?? null;
  }

  async function sharedWith(review: ReviewRow, service: string): Promise<boolean> {
    return (await store.reviewsOf(review.accountSid, 'a2p-campaign')).some((r) => r.ref !== review.ref && r.status !== 'withdrawn' && r.resources['service'] === service && r.resources['campaign'] !== undefined);
  }

  const kept = (review: ReviewRow, resources: Record<string, string>) => store.keepReview({ ref: review.ref, accountSid: review.accountSid, kind: review.kind, askedAs: review.askedAs, resources });

  async function fileCampaign(account: string, d: Record<string, unknown>, askedAs: string): Promise<ReviewAnswer> {
    const refused = (reason: string, field: string | null = null): ReviewAnswer => ({ ref: `refused:${askedAs}`, status: 'rejected', reason, field });
    const brand = await store.review(text(d['brandRef']));
    const brandSid = brand?.resources['brand'];
    if (!brand || brand.accountSid !== account || brandSid === undefined) return refused('The carrier does not know this brand in the Sub-account.', 'brandId');
    const { auth } = await signIn(account);
    const call = as(auth);
    const samples = Array.isArray(d['samples']) ? (d['samples'] as unknown[]).map(text).filter((s) => s !== '') : [];
    const joined = samples.join(' ');
    const sole = d['carrierGroup'] === 'light';
    const marks: Record<string, string> = sole ? { sole: '1' } : {};
    const content: Form = {
      Description: text(d['description']),
      MessageFlow: text(d['optIn']),
      MessageSamples: samples,
      HasEmbeddedLinks: /https?:\/\//.test(joined),
      HasEmbeddedPhone: /\+?\d[\d\s().-]{7,}\d/.test(joined),
      AgeGated: d['ageGated'] === true,
      DirectLending: d['directLending'] === true,
      ...(text(d['privacyPolicyUrl']) === '' ? {} : { PrivacyPolicyUrl: text(d['privacyPolicyUrl']) }),
      ...(text(d['termsUrl']) === '' ? {} : { TermsAndConditionsUrl: text(d['termsUrl']) }),
    };
    const keywords = (Array.isArray(d['optInKeywords']) ? (d['optInKeywords'] as unknown[]).map(text) : []).map((k) => k.trim().toUpperCase()).filter((k) => k !== '');
    const fixed = {
      useCase: sole ? 'SOLE_PROPRIETOR' : d['brandType'] === 'low-volume' && text(d['useCase']) === 'mixed' ? 'LOW_VOLUME' : (USE_CASE[text(d['useCase'])] ?? 'MIXED'),
      optOut: text(d['optOutReply']),
      help: text(d['helpReply']),
      optInMessage: keywords.length === 0 ? '' : text(d['optInMessage']),
      keywords,
    };
    const create: Form = {
      BrandRegistrationSid: brandSid,
      ...content,
      UsAppToPersonUsecase: fixed.useCase,
      OptOutMessage: fixed.optOut,
      HelpMessage: fixed.help,
      ...(keywords.length === 0 ? {} : { OptInKeywords: keywords, OptInMessage: fixed.optInMessage }),
    };

    const asked = await store.reviewAsked(account, 'a2p-campaign', askedAs);
    if (asked !== null) {
      const inPlace = asked.resources['corrected'] === askedAs ? { inPlace: true as const } : {};
      if (asked.status !== 'pending' || asked.resources['campaign'] !== undefined) return { ref: asked.ref, status: answered(asked.status), reason: asked.reason, field: null, ...inPlace };
      if (asked.ref.startsWith(UNKNOWN)) return { ref: asked.ref, status: 'pending', reason: null, field: null, unknown: true };
      return finishCampaign(call, asked, create, true);
    }

    const named = text(d['replaces']);
    const replaced = named === '' ? null : await store.review(named);
    const earlier = replaced !== null && replaced.kind === 'a2p-campaign' && replaced.accountSid === account && replaced.status !== 'withdrawn' ? replaced : null;
    if (earlier !== null) {
      const service = earlier.resources['service'];
      const campaign = earlier.resources['campaign'];
      if (options.campaignUpdates === true && service !== undefined && campaign !== undefined) {
        const got = (await call('messaging', 'GET', `/v1/Services/${service}/Compliance/Usa2p/${campaign}`)) as CampaignJson | null;
        const status = text(got?.campaign_status);
        if (earlier.resources['correcting'] === askedAs && status !== 'FAILED') return correctedInPlace(earlier, askedAs, false);
        if (status !== 'FAILED') return refused(`The carrier's campaign is ${status.toLowerCase().replace(/_/g, ' ') || 'not failed'}, so it is not filed again.`);
        if (sameFixed(got, fixed)) return correctInPlace(call, earlier, askedAs, content);
      }
    }
    if (d['inPlaceOnly'] === true) return refused('The carrier registers this correction as a new campaign in place of the failed one, vetted again for its fee.');
    const row = await store.keepReview({ ref: campaignRefOf(account, askedAs), accountSid: account, kind: 'a2p-campaign', askedAs, resources: { brand: brandSid, ...marks } });
    if (earlier !== null) {
      const withdrawn = await withdrawCampaign(call, earlier).catch(async (error: unknown) => {
        await store.dropReview(row.ref);
        throw error;
      });
      if (!withdrawn.ok) {
        await store.dropReview(row.ref);
        return refused(withdrawn.reason);
      }
    }
    return finishCampaign(call, row, create, false);
  }

  type CampaignJson = { campaign_status?: unknown; us_app_to_person_usecase?: unknown; opt_out_message?: unknown; help_message?: unknown; opt_in_message?: unknown; opt_in_keywords?: unknown; errors?: unknown; rate_limits?: unknown; date_updated?: unknown };

  function sameFixed(got: CampaignJson | null, fixed: { useCase: string; optOut: string; help: string; optInMessage: string; keywords: string[] }): boolean {
    const theirs = (Array.isArray(got?.opt_in_keywords) ? (got.opt_in_keywords as unknown[]).map(text) : text(got?.opt_in_keywords).split(',')).map((k) => k.trim().toUpperCase()).filter((k) => k !== '');
    return (
      text(got?.us_app_to_person_usecase) === fixed.useCase &&
      text(got?.opt_out_message) === fixed.optOut &&
      text(got?.help_message) === fixed.help &&
      text(got?.opt_in_message) === fixed.optInMessage &&
      sameValue([...theirs].sort(), [...fixed.keywords].sort())
    );
  }

  async function correctInPlace(call: ReturnType<typeof as>, earlier: ReviewRow, askedAs: string, content: Form): Promise<ReviewAnswer> {
    await kept(earlier, { correcting: askedAs });
    try {
      await call('messaging', 'POST', `/v1/Services/${earlier.resources['service'] ?? ''}/Compliance/Usa2p/${earlier.resources['campaign'] ?? ''}`, content);
    } catch (error) {
      if (refusal(error)) throw error;
      fail(error);
      return correctedInPlace(earlier, askedAs, true);
    }
    return correctedInPlace(earlier, askedAs, false);
  }

  async function correctedInPlace(earlier: ReviewRow, askedAs: string, unknown: boolean): Promise<ReviewAnswer> {
    const again = await store.refileReview(earlier.ref, askedAs, { corrected: askedAs });
    return { ref: again.ref, status: answered(again.status), reason: again.reason, field: null, inPlace: true, ...(unknown ? { unknown: true as const } : {}) };
  }

  async function finishCampaign(call: ReturnType<typeof as>, row: ReviewRow, create: Form, again: boolean): Promise<ReviewAnswer> {
    let service = row.resources['service'] ?? (again ? await serviceNamed(call, row.askedAs) : undefined);
    const made = service === undefined;
    service ??= sidOf(await call('messaging', 'POST', '/v1/Services', { FriendlyName: serviceName(row.askedAs), UseInboundWebhookOnNumber: true }), 'MG');
    await kept(row, { service });
    let campaign = made ? null : await campaignIn(call, service);
    if (campaign === null) {
      try {
        campaign = heldOf((await call('messaging', 'POST', `/v1/Services/${service}/Compliance/Usa2p`, create)) as Parameters<typeof heldOf>[0]);
        if (campaign === null) throw new TwilioError(502, 'The carrier did not say which campaign it made.', null);
      } catch (error) {
        if (!refusal(error)) throw error;
        campaign = await campaignIn(call, service);
        if (campaign === null) {
          if (made) await call('messaging', 'DELETE', `/v1/Services/${service}`).catch(fail);
          await store.dropReview(row.ref);
          throw error;
        }
      }
    }
    const done = await kept(row, { service, campaign: campaign.sid, ...(campaign.tcr === null ? {} : { tcr: campaign.tcr }) });
    return { ref: done.ref, status: answered(done.status), reason: done.reason, field: null };
  }

  async function withdrawCampaign(call: ReturnType<typeof as>, review: ReviewRow): Promise<{ ok: true } | { ok: false; reason: string }> {
    const service = review.resources['service'] ?? (review.resources['campaign'] === undefined ? await serviceNamed(call, review.askedAs) : undefined);
    if (service !== undefined) {
      const shared = await sharedWith(review, service);
      const campaign = review.resources['campaign'] ?? (shared ? undefined : (await campaignIn(call, service))?.sid);
      if (campaign !== undefined) {
        try {
          await call('messaging', 'DELETE', `/v1/Services/${service}/Compliance/Usa2p/${campaign}`);
        } catch (error) {
          if (!gone(error)) {
            if (refusal(error)) return { ok: false, reason: reasonOf(error) };
            throw error;
          }
        }
      }
      if (!shared) await call('messaging', 'DELETE', `/v1/Services/${service}`).catch((error: unknown) => (gone(error) ? undefined : fail(error)));
    }
    await store.withdrawReview(review.ref);
    return { ok: true };
  }

  const notices = (): string | null => (options.noticesEmail ?? '').trim() || null;
  const notSetUp = (what: string) => ({ ok: false as const, reason: withDetails(`Filing ${what} with the carrier is not set up yet. Contact support.`, 'TWILIO_NOTICES_EMAIL is not set on this server.'), field: null });
  const fileOf = (u: Upload) => ({ fileName: u.fileName, contentType: u.contentType, content: Buffer.from(u.contentBase64, 'base64') });
  const uploads = (value: unknown): Upload[] =>
    (Array.isArray(value) ? value : []).filter((u): u is Upload => typeof (u as Upload | null)?.fileName === 'string' && typeof (u as Upload).contentBase64 === 'string' && typeof (u as Upload).contentType === 'string');

  type Filed = { ok: true; resources: Record<string, string> } | { ok: false; reason: string; field: string | null };
  type TollFreeStanding = 'approved' | 'pending';

  const DOCUMENT_TYPE: Readonly<Record<string, string>> = { 'proof-of-address': 'utility_bill', 'business-registration': 'business_registration', 'identity': 'passport' };

  const bundleField = (requirement: string): string => (/address/i.test(requirement) ? 'address' : /document|registration|bill|proof/i.test(requirement) ? 'documents' : 'details');

  const regulations = new Map<string, { at: number; read: Promise<Regulation | null> }>();
  let reading = 0;
  const waiting: (() => void)[] = [];
  async function readRegulation(country: string, numberType: string): Promise<Regulation | null> {
    while (reading >= REGULATION_READS) await new Promise<void>((go) => waiting.push(go));
    reading++;
    try {
      const found = (await client.call({ host: 'numbers', method: 'GET', path: '/v2/RegulatoryCompliance/Regulations', query: { IsoCountry: country, NumberType: carrierNumberType(numberType), EndUserType: 'business', IncludeConstraints: true } })) as {
        results?: unknown[];
        regulations?: unknown[];
      } | null;
      return [...(found?.results ?? []), ...(found?.regulations ?? [])].map((r) => regulationOf(r, country)).find((r) => r !== null) ?? null;
    } finally {
      reading--;
      waiting.shift()?.();
    }
  }
  function regulation(country: string, numberType: string): Promise<Regulation | null> {
    const key = `${country.toUpperCase()}:${numberType}`;
    const kept = regulations.get(key);
    if (kept !== undefined && performance.now() - kept.at < REGULATION_KEPT_MS) return kept.read;
    const read = readRegulation(country.toUpperCase(), numberType);
    regulations.set(key, { at: performance.now(), read });
    read.catch(() => {
      if (regulations.get(key)?.read === read) regulations.delete(key);
    });
    return read;
  }

  async function fileRegulatory(account: string, d: Record<string, unknown>, resources: Record<string, string>): Promise<Filed> {
    const email = notices();
    if (email === null) return notSetUp('regulatory bundles');
    const address = d['address'] as Address | null;
    if (!address) return { ok: false, reason: 'A regulatory bundle needs the business address.', field: 'address' };
    const { auth } = await signIn(account);
    const call = as(auth);
    const country = text(d['country']).toUpperCase();
    const ourType = text(d['numberType']) || 'local';
    const numberType = carrierNumberType(ourType);
    const businessName = text(d['businessName']);
    const rules = await regulation(country, ourType);
    const details: Record<string, string> = { business_name: businessName };
    for (const [key, value] of Object.entries((d['details'] ?? {}) as Record<string, unknown>)) if (typeof value === 'string' && value !== '') details[key] = value;
    Object.assign(details, rules?.answered ?? {});
    const regulationSid = rules?.sid ?? null;
    const bundle = sidOf(
      await call('numbers', 'POST', '/v2/RegulatoryCompliance/Bundles', {
        FriendlyName: `mados ${businessName}`.slice(0, 64),
        Email: email,
        StatusCallback: callback,
        ...(regulationSid === null ? { IsoCountry: country, NumberType: numberType, EndUserType: 'business' } : { RegulationSid: regulationSid }),
      }),
      'BU',
    );
    resources['bundle'] = bundle;
    const endUser = sidOf(await call('numbers', 'POST', '/v2/RegulatoryCompliance/EndUsers', { FriendlyName: businessName.slice(0, 64), Type: 'business', Attributes: JSON.stringify(details) }), 'IT');
    const addressSid = await addressIn(account, businessName, address);
    resources['address'] = addressSid;
    const items = [endUser];
    const attributesOf = (type: string): Record<string, unknown> => {
      const fields = rules?.documents.flatMap((doc) => doc.accepted).find((a) => a.type === type)?.fields ?? ['address_sids', 'business_name'];
      const out: Record<string, unknown> = {};
      for (const f of fields) {
        if (f === 'address_sids') out[f] = [addressSid];
        else if (details[f] !== undefined) out[f] = details[f];
      }
      return out;
    };
    const filed = new Set<string>();
    for (const document of uploads(d['documents'])) {
      const type = DOCUMENT_TYPE[document.kind ?? ''] ?? (document.kind ?? '').replace(/-/g, '_');
      filed.add(type);
      const made = await call('numbersUpload', 'POST', '/v2/RegulatoryCompliance/SupportingDocuments', undefined, {
        multipart: { fields: { FriendlyName: document.fileName.slice(0, 64), Type: type, Attributes: JSON.stringify(attributesOf(type)) }, fileField: 'File', file: fileOf(document) },
      });
      items.push(sidOf(made, 'RD'));
    }
    const named = (Array.isArray(d['fromAddress']) ? (d['fromAddress'] as unknown[]) : []).map(text).filter((type) => type !== '');
    const needed = (rules?.documents ?? []).flatMap((doc) => {
      if (doc.accepted.some((a) => a.file && filed.has(a.type))) return [];
      const kind = doc.accepted.find((a) => !a.file);
      return kind === undefined ? [] : [kind.type];
    });
    for (const type of new Set([...named, ...needed])) {
      if (filed.has(type)) continue;
      filed.add(type);
      items.push(sidOf(await call('numbers', 'POST', '/v2/RegulatoryCompliance/SupportingDocuments', { FriendlyName: `${businessName} address`.slice(0, 64), Type: type, Attributes: JSON.stringify({ address_sids: [addressSid] }) }), 'RD'));
    }
    for (const item of items) await call('numbers', 'POST', `/v2/RegulatoryCompliance/Bundles/${bundle}/ItemAssignments`, { ObjectSid: item });
    const evaluation = (await call('numbers', 'POST', `/v2/RegulatoryCompliance/Bundles/${bundle}/Evaluations`)) as Evaluation | null;
    if (evaluation?.status === 'noncompliant') {
      const failed = failures(evaluation);
      return { ok: false, reason: `The carrier finds the bundle incomplete${failed.length ? `: ${failed.map((f) => f.what).join(', ')}` : ''}.`, field: failed[0] ? bundleField(failed[0].requirement) : null };
    }
    await call('numbers', 'POST', `/v2/RegulatoryCompliance/Bundles/${bundle}`, { Status: 'pending-review' });
    return { ok: true, resources };
  }

  const TOLL_FREE_USE: Readonly<Record<string, string>> = {
    'customer-care': 'CUSTOMER_CARE',
    marketing: 'MARKETING',
    'appointment-reminders': 'ACCOUNT_NOTIFICATIONS',
    notifications: 'ACCOUNT_NOTIFICATIONS',
    'account-notifications': 'ACCOUNT_NOTIFICATIONS',
    'two-factor': 'TWO_FACTOR_AUTHENTICATION',
    delivery: 'DELIVERY_NOTIFICATIONS',
    'delivery-notifications': 'DELIVERY_NOTIFICATIONS',
    'fraud-alerts': 'FRAUD_ALERT_MESSAGING',
    'security-alerts': 'SECURITY_ALERT',
    events: 'EVENTS',
    'charity-nonprofit': 'CHARITY_NONPROFIT',
    polling: 'POLLING_AND_VOTING_NON_POLITICAL',
    'public-service': 'PUBLIC_SERVICE_ANNOUNCEMENT',
  };
  const OPT_IN: Readonly<Record<string, string>> = { 'web-form': 'WEB_FORM', verbal: 'VERBAL', 'paper-form': 'PAPER_FORM', text: 'VIA_TEXT', 'qr-code': 'MOBILE_QR_CODE', import: 'IMPORT' };
  const BUSINESS_TYPE: Readonly<Record<string, string>> = { 'sole-proprietorship': 'SOLE_PROPRIETOR', 'non-profit': 'NON_PROFIT', government: 'GOVERNMENT', public: 'PUBLIC_PROFIT' };
  const REGISTRATION_AUTHORITY: Readonly<Record<string, string>> = { US: 'EIN', CA: 'CBN', GB: 'CRN', AU: 'ABN', NZ: 'NZBN', FR: 'SIREN', DE: 'USt-IdNr', ES: 'CIF', PT: 'NIF', BR: 'CNPJ', CH: 'UID' };
  const VOLUMES = [10, 100, 1_000, 10_000, 100_000, 250_000, 500_000, 750_000, 1_000_000, 5_000_000] as const;
  const volumeOf = (n: number): string => {
    const band = VOLUMES.find((v) => n <= v);
    return band === undefined ? '10,000,000+' : band.toLocaleString('en-US');
  };

  type TollFreeJson = { sid?: unknown; status?: unknown; edit_allowed?: unknown; edit_expiration?: unknown; rejection_reason?: unknown; rejection_reasons?: { reason?: unknown }[] | null; external_reference_id?: unknown };

  const editable = async (v: TollFreeJson): Promise<boolean> => {
    if (v.edit_allowed !== true) return false;
    const until = Date.parse(text(v.edit_expiration));
    return Number.isNaN(until) || until > (await store.now()).getTime();
  };

  async function fileTollFree(account: string, d: Record<string, unknown>, askedAs: string, progress: Record<string, string>): Promise<Filed & { refiled?: boolean; standing?: TollFreeStanding }> {
    const held = await store.numberByRef(text(d['numberRef']));
    if (held === null || held.numberSid === null || held.accountSid !== account) return { ok: false, reason: 'The number is not in service in the Sub-account’s carrier account.', field: 'id' };
    progress['number'] = held.numberSid;
    const { auth } = await signIn(account);
    const call = as(auth);
    const listed = (await call('messaging', 'GET', '/v1/Tollfree/Verifications', undefined, { query: { TollfreePhoneNumberSid: held.numberSid, PageSize: 20 } })) as { verifications?: TollFreeJson[] } | null;
    const earlier = (listed?.verifications ?? []).find((v) => typeof v.sid === 'string');
    if (earlier && typeof earlier.sid === 'string' && earlier.status !== 'TWILIO_REJECTED') {
      return { ok: true, resources: { verification: earlier.sid }, standing: earlier.status === 'TWILIO_APPROVED' ? 'approved' : 'pending' };
    }
    const business = (d['business'] ?? {}) as { name?: unknown; website?: unknown; address?: Address | null; contact?: { name?: unknown; email?: unknown; phone?: unknown } | null; type?: unknown; registrationNumber?: unknown; registrationCountry?: unknown };
    const email = notices() ?? (text(business.contact?.email) || null);
    if (email === null) return notSetUp('toll-free verification');
    const name = text(business.name);
    const website = text(business.website);
    const proof = (Array.isArray(d['optInProof']) ? (d['optInProof'] as unknown[]) : []).map(text).filter((u) => /^https:\/\//.test(u));
    const privacy = text(d['privacyPolicyUrl']);
    const terms = text(d['termsUrl']);
    if (name === '') return { ok: false, reason: 'The carrier needs the business name for toll-free verification.', field: 'business.name' };
    if (website === '') return { ok: false, reason: 'The carrier needs the business website for toll-free verification.', field: 'business.website' };
    if (proof.length === 0) return { ok: false, reason: 'The carrier needs a link (https) to a picture of how people opt in, such as the form they fill in.', field: 'optInProof' };
    const samples = (Array.isArray(d['samples']) ? (d['samples'] as unknown[]) : []).map(text).filter((x) => x !== '');
    const useCase = text(d['useCase']);
    const optIn = text(d['optIn']);
    const type = BUSINESS_TYPE[text(business.type)] ?? 'PRIVATE_PROFIT';
    const [first = '', ...rest] = text(business.contact?.name).trim().split(/\s+/);
    const a = business.address ?? null;
    const registration = text(business.registrationNumber);
    const registeredIn = (text(business.registrationCountry) || a?.country || 'US').toUpperCase();
    const form: Form = {
      BusinessName: name,
      BusinessWebsite: website,
      NotificationEmail: email,
      UseCaseCategories: [TOLL_FREE_USE[useCase] ?? 'ACCOUNT_NOTIFICATIONS'],
      UseCaseSummary: text(d['description']) || `${useCase.replace(/-/g, ' ')} texts from ${name} to people who opted in: ${optIn}`.slice(0, 1000),
      ProductionMessageSample: samples.join('\n').slice(0, 1000),
      OptInImageUrls: proof,
      OptInType: OPT_IN[text(d['optInType'])] ?? (/\btext/i.test(optIn) ? 'VIA_TEXT' : /web|online|form|site/i.test(optIn) ? 'WEB_FORM' : /paper/i.test(optIn) ? 'PAPER_FORM' : 'VERBAL'),
      MessageVolume: volumeOf(typeof d['monthlyVolume'] === 'number' ? d['monthlyVolume'] : 1_000),
      TollfreePhoneNumberSid: held.numberSid,
      ExternalReferenceId: askedAs,
      BusinessType: type,
      ...(a ? { BusinessStreetAddress: a.lines[0] ?? '', BusinessStreetAddress2: a.lines.slice(1).join(', ') || undefined, BusinessCity: a.city, BusinessStateProvinceRegion: a.region ?? undefined, BusinessPostalCode: a.postalCode ?? undefined, BusinessCountry: a.country } : {}),
      ...(first === '' ? {} : { BusinessContactFirstName: first, BusinessContactLastName: rest.join(' ') || first }),
      ...(text(business.contact?.email) === '' ? {} : { BusinessContactEmail: text(business.contact?.email) }),
      ...(text(business.contact?.phone) === '' ? {} : { BusinessContactPhone: text(business.contact?.phone) }),
      ...(type === 'SOLE_PROPRIETOR' || registration === '' ? {} : { BusinessRegistrationNumber: registration, BusinessRegistrationAuthority: REGISTRATION_AUTHORITY[registeredIn] ?? 'OTHER', BusinessRegistrationCountry: registeredIn }),
      ...(privacy === '' ? {} : { PrivacyPolicyUrl: privacy }),
      ...(terms === '' ? {} : { TermsAndConditionsUrl: terms }),
      ...(text(d['optInConfirmation']) === '' ? {} : { OptInConfirmationMessage: text(d['optInConfirmation']) }),
      ...(text(d['helpReply']) === '' ? {} : { HelpMessageSample: text(d['helpReply']) }),
      ...(typeof d['ageGated'] === 'boolean' ? { AgeGatedContent: d['ageGated'] } : {}),
    };
    if (earlier && typeof earlier.sid === 'string') {
      if (await editable(earlier)) {
        const edit = Object.fromEntries(Object.entries(form).filter(([key]) => key !== 'TollfreePhoneNumberSid' && key !== 'ExternalReferenceId'));
        await call('messaging', 'POST', `/v1/Tollfree/Verifications/${earlier.sid}`, { ...edit, EditReason: 'Corrected as the carrier asked.' });
        return { ok: true, resources: { verification: earlier.sid }, refiled: true };
      }
    }
    if (privacy === '') return { ok: false, reason: "The carrier needs a link to the business's privacy policy for toll-free verification.", field: 'privacyPolicyUrl' };
    if (terms === '') return { ok: false, reason: "The carrier needs a link to the business's terms and conditions for toll-free verification.", field: 'termsUrl' };
    if (earlier && typeof earlier.sid === 'string') {
      await call('messaging', 'DELETE', `/v1/Tollfree/Verifications/${earlier.sid}`).catch((error: unknown) => {
        if (!gone(error)) throw error;
      });
    }
    return { ok: true, resources: { verification: sidOf(await call('messaging', 'POST', '/v1/Tollfree/Verifications', form), 'HH') } };
  }

  const tollFreeReason = (v: TollFreeJson): string =>
    withDetails('The carrier did not verify the number for texting. Correct what it found, then submit the verification again.', text(v.rejection_reason) || (v.rejection_reasons ?? []).map((r) => text(r.reason)).filter(Boolean).join(' ') || null);

  const parentFor = async (account: string): Promise<string> => (options.parentOf ? options.parentOf(account) : client.accountSid);
  const portHooks = new Set<string>();

  async function filePort(account: string, d: Record<string, unknown>): Promise<Filed> {
    if (options.portingEnabled === false) return { ok: false, reason: 'Number transfers are disabled in this environment.', field: null };
    const numbers = (Array.isArray(d['numbers']) ? (d['numbers'] as unknown[]) : []).map(text).filter((n) => n !== '');
    const [bill] = uploads(d['bill'] === undefined || d['bill'] === null ? [] : [d['bill']]);
    const holderEmail = text(d['authorisedEmail']);
    if (!bill) return { ok: false, reason: 'The carrier needs the latest bill from the current carrier, showing the account holder, the address and these numbers.', field: 'bill' };
    if (holderEmail === '') return { ok: false, reason: 'The carrier sends the letter of authorisation to the account holder to sign: give their email.', field: 'authorisedEmail' };
    const address = d['address'] as Address | null;
    if (!address) return { ok: false, reason: 'A port needs the address on the current carrier’s account.', field: 'address' };
    const parent = await parentFor(account);
    if (!portHooks.has(parent)) {
      await client.call({ host: 'numbers', method: 'POST', path: '/v1/Porting/Configuration/Webhook', json: { port_in_target_url: `${callback}?port=1` }, parent }).catch(fail);
      portHooks.add(parent);
    }
    const document = sidOf(await client.call({ host: 'numbersUpload', method: 'POST', path: '/v1/Documents', multipart: { fields: { document_type: 'utility_bill', friendly_name: bill.fileName.slice(0, 64) }, fileField: 'File', file: fileOf(bill) }, parent }), 'RD');
    const pin = text(d['accountPin']);
    const notice = notices();
    const submitted = Date.parse(text(d['submittedAt']));
    const earliest = Number.isFinite(submitted) ? new Date(submitted + 8 * 86_400_000).toISOString().slice(0, 10) : null;
    const made = (await client.call({
      host: 'numbers',
      method: 'POST',
      path: '/v1/Porting/PortIn',
      parent,
      json: {
        account_sid: account,
        documents: [document],
        phone_numbers: numbers.map((n) => ({ phone_number: n, ...(pin === '' ? {} : { pin }) })),
        losing_carrier_information: {
          customer_type: 'Business',
          customer_name: text(d['businessName']) || text(d['authorisedName']),
          account_number: text(d['accountNumber']),
          account_telephone_number: numbers[0] ?? '',
          address: { street: address.lines[0] ?? '', street_2: address.lines.slice(1).join(', '), city: address.city, state: address.region ?? '', zip: address.postalCode ?? '', country: address.country },
          authorized_representative: text(d['authorisedName']),
          authorized_representative_email: holderEmail,
        },
        ...(notice === null ? {} : { notification_emails: [notice] }),
        ...(earliest === null ? {} : { target_port_in_date: earliest }),
      },
    })) as { port_in_request_sid?: unknown } | null;
    const sid = text(made?.port_in_request_sid);
    if (!sid.startsWith('KW')) throw new TwilioError(502, 'The carrier did not say which port request it made.', null);
    return { ok: true, resources: { port: sid } };
  }

  async function findUnknown(review: ReviewRow, call: ReturnType<typeof as>): Promise<{ review: ReviewRow; filed: boolean | null }> {
    const r = review.resources;
    let found: Record<string, string> = {};
    if (review.kind === 'a2p-brand' && r['brand'] === undefined && r['profile'] !== undefined && r['messagingProfile'] !== undefined) {
      const listed = (await call('messaging', 'GET', '/v1/a2p/BrandRegistrations', undefined, { query: { PageSize: 1000 } })) as { data?: { sid?: unknown; customer_profile_bundle_sid?: unknown; a2p_profile_bundle_sid?: unknown }[] } | null;
      const brand = (listed?.data ?? []).find((b) => b.customer_profile_bundle_sid === r['profile'] && b.a2p_profile_bundle_sid === r['messagingProfile']);
      if (typeof brand?.sid === 'string') found = { brand: brand.sid };
    }
    if (review.kind === 'a2p-campaign' && r['campaign'] === undefined) {
      const service = r['service'] ?? (await serviceNamed(call, review.askedAs));
      if (service !== undefined && !(await sharedWith(review, service))) {
        const campaign = await campaignIn(call, service);
        if (campaign !== null && (r['brand'] === undefined || campaign.brand === null || campaign.brand === r['brand'])) {
          found = { service, campaign: campaign.sid, ...(campaign.tcr === null ? {} : { tcr: campaign.tcr }) };
        } else if (r['service'] === undefined) found = { service };
      }
    }
    if (review.kind === 'toll-free' && r['verification'] === undefined && r['number'] !== undefined) {
      const listed = (await call('messaging', 'GET', '/v1/Tollfree/Verifications', undefined, { query: { TollfreePhoneNumberSid: r['number'], PageSize: 20 } })) as { verifications?: TollFreeJson[] } | null;
      const verification = (listed?.verifications ?? []).find((v) => typeof v.sid === 'string');
      if (typeof verification?.sid === 'string') found = { verification: verification.sid };
    }
    if (review.kind === 'regulatory-bundle' && r['bundle'] !== undefined) {
      const got = (await call('numbers', 'GET', `/v2/RegulatoryCompliance/Bundles/${r['bundle']}`)) as { status?: unknown } | null;
      if (got?.status !== 'draft') return { review, filed: true };
    }
    const kept = Object.keys(found).length === 0 ? review : await store.keepReview({ ref: review.ref, accountSid: review.accountSid, kind: review.kind, askedAs: review.askedAs, resources: found });
    const final = { 'a2p-brand': 'brand', 'a2p-campaign': 'campaign', 'toll-free': 'verification', port: 'port', 'regulatory-bundle': null, 'caller-id': null }[review.kind];
    if (final !== null && kept.resources[final] !== undefined) return { review: kept, filed: true };
    return { review: kept, filed: review.ageSeconds < UNKNOWN_HOURS * 3_600 ? null : false };
  }

  async function brandFacts(review: ReviewRow, call: ReturnType<typeof as>): Promise<{ facts: BrandFacts; decision: ReviewRow['status'] } | null> {
    const r = review.resources;
    const sid = r['brand'];
    if (sid === undefined) return null;
    type BrandJson = { status?: unknown; identity_status?: unknown; brand_score?: unknown; tcr_id?: unknown; brand_feedback?: unknown; failure_reason?: unknown; errors?: unknown; brand_type?: unknown; russell_3000?: unknown; date_updated?: unknown };
    const got = (await call('messaging', 'GET', `/v1/a2p/BrandRegistrations/${sid}`).catch((error: unknown) => {
      if (error instanceof TwilioError && error.status === 404 && hasAsk(r, 'delete')) return null;
      throw error;
    })) as BrandJson | null;
    if (got === null) return { facts: { status: 'deleted' }, decision: 'approved' };
    const status = BRAND_STATUS[text(got.status)] ?? 'pending';
    const identity = IDENTITY[text(got.identity_status)] ?? null;
    const errors = brandErrors(got.errors);
    const facts: BrandFacts = {
      status,
      identity,
      score: typeof got.brand_score === 'number' ? got.brand_score : null,
      registryId: text(got.tcr_id) || null,
      russell3000: got.russell_3000 === true,
      feedback: (Array.isArray(got.brand_feedback) ? (got.brand_feedback as unknown[]) : []).map(text).filter((f) => f !== ''),
      reason: text(got.failure_reason) || null,
      errors,
      at: text(got.date_updated) || null,
    };
    const verified = identity === 'verified' || identity === 'vetted-verified';
    const sole = r['sole'] === '1' || got.brand_type === 'SOLE_PROPRIETOR';
    if (sole) facts.confirmation = verified ? 'confirmed' : 'sent';
    if (r['listed'] === '1') {
      const failed = errors.filter((e) => e.errorCode !== null && AUTHENTICATION_ERRORS.test(e.errorCode));
      facts.authentication = verified ? 'verified' : failed.length === 0 ? 'pending' : failed.some((e) => /expire|time/i.test(e.description)) ? 'expired' : 'failed';
    }
    if (hasAsk(r, 'vet')) {
      type VettingJson = { vetting_status?: unknown; date_created?: unknown };
      const vettings = (await call('messaging', 'GET', `/v1/a2p/BrandRegistrations/${sid}/Vettings`, undefined, { query: { VettingProvider: 'aegis' } }).catch(() => null)) as { data?: VettingJson[]; results?: VettingJson[] } | null;
      const since = askedAt(r, 'vet');
      const ours = (v: VettingJson) => since === null || Date.parse(text(v.date_created)) >= Math.floor(since / 1000) * 1000;
      const states = [...(vettings?.data ?? []), ...(vettings?.results ?? [])].filter(ours).map((v) => text(v.vetting_status).toUpperCase());
      facts.vetting = identity === 'vetted-verified' || states.includes('SUCCESS') ? 'vetted' : states.includes('FAILED') ? 'failed' : 'pending';
    }
    const inFlight = (sole && !verified) || facts.vetting === 'pending' || facts.authentication === 'pending' || hasAsk(r, 'delete');
    const decision: ReviewRow['status'] =
      status === 'failed' || status === 'suspended' ? 'rejected'
      : status === 'deletion-failed' || status === 'deleted' ? 'approved'
      : status === 'approved' && !inFlight ? 'approved'
      : 'pending';
    return { facts, decision };
  }

  async function readCampaign(call: ReturnType<typeof as>, review: ReviewRow): Promise<{ status: ReviewRow['status']; reason: string | null; detail: ReviewDetail }> {
    let got: CampaignJson | null;
    try {
      got = (await call('messaging', 'GET', `/v1/Services/${review.resources['service'] ?? ''}/Compliance/Usa2p/${review.resources['campaign'] ?? ''}`)) as CampaignJson | null;
    } catch (error) {
      if (!gone(error)) throw error;
      return review.status === 'pending'
        ? { status: 'rejected', reason: 'The carrier no longer has this campaign; submit it again.', detail: { vetted: false } }
        : { status: 'expired', reason: 'The carriers ended the campaign.', detail: { limits: review.detail.limits ?? [], vetted: true } };
    }
    const status = CAMPAIGN_STATUS[text(got?.campaign_status)] ?? 'pending';
    const problems = problemsOf(got?.errors);
    const said = problems.map((p) => p.description).join(' ');
    if (status === 'approved') {
      const at = Date.parse(text(got?.date_updated));
      return { status, reason: null, detail: { limits: limitsOf(got?.rate_limits, review.resources['sole'] === '1'), vetted: true, ...(Number.isFinite(at) ? { decidedAt: new Date(at).toISOString() } : {}) } };
    }
    if (status === 'rejected') return { status, reason: withDetails(problems.length > 0 ? 'The carriers did not approve the campaign. Fix what they found in it, then resubmit.' : 'The carriers did not approve the campaign. Check its wording and links, then resubmit.', said), detail: { problems, vetted: true } };
    if (status === 'suspended' || status === 'expired') return { status, reason: withDetails(status === 'suspended' ? 'The carriers suspended the campaign, so its numbers stop texting US numbers. Contact support to have it looked at.' : 'The carriers ended the campaign. Register a new one and add its numbers to it.', said), detail: { problems, limits: review.detail.limits ?? [], vetted: true } };
    return { status: 'pending', reason: null, detail: {} };
  }

  const sameLimits = (a: readonly ReviewLimit[] | undefined, b: readonly ReviewLimit[] | undefined): boolean => {
    const plain = (list: readonly ReviewLimit[] | undefined) => JSON.stringify((list ?? []).map((l) => [l.carrier, l.perSecond, l.perMinute, l.perDay, l.tier, l.shared]));
    return plain(a) === plain(b);
  };

  async function watch(review: ReviewRow): Promise<ReviewRow> {
    if (review.resources['campaign'] === undefined || review.resources['service'] === undefined) return review;
    const { auth } = await signIn(review.accountSid);
    const read = await readCampaign(as(auth), review);
    if (read.status === 'pending' || (read.status === review.status && sameLimits(read.detail.limits, review.detail.limits))) return review;
    await store.redecideReview(review.ref, read.status, read.reason, read.detail);
    return { ...review, status: read.status, reason: read.reason, detail: read.detail, decisions: review.decisions + 1, reported: false };
  }

  async function check(asked: ReviewRow): Promise<ReviewRow & { facts?: BrandFacts }> {
    let review = asked;
    if (review.status !== 'pending') return review;
    const { auth } = await signIn(review.accountSid);
    const call = as(auth);
    let status: ReviewRow['status'] = 'pending';
    let reason: string | null = null;
    let detail: ReviewDetail = {};
    if (review.ref.startsWith(UNKNOWN) || (review.kind === 'a2p-campaign' && review.resources['campaign'] === undefined)) {
      const found = await findUnknown(review, call);
      review = found.review;
      if (found.filed === false) {
        const reason = 'The carrier has no record of this filing, so it was not filed; submit it again.';
        await store.decideReview(review.ref, 'rejected', reason, { notFiled: true });
        return { ...review, status: 'rejected', reason, detail: { notFiled: true } };
      }
      if (found.filed === null) return review;
    }
    let facts: BrandFacts | undefined;
    if (review.kind === 'a2p-brand') {
      const read = await brandFacts(review, call);
      if (read !== null) {
        facts = read.facts;
        status = read.decision;
        if (status === 'rejected') reason = [read.facts.reason ?? '', ...(read.facts.errors ?? []).map((e) => e.description)].filter(Boolean).join(' ') || (read.facts.status === 'suspended' ? 'The carriers suspended the brand.' : 'The carrier did not register the brand.');
      }
    }
    if (review.kind === 'a2p-campaign' && review.resources['campaign'] && review.resources['service']) {
      const read = await readCampaign(call, review);
      ({ status, reason, detail } = read);
    }
    if (review.kind === 'regulatory-bundle' && review.resources['bundle']) {
      const bundle = review.resources['bundle'];
      const got = (await call('numbers', 'GET', `/v2/RegulatoryCompliance/Bundles/${bundle}`)) as { status?: unknown; failure_reason?: unknown } | null;
      if (got?.status === 'twilio-approved' || got?.status === 'provisionally-approved') status = 'approved';
      if (got?.status === 'twilio-rejected') {
        status = 'rejected';
        const evaluations = (await call('numbers', 'GET', `/v2/RegulatoryCompliance/Bundles/${bundle}/Evaluations`).catch(() => null)) as { results?: Evaluation[] } | null;
        const failed = evaluations?.results?.[0] ? failures(evaluations.results[0]) : [];
        reason = withDetails('The carrier did not approve the business details. Correct what it found, then submit them again.', text(got.failure_reason) || failed.map((f) => f.what).join(', ') || null);
      }
    }
    if (review.kind === 'toll-free' && review.resources['verification']) {
      const got = (await call('messaging', 'GET', `/v1/Tollfree/Verifications/${review.resources['verification']}`)) as TollFreeJson | null;
      if (got?.status === 'TWILIO_APPROVED') status = 'approved';
      if (got?.status === 'TWILIO_REJECTED') {
        status = 'rejected';
        reason = tollFreeReason(got);
      }
    }
    if (review.kind === 'port' && review.resources['port']) {
      const port = review.resources['port'];
      const parent = await parentFor(review.accountSid);
      const got = (await client.call({ host: 'numbers', method: 'GET', path: `/v1/Porting/PortIn/${port}`, parent })) as {
        port_in_request_status?: unknown;
        phone_numbers?: { phone_number?: unknown; port_in_phone_number_status?: unknown; rejection_reason?: unknown }[];
      } | null;
      const state = text(got?.port_in_request_status).toLowerCase().replace(/[\s_-]+/g, '');
      const numbers = got?.phone_numbers ?? [];
      if (state === 'completed') {
        const ported: Record<string, string> = {};
        for (const n of numbers) {
          const number = text(n.phone_number);
          if (number === '' || !options.takeNumber) continue;
          const taken = await options.takeNumber(number, review.accountSid);
          if (taken.ok) ported[`ported:${number}`] = taken.ref;
        }
        await store.keepReview({ ref: review.ref, accountSid: review.accountSid, kind: review.kind, askedAs: review.askedAs, resources: ported });
        review = { ...review, resources: { ...review.resources, ...ported } };
        status = 'approved';
      }
      if (state === 'canceled' || state === 'cancelled' || state === 'expired' || state === 'actionrequired') {
        status = 'rejected';
        reason = numbers.map((n) => text(n.rejection_reason)).filter(Boolean).join(' ') || (state === 'expired' ? 'The port request expired before the letter of authorisation was signed.' : 'The carrier could not complete the port.');
        if (state === 'actionrequired') await client.call({ host: 'numbers', method: 'DELETE', path: `/v1/Porting/PortIn/${port}`, parent }).catch(fail);
      }
    }
    if (review.kind === 'caller-id' && review.resources['phone']) {
      const phone = review.resources['phone'];
      const ids = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${review.accountSid}/OutgoingCallerIds.json`, query: { PhoneNumber: phone } })) as { outgoing_caller_ids?: { phone_number?: unknown }[] } | null;
      if ((ids?.outgoing_caller_ids ?? []).some((c) => c.phone_number === phone)) status = 'approved';
      else {
        const got = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${review.accountSid}/Calls/${review.ref}.json` }).catch((error: unknown) => {
          if (error instanceof TwilioError && error.status === 404) return { status: 'failed' };
          throw error;
        })) as { status?: unknown } | null;
        const over = CALL_OVER[text(got?.status)];
        if (over !== undefined) {
          status = 'rejected';
          reason = over;
        }
      }
    }
    if (status !== 'pending') await store.decideReview(review.ref, status, reason, detail);
    return { ...review, status, reason, detail, ...(facts === undefined ? {} : { facts }) };
  }

  async function reportRegistration(account: string, r: Registration): Promise<void> {
    const held = await store.numberBySid(r.numberSid);
    if (held === null || held.accountSid !== account) return;
    if (r.service === null) return r.deregistration === null ? undefined : finishMove(account, r);
    const where = await store.registration(r.numberSid);
    const removed = r.deregistration === 'done' && where !== null && where.leaving === null && where.service === r.service && !(await inService(account, r.service, r.numberSid));
    if (r.deregistration !== null && !removed) return finishMove(account, r);
    if (where === null) await store.joining({ numberSid: r.numberSid, accountSid: account, service: r.service });
    if (!(await store.registrationEvent(r.numberSid, r.service, r.at))) return;
    const campaign = (await store.reviewsOf(account, 'a2p-campaign')).find((c) => c.status !== 'withdrawn' && c.resources['service'] === r.service);
    const reason = removed ? 'Twilio took the number out of the campaign.' : r.reason;
    await deliverRegistration(account, `twilio:registration:${r.id}`, { numberRef: held.ref, status: removed ? 'failed' : r.status, at: r.at, ...(campaign === undefined ? {} : { campaignRef: campaign.ref }), ...(reason === null ? {} : { reason }) });
  }

  async function inService(account: string, service: string, numberSid: string): Promise<boolean> {
    const { auth } = await signIn(account);
    try {
      await as(auth)('messaging', 'GET', `/v1/Services/${service}/PhoneNumbers/${numberSid}`);
      return true;
    } catch (error) {
      if (gone(error)) return false;
      throw error;
    }
  }

  async function deliverRegistration(account: string, id: string, data: Record<string, unknown>): Promise<void> {
    const { connection } = await signIn(account);
    const payload = JSON.stringify({ id, type: 'registration', data });
    const signature = createHmac('sha256', connection.secrets[0] ?? '').update(payload, 'utf8').digest('hex');
    const answer = await options.deliver(PHONE_RECEIVE, JSON.stringify({ provider: PROVIDER, connection: account, payload, signature }));
    if (!answer.ok && answer.status !== 404) throw new Error(`the phone module did not take a registration (HTTP ${answer.status})`);
  }

  async function finishMove(account: string, r: Pick<Registration, 'id' | 'numberSid' | 'service' | 'deregistration' | 'reason'>): Promise<void> {
    const where = await store.registration(r.numberSid);
    const held = await store.numberBySid(r.numberSid);
    if (where === null || where.leaving === null || held === null || (r.service !== null && r.service !== where.leaving) || r.deregistration === 'pending') return;
    const campaign = (await store.reviewsOf(account, 'a2p-campaign')).find((c) => c.status !== 'withdrawn' && c.resources['service'] === where.service);
    const failed = async (reason: string) => {
      await store.moved(r.numberSid);
      await deliverRegistration(account, `twilio:move:${r.id}`, { numberRef: held.ref, status: 'failed', reason, ...(campaign === undefined ? {} : { campaignRef: campaign.ref }) });
    };
    if (r.deregistration === 'failed') return failed(r.reason ?? 'The carrier could not take the number out of the campaign it was in. Try again, or contact support if it fails again.');
    const { auth } = await signIn(account);
    try {
      await as(auth)('messaging', 'POST', `/v1/Services/${where.service}/PhoneNumbers`, { PhoneNumberSid: r.numberSid });
    } catch (error) {
      if (!(error instanceof TwilioError && error.code === '21710')) {
        if (!refusal(error)) throw error;
        if (r.deregistration !== 'done' && where.askedHours < MOVE_HOURS) return;
        return failed(carrierWords(error, 'The carrier did not add the number to the campaign.'));
      }
    }
    await store.moved(r.numberSid);
  }

  async function report(review: ReviewRow & { facts?: BrandFacts }): Promise<void> {
    const brand = review.kind === 'a2p-brand';
    if (!brand && (review.status === 'pending' || review.reported)) return;
    let facts = review.facts;
    if (brand && facts === undefined && review.status !== 'pending' && !review.reported) {
      const { auth } = await signIn(review.accountSid);
      facts = (await brandFacts(review, as(auth)))?.facts;
    }
    const digest = facts === undefined ? null : digestOf(facts);
    const reportNo = brand ? Number(review.resources['reports'] ?? '0') + 1 : null;
    const changed = digest !== null && review.resources['facts'] !== digest;
    if (brand && !changed && (review.status === 'pending' || review.reported)) return;
    const { connection } = await signIn(review.accountSid);
    const secret = connection.secrets[0] ?? '';
    const ported = Object.entries(review.resources).flatMap(([key, ref]) => (key.startsWith('ported:') ? [{ number: key.slice('ported:'.length), ref }] : []));
    const problems = review.detail.problems ?? [];
    const field = review.status === 'rejected' ? problems.flatMap((p) => p.fields)[0] : undefined;
    const payload = JSON.stringify({
      id: `twilio:review:${review.ref}:${createHash('sha256').update(review.askedAs).digest('hex').slice(0, 16)}:${review.status}${review.decisions > 0 ? `:${review.decisions}` : ''}${digest === null ? '' : `:${digest}`}${reportNo === null ? '' : `:${reportNo}`}`,
      type: 'review',
      data: {
        kind: review.kind,
        carrierId: review.ref,
        outcome: review.status,
        ...(review.reason === null ? {} : { reason: review.reason }),
        ...(field === undefined ? {} : { field }),
        ...(review.kind === 'port' && review.status === 'approved' ? { ported } : {}),
        ...(facts === undefined ? {} : { brand: facts }),
        ...(review.detail.notFiled === true || (review.ref.startsWith(UNKNOWN) && review.status === 'rejected' && review.kind === 'a2p-brand' && review.resources['brand'] === undefined && facts === undefined) ? { notFiled: true } : {}),
        ...(review.kind === 'a2p-campaign' ? { problems, limits: review.detail.limits ?? [], vetted: review.detail.vetted === true } : {}),
        ...(review.kind === 'a2p-campaign' && review.detail.decidedAt !== undefined ? { decidedAt: review.detail.decidedAt } : {}),
      },
    });
    const signature = createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
    const answer = await options.deliver(PHONE_RECEIVE, JSON.stringify({ provider: PROVIDER, connection: review.accountSid, payload, signature }));
    if (!answer.ok && answer.status !== 404) return;
    if (!answer.ok && (await store.notKeptFor(review.ref)) < NOT_KEPT_AFTER_SECONDS) return;
    if (answer.ok && review.resources['notKeptAt'] !== undefined) await store.dropAsk(review.ref, 'notKeptAt');
    if (digest !== null || reportNo !== null) await store.keepReview({ ref: review.ref, accountSid: review.accountSid, kind: review.kind, askedAs: review.askedAs, resources: { ...(digest === null ? {} : { facts: digest }), ...(reportNo === null ? {} : { reports: String(reportNo) }) } });
    if (review.status !== 'pending') await store.reportedReview(review.ref);
  }

  async function follow(review: ReviewRow): Promise<void> {
    const { auth } = await signIn(review.accountSid);
    const read = await brandFacts(review, as(auth));
    if (read === null || review.resources['facts'] === digestOf(read.facts)) return;
    const reopened = await store.reopenReview(review.ref, {});
    if (reopened !== null) await report(await check(reopened));
  }

  async function sweep(accountSid?: string): Promise<void> {
    const of = accountSid === undefined ? {} : { accountSid };
    for (const review of await store.pendingReviews({ ...of, limit: 50 })) {
      try {
        await report(await check(review));
      } catch (error) {
        fail(error);
      }
    }
    for (const review of await store.decidedReviews({ ...(accountSid === undefined ? {} : { accountSid }), kind: 'a2p-brand', limit: accountSid === undefined ? 10 : 50 })) {
      try {
        await follow(review);
      } catch (error) {
        fail(error);
      }
    }
    for (const review of await store.watchedReviews({ ...of, hours: WATCH_HOURS, limit: 50 })) {
      try {
        await report(await watch(review));
      } catch (error) {
        fail(error);
      }
    }
    for (const move of await store.moves({ minutes: 10, limit: 50 })) {
      if (accountSid !== undefined && move.accountSid !== accountSid) continue;
      try {
        await finishMove(move.accountSid, { id: `${move.numberSid}:${Math.floor(move.askedHours)}`, numberSid: move.numberSid, service: null, deregistration: 'retry', reason: null });
      } catch (error) {
        fail(error);
      }
    }
  }

  const carrier = {
    async requirements(query: { country: string; numberType: string }): Promise<Omit<Regulation, 'sid'> | null> {
      const found = await regulation(query.country, query.numberType);
      if (found === null) return null;
      return { fields: found.fields, documents: found.documents, nameField: found.nameField, addressIn: found.addressIn, answered: found.answered };
    },

    async submit(kind: string, _subject: string, details: Record<string, unknown>, opts: { account?: string; id?: string } = {}): Promise<ReviewAnswer> {
      const account = opts.account;
      if (account === undefined) throw new Error('A review is filed from the Sub-account’s carrier account.');
      if (kind !== 'a2p-brand' && kind !== 'a2p-campaign' && kind !== 'regulatory-bundle' && kind !== 'toll-free' && kind !== 'port') {
        return { ref: `refused:${opts.id ?? kind}`, status: 'rejected', reason: withDetails('This cannot be filed with the carrier from here yet. Contact support.', `No filing of kind ${kind} is set up on this server.`), field: null };
      }
      const askedAs = opts.id ?? createHash('sha256').update(JSON.stringify(details)).digest('hex');
      if (kind === 'a2p-campaign') {
        try {
          return await fileCampaign(account, details, askedAs);
        } catch (error) {
          if (refusal(error)) return { ref: `refused:${askedAs}`, status: 'rejected', reason: reasonOf(error), field: null };
          const begun = await store.reviewAsked(account, kind, askedAs);
          if (begun === null) throw error;
          fail(error);
          const inPlace = begun.resources['corrected'] === askedAs ? { inPlace: true as const } : {};
          return { ref: begun.ref, status: answered(begun.status), reason: begun.reason, field: null, ...inPlace, ...(begun.status === 'pending' ? { unknown: true as const } : {}) };
        }
      }
      const earlier = await store.reviewAsked(account, kind, askedAs);
      if (earlier) return answerOf(earlier, earlier.resources['mock'] === '1');
      if (kind === 'a2p-brand' && details['confirmed'] === true) throw new Error('The carrier confirms a sole proprietor by their reply to its text, not by a code.');
      try {
        await signIn(account);
      } catch (error) {
        fail(error);
        return { ref: `refused:${askedAs}`, status: 'rejected', reason: 'The carrier could not be reached; try again.', field: null };
      }
      const resubmits = kind === 'a2p-brand' && typeof details['resubmits'] === 'string' ? await store.review(details['resubmits']) : null;
      if (resubmits !== null && resubmits.accountSid === account && resubmits.kind === 'a2p-brand') {
        const mock = resubmits.resources['mock'] === '1' ? { mock: true as const } : {};
        if (resubmits.resources['resubmitted'] === askedAs) return { ref: resubmits.ref, status: answered(resubmits.status), reason: resubmits.reason, field: null, ...mock };
        try {
          const done = await resubmitBrand(account, details, resubmits, askedAs);
          if (done !== null) return done.ok ? { ref: resubmits.ref, status: 'pending', reason: null, field: null, ...mock } : { ref: `refused:${askedAs}`, status: 'rejected', reason: done.reason, field: done.field };
        } catch (error) {
          if (error instanceof TwilioError && error.status >= 400 && error.status < 500) return { ref: `refused:${askedAs}`, status: 'rejected', reason: reasonOf(error), field: null };
          fail(error);
          await store.reopenReview(resubmits.ref, { resubmitted: askedAs });
          return { ref: resubmits.ref, status: 'pending', reason: null, field: null, ...mock };
        }
      }
      let filed: Filed & { refiled?: boolean; standing?: TollFreeStanding };
      const progress: Record<string, string> = {};
      try {
        filed =
          kind === 'a2p-brand'
            ? await fileBrand(account, details, progress)
            : kind === 'regulatory-bundle'
              ? await fileRegulatory(account, details, progress)
              : kind === 'toll-free'
                ? await fileTollFree(account, details, askedAs, progress)
                : await filePort(account, details);
      } catch (error) {
        if (refusal(error)) return { ref: `refused:${askedAs}`, status: 'rejected', reason: reasonOf(error), field: null };
        fail(error);
        const kept = await store.keepReview({ ref: `${UNKNOWN}${askedAs}`, accountSid: account, kind, askedAs, resources: { ...progress, ...(kind === 'a2p-brand' && options.mockBrands === true ? { mock: '1' } : {}) } });
        return answerOf(kept, kept.resources['mock'] === '1');
      }
      if (!filed.ok) return { ref: `refused:${askedAs}`, status: 'rejected', reason: filed.reason, field: filed.field };
      const r = filed.resources;
      const own: Readonly<Record<string, string>> = { 'a2p-brand': 'brand', 'regulatory-bundle': 'bundle', 'toll-free': 'verification', port: 'port' };
      const ref = r[own[kind] ?? ''] ?? askedAs;
      const known = kind === 'toll-free' ? await store.review(ref) : null;
      if (filed.standing !== undefined) {
        if (known !== null) {
          const fresh = filed.standing;
          if (known.status !== fresh) {
            if (fresh === 'pending') await store.reopenReview(known.ref, r);
            else {
              await (known.status === 'pending' ? store.decideReview(known.ref, 'approved', null) : store.redecideReview(known.ref, 'approved', null, {}));
              await store.reportedReview(known.ref);
            }
          }
          return { ref: known.ref, status: fresh, reason: null, field: null };
        }
        const kept = await store.keepReview({ ref, accountSid: account, kind, askedAs, resources: r });
        if (filed.standing === 'approved') {
          await store.decideReview(kept.ref, 'approved', null);
          await store.reportedReview(kept.ref);
          return { ref: kept.ref, status: 'approved', reason: null, field: null };
        }
        return { ref: kept.ref, status: answered(kept.status), reason: kept.reason, field: null };
      }
      const kept = known !== null ? await store.refileReview(ref, askedAs, r) : await store.keepReview({ ref, accountSid: account, kind, askedAs, resources: r });
      return answerOf(kept, r['mock'] === '1');
    },

    async verificationCall(phone: string, opts: { account?: string } = {}): Promise<{ ref: string; code: string; flow: 'keypad' }> {
      const account = opts.account ?? client.accountSid;
      const made = (await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${account}/OutgoingCallerIds.json`, form: { PhoneNumber: phone, CallDelay: 2, StatusCallback: callback, StatusCallbackMethod: 'POST' } })) as {
        validation_code?: unknown;
        call_sid?: unknown;
      } | null;
      const ref = made?.call_sid;
      const code = made?.validation_code;
      if (typeof ref !== 'string' || (typeof code !== 'string' && typeof code !== 'number')) throw new Error('The carrier did not place the verification call.');
      if (opts.account !== undefined) await store.keepReview({ ref, accountSid: account, kind: 'caller-id', askedAs: ref, resources: { phone } });
      return { ref, code: String(code), flow: 'keypad' };
    },

    async brand(ref: string, what: BrandAsk, opts: { account: string; ask?: string }): Promise<BrandAnswer> {
      const review = await store.review(ref);
      const sid = review?.resources['brand'];
      if (!review || review.kind !== 'a2p-brand' || review.accountSid !== opts.account || sid === undefined) return { ok: false, reason: 'The carrier does not know this brand in the Sub-account.' };
      const byHand = BY_HAND[what.kind];
      const marker = `ask:${what.kind}:${opts.ask ?? randomUUID()}`;
      const done: BrandAnswer = byHand === undefined ? { ok: true, facts: null } : { ok: true, facts: null, byHand: true };
      const note = JSON.stringify(what.kind === 'appeal' ? { category: what.category, explanation: what.explanation } : {});
      if (!(await store.claimAsk(ref, marker, note))) {
        await store.reopenReview(ref, {});
        return done;
      }
      let call: ReturnType<typeof as>;
      try {
        call = as((await signIn(review.accountSid)).auth);
      } catch (error) {
        fail(error);
        await store.dropAsk(ref, marker);
        return { ok: false, reason: 'The carrier could not be reached; try again.' };
      }
      try {
        if (what.kind === 'resend-code') await call('messaging', 'POST', `/v1/a2p/BrandRegistrations/${sid}/SmsOtp`);
        else if (what.kind === 'retry-authentication') {
          try {
            await contactEmailIn(call, review.resources, what.email);
          } catch (error) {
            await store.dropAsk(ref, marker);
            return { ok: false, reason: carrierWords(error, "Authentication+ was not sent again: the contact's email could not be given to the carrier first.") };
          }
          await call('messaging', 'POST', `/v1/a2p/BrandRegistrations/${sid}/2fa`);
        }
      } catch (error) {
        if ((error instanceof TwilioError && error.status >= 400 && error.status < 500) || error instanceof NotWritten) {
          await store.dropAsk(ref, marker);
          return { ok: false, reason: reasonOf(error) };
        }
        fail(error);
        await store.reopenReview(ref, {});
        return { ok: false, reason: reasonOf(error), unknown: true };
      }
      await store.reopenReview(ref, {});
      return done;
    },

    async confirm(kind: string, ref: string): Promise<boolean> {
      const review = await store.review(ref);
      if (kind !== 'a2p-brand' || !review?.resources['brand']) return false;
      const { auth } = await signIn(review.accountSid);
      const got = (await as(auth)('messaging', 'GET', `/v1/a2p/BrandRegistrations/${review.resources['brand']}`)) as { identity_status?: unknown } | null;
      return got?.identity_status === 'VERIFIED';
    },

    async joinCampaign(numberRef: string, campaignRef: string): Promise<{ ok: true; registered?: boolean } | { ok: false; reason: string }> {
      const campaign = await store.review(campaignRef);
      const service = campaign?.resources['service'];
      if (!campaign || service === undefined || campaign.status === 'withdrawn') return { ok: false, reason: 'The carrier does not know this campaign.' };
      const held = await store.numberByRef(numberRef);
      const numberSid = held?.numberSid ?? null;
      if (held === null || numberSid === null || held.accountSid !== campaign.accountSid) return { ok: false, reason: 'The number is not in service in the campaign’s carrier account.' };
      const { auth } = await signIn(campaign.accountSid);
      const call = as(auth);
      try {
        await registrationStreamsFor(campaign.accountSid, call);
      } catch (error) {
        fail(error);
        return { ok: false, reason: carrierWords(error, "The carrier's registration updates for the number could not be set up, so it was not added.") };
      }
      const before = await store.registration(numberSid);
      await store.joining({ numberSid, accountSid: campaign.accountSid, service });
      const join = () => call('messaging', 'POST', `/v1/Services/${service}/PhoneNumbers`, { PhoneNumberSid: numberSid });
      let leaving = before?.leaving ?? null;
      const leave = async (from: string): Promise<boolean> => {
        await store.joining({ numberSid, accountSid: campaign.accountSid, service, leaving: from });
        try {
          await call('messaging', 'DELETE', `/v1/Services/${from}/PhoneNumbers/${numberSid}`);
          leaving = from;
          return true;
        } catch (left) {
          await store.joining({ numberSid, accountSid: campaign.accountSid, service, leaving });
          if (!gone(left)) throw left;
          return false;
        }
      };
      let left = before?.leaving != null;
      try {
        await join().catch(async (error: unknown) => {
          if (error instanceof TwilioError && error.code === '21712') {
            const others = new Set((await store.reviewsOf(campaign.accountSid, 'a2p-campaign')).map((r) => r.resources['service']).filter((s): s is string => s !== undefined && s !== service));
            for (const other of others) if (await leave(other)) left = true;
            return join();
          }
          if (error instanceof TwilioError && error.code === '21710') {
            left = await leave(service);
            return join();
          }
          throw error;
        });
        await store.moved(numberSid);
        return { ok: true, registered: false };
      } catch (error) {
        if (left) {
          fail(error);
          return { ok: true, registered: false };
        }
        return { ok: false, reason: reasonOf(error) };
      }
    },

    async useCases(brandRef: string, opts: { account: string }): Promise<{ useCase: string; postApproval: boolean }[] | null> {
      const brand = await store.review(brandRef);
      const brandSid = brand?.resources['brand'];
      if (!brand || brand.kind !== 'a2p-brand' || brand.accountSid !== opts.account || brandSid === undefined) return null;
      try {
        const { auth } = await signIn(brand.accountSid);
        const call = as(auth);
        let service = brand.resources['useCases'];
        if (service === undefined) {
          service = sidOf(await call('messaging', 'POST', '/v1/Services', { FriendlyName: `mados use cases ${brandSid}`.slice(0, 64), UseInboundWebhookOnNumber: true }), 'MG');
          await store.keepReview({ ref: brand.ref, accountSid: brand.accountSid, kind: brand.kind, askedAs: brand.askedAs, resources: { useCases: service } });
        }
        const listed = (await call('messaging', 'GET', `/v1/Services/${service}/Compliance/Usa2p/Usecases`, undefined, { query: { BrandRegistrationSid: brandSid } })) as {
          us_app_to_person_usecases?: { code?: unknown; post_approval_required?: unknown }[];
        } | null;
        const codes = listed?.us_app_to_person_usecases ?? [];
        return Object.entries(USE_CASE).flatMap(([useCase, code]) => {
          const found = codes.find((c) => c.code === code);
          return found === undefined ? [] : [{ useCase, postApproval: found.post_approval_required === true }];
        });
      } catch (error) {
        fail(error);
        return null;
      }
    },

    async withdraw(kind: string, ref: string, opts: { account: string }): Promise<{ ok: true } | { ok: false; reason: string; unknown?: true }> {
      const review = await store.review(ref);
      if (review === null || review.kind !== kind || review.status === 'withdrawn') return { ok: true };
      if (kind !== 'a2p-campaign') return { ok: false, reason: 'Only an A2P campaign is withdrawn from the carrier here.' };
      if (review.accountSid !== opts.account) return { ok: false, reason: 'The carrier does not know this campaign in the Sub-account.' };
      const { auth } = await signIn(review.accountSid);
      try {
        return await withdrawCampaign(as(auth), review);
      } catch (error) {
        fail(error);
        return { ok: false, reason: carrierWords(error, 'The carrier has not confirmed the campaign is deleted, so it is kept; delete it again.'), unknown: true };
      }
    },
  };

  const routes: FrontRoute[] = [
    {
      path: REVIEWS_PATH,
      method: 'POST',
      async fetch(request) {
        try {
          const signature = request.headers.get('x-twilio-signature') ?? '';
          const body = await request.text();
          const query = new URL(request.url).search;
          if (new URL(request.url).searchParams.get('port') === '1') {
            const named = portIn(body);
            const pending = named === null ? null : await store.touchReview(named, 'port');
            if (pending !== null) void check(pending).then(report).catch(fail);
            return new Response(null, { status: 204 });
          }
          const url = `${callback}${query}`;
          const json = (request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json');
          const params = json ? {} : formParams(body);
          if (signature === '' || params === null) return new Response(null, { status: 403 });
          if (json && new URL(url).searchParams.get('bodySHA256') !== createHash('sha256').update(body).digest('hex')) return new Response(null, { status: 403 });
          const accounts = json ? accountsIn(body) : [params['AccountSid'] ?? ''];
          let verified = false;
          for (const account of new Set(accounts)) {
            const connection = /^AC[0-9a-f]{32}$/.test(account) ? await options.findConnection(PROVIDER, account) : null;
            const token = connection?.secrets[0];
            if (token === undefined || twilioSignatureMatches(json ? {} : params, signature, [token], { urls: [url], schema: CallbackParams }) === null) continue;
            verified = true;
            if (json) for (const registration of registrationsIn(body, account)) await reportRegistration(account, registration);
            void sweep(account).catch(fail);
          }
          return new Response(null, { status: verified ? 204 : 403 });
        } catch (error) {
          fail(error);
          return new Response(null, { status: 503 });
        }
      },
    },
  ];

  return { carrier, routes, sweep };
}

type Evaluation = { status?: unknown; results?: { friendly_name?: unknown; requirement_name?: unknown; passed?: unknown; failure_reason?: unknown; fields?: { friendly_name?: unknown; passed?: unknown; failure_reason?: unknown }[] }[] };

export interface RegulationField {
  key: string;
  label: string;
  description: string;
  required: boolean;
  choices?: string[];
  pattern?: string;
}

export interface RegulationDocument {
  key: string;
  label: string;
  description: string;
  accepted: { type: string; label: string; file: boolean; fields: string[] }[];
}

export interface Regulation {
  sid: string;
  fields: RegulationField[];
  documents: RegulationDocument[];
  nameField: string | null;
  addressIn: string | null;
  answered: Record<string, string>;
}

export const PLATFORM_BUNDLE_ANSWERS: Readonly<Record<string, string>> = { business_identity: 'INDEPENDENT_SOFTWARE_VENDOR', is_subassigned: 'YES' };

function takes(rule: { choices?: string[]; pattern?: string }, answer: string): boolean {
  if (rule.choices !== undefined) return rule.choices.includes(answer);
  if (rule.pattern === undefined) return true;
  try {
    return new RegExp(rule.pattern).test(answer);
  } catch {
    return false;
  }
}

function helpOf(description: string, choices: readonly string[] | undefined): string {
  if (choices === undefined || choices.length === 0) return description;
  return description.replace(/^\s*choose (?:any )?one of the following values\s*:?\s*(?:\[[^\]]*\]|[^.]*)\.?\s*/i, '').trim();
}

export function constraintOf(constraint: string): { required: boolean; choices?: string[]; pattern?: string } {
  const c = constraint.trim();
  if (c === '') return { required: false };
  const optional = /==\s*null/.test(c);
  const regex = /=~\s*'((?:[^'\\]|\\.)*)'/.exec(c)?.[1];
  if (regex === undefined) return { required: !optional && /!=\s*null/.test(c) };
  const alternatives = /^\^\(([^()]*)\)\$$/.exec(regex)?.[1]?.split('|');
  if (alternatives !== undefined && alternatives.length > 0 && alternatives.every((a) => /^[A-Za-z0-9 _:./-]+$/.test(a))) return { required: !optional, choices: alternatives };
  return { required: !optional, pattern: regex };
}

const words = (value: unknown): string => text(value).replace(/\s+/g, ' ').trim();

export function regulationOf(value: unknown, country: string): Regulation | null {
  type Field = { machine_name?: unknown; friendly_name?: unknown; description?: unknown; constraint?: unknown };
  type Accepted = { name?: unknown; type?: unknown; fields?: unknown; detailed_fields?: Field[] };
  type Json = {
    sid?: unknown;
    requirements?: { end_user?: { detailed_fields?: Field[] }[]; supporting_document?: { name?: unknown; description?: unknown; requirement_name?: unknown; accepted_documents?: Accepted[] }[][] };
  };
  const r = (value ?? {}) as Json;
  const sid = text(r.sid);
  if (!sid.startsWith('RN')) return null;
  const fields: RegulationField[] = [];
  const answered: Record<string, string> = {};
  for (const user of r.requirements?.end_user ?? []) {
    for (const f of user.detailed_fields ?? []) {
      const key = text(f.machine_name);
      if (key === '' || fields.some((g) => g.key === key) || answered[key] !== undefined) continue;
      const rule = constraintOf(text(f.constraint));
      const ours = PLATFORM_BUNDLE_ANSWERS[key];
      if (ours !== undefined && takes(rule, ours)) {
        answered[key] = ours;
        continue;
      }
      fields.push({ key, label: words(f.friendly_name) || key, description: helpOf(words(f.description), rule.choices), ...rule });
    }
  }
  const documents: RegulationDocument[] = (r.requirements?.supporting_document ?? []).flat().map((doc) => ({
    key: text(doc.requirement_name) || words(doc.name),
    label: words(doc.name),
    description: words(doc.description),
    accepted: (doc.accepted_documents ?? []).map((a) => {
      const named = Array.isArray(a.fields) ? (a.fields as unknown[]).map(text).filter((f) => f !== '') : [];
      return { type: text(a.type), label: words(a.name) || text(a.type), file: !(named.length > 0 && named.every((f) => f === 'address_sids')), fields: named };
    }).filter((a) => a.type !== ''),
  })).filter((doc) => doc.accepted.length > 0);
  if (fields.length === 0 && documents.length === 0 && Object.keys(answered).length === 0) return null;
  const said = (r.requirements?.supporting_document ?? []).flat().flatMap((doc) => [doc.description, ...(doc.accepted_documents ?? []).flatMap((a) => (a.detailed_fields ?? []).map((f) => f.description))]);
  const anywhere = said.some((s) => /anywhere/i.test(text(s)));
  return { sid, fields, documents, nameField: fields.some((f) => f.key === 'business_name') ? 'business_name' : null, addressIn: anywhere ? null : country.toUpperCase(), answered };
}

function failures(evaluation: Evaluation): { what: string; requirement: string }[] {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  return (evaluation.results ?? []).flatMap((r) => {
    if (r.passed !== false) return [];
    const requirement = str(r.requirement_name) || str(r.friendly_name);
    const fields = (r.fields ?? []).filter((f) => f.passed === false).map((f) => ({ what: str(f.failure_reason) || str(f.friendly_name), requirement }));
    return fields.length > 0 ? fields : [{ what: str(r.failure_reason) || str(r.friendly_name), requirement }];
  }).filter((f) => f.what !== '');
}

function portIn(body: string): string | null {
  try {
    const sid = (JSON.parse(body) as { port_in_request_sid?: unknown } | null)?.port_in_request_sid;
    return typeof sid === 'string' && /^KW[0-9a-f]{32}$/.test(sid) ? sid : null;
  } catch {
    return null;
  }
}

interface Registration {
  id: string;
  numberSid: string;
  service: string | null;
  status: 'pending' | 'registered' | 'failed';
  at: number;
  deregistration: 'pending' | 'done' | 'failed' | 'retry' | null;
  reason: string | null;
}

function registrationsIn(body: string, account: string): Registration[] {
  try {
    const parsed = JSON.parse(body) as unknown;
    const events = Array.isArray(parsed) ? (parsed as unknown[]) : [parsed];
    return events.flatMap((e) => {
      const event = (e ?? {}) as { id?: unknown; type?: unknown; time?: unknown; data?: Record<string, unknown> };
      const type = typeof event.type === 'string' ? event.type : '';
      const status = REGISTRATION_TYPES[type];
      const deregistration = DEREGISTRATION_TYPES[type] ?? null;
      const data = event.data ?? {};
      const numberSid = data['phonenumbersid'];
      if ((status === undefined && deregistration === null) || typeof event.id !== 'string' || typeof numberSid !== 'string' || data['accountsid'] !== account) return [];
      const stamp = Number(data['timestamp']);
      const at = Number.isFinite(stamp) && stamp > 0 ? stamp : Date.parse(typeof event.time === 'string' ? event.time : '');
      if (!Number.isFinite(at)) return [];
      const failure = typeof data['failureReason'] === 'string' ? data['failureReason'] : '';
      const code = /errors\/(\d+)/.exec(failure)?.[1];
      const service = typeof data['messagingservicesid'] === 'string' ? data['messagingservicesid'] : null;
      const failed = status === 'failed' || deregistration === 'failed';
      const what = deregistration === null ? 'register the number' : 'take the number out of the campaign it was in';
      return [{ id: event.id, numberSid, service, status: status ?? 'failed', at, deregistration, reason: failed ? registrationWords(what, code) : null }];
    });
  } catch {
    return [];
  }
}

function accountsIn(body: string): string[] {
  try {
    const parsed = JSON.parse(body) as unknown;
    const events = Array.isArray(parsed) ? parsed : [parsed];
    return events.flatMap((e) => {
      const data = (e as { data?: Record<string, unknown> } | null)?.data ?? {};
      const account = data['accountsid'] ?? data['account_sid'] ?? data['AccountSid'];
      return typeof account === 'string' ? [account] : [];
    });
  } catch {
    return [];
  }
}
