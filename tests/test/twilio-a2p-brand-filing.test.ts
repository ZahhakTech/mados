// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { REVIEWS_PATH, Unanswered, createStore, createTwilio, twilioSignature, type HttpAnswer, type HttpRequest } from '@mados/twilio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';

const sid = (prefix: string) => `${prefix}${randomBytes(16).toString('hex')}`;
const PARENT = sid('AC');
const ISV = sid('BU');
const USA2P = 'QE2c6890da8086d771620e9b13fadeba0b';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Address {
  lines: string[];
  city: string;
  region: string | null;
  postalCode: string | null;
  country: string;
}

interface Decision {
  campaign_status: string;
  errors?: { error_code?: number; description: string; fields?: string[] }[] | undefined;
  rate_limits?: Record<string, unknown> | undefined;
}

interface Held extends Decision {
  campaign_id: string;
  brand_registration_sid: string;
  us_app_to_person_usecase: string;
  description: string;
  message_flow: string;
  message_samples: string[];
  opt_out_message: string | null;
  help_message: string | null;
  opt_in_message: string | null;
  opt_in_keywords: string[] | null;
}

class StandIn {
  readonly endUsers: Record<string, unknown>[] = [];
  readonly addresses: URLSearchParams[] = [];
  readonly campaigns: URLSearchParams[] = [];
  readonly updates: { service: string; form: URLSearchParams }[] = [];
  readonly joined: { service: string; numberSid: string }[] = [];
  profiles = 0;
  readonly services = new Map<string, { name: string; numbers: Set<string>; pool: number }>();
  readonly held = new Map<string, Held>();
  readonly deleted: string[] = [];
  loseNextCampaign = false;
  hangNextCampaign = false;
  loseNextUpdate = false;
  failNextServiceDelete = false;
  failNextCampaignDelete = false;
  readonly brands = new Map<string, { status: string; failure_reason?: string }>();
  readonly subscriptions: { description: string; types: string[] }[] = [];
  loseNextBeforeFiling = false;
  refuseSubscriptions = false;
  readonly registered = new Set<string>();
  readonly deregistering = new Set<string>();
  usecases: { code: string; post_approval_required: boolean }[] = [];
  readonly usecasesAsked: { service: string; brand: string | null }[] = [];
  readonly verifications = new Map<string, { number: string; status: string; edit_allowed: boolean; edit_expiration?: string | null }>();
  readonly verificationPosts: { path: string; form: URLSearchParams }[] = [];
  refuseNextEdit: 'rate' | 'invalid' | null = null;

  private answer = (status: number, body: unknown): HttpAnswer => ({ status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) });
  private refuse = (message: string, code: number | null = 21604) => this.answer(400, { code, message, status: 400 });
  private notFound = () => this.answer(404, { code: 20404, message: 'The requested resource was not found', status: 404 });
  private unavailable = () => this.answer(503, { code: 20503, message: 'Service unavailable', status: 503 });

  readonly transport = (request: HttpRequest): Promise<HttpAnswer> => {
    try {
      return this.route(request);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };

  decide(service: string, decision: Decision): void {
    const held = this.held.get(service);
    if (!held) throw new Error(`no campaign in ${service}`);
    this.held.set(service, { ...held, errors: undefined, rate_limits: undefined, ...decision });
  }

  serviceHolding(numberSid: string): string | undefined {
    return [...this.services.entries()].find(([, s]) => s.numbers.has(numberSid))?.[0];
  }

  private route(request: HttpRequest): Promise<HttpAnswer> {
    const url = new URL(request.url);
    const path = url.pathname;
    const form = new URLSearchParams(request.body?.toString('utf8') ?? '');
    const get = request.method === 'GET';
    const del = request.method === 'DELETE';
    const filing = /^\/v1\/Services\/(MG[0-9a-f]{32})\/Compliance\/Usa2p$/.exec(path);
    if (filing && !get && this.hangNextCampaign) {
      this.hangNextCampaign = false;
      return new Promise<HttpAnswer>(() => undefined);
    }
    return Promise.resolve(this.answerFor(request, url, path, form, get, del));
  }

  private answerFor(request: HttpRequest, url: URL, path: string, form: URLSearchParams, get: boolean, del: boolean): HttpAnswer {
    if (get && path === '/v1/Sinks') return this.answer(200, { sinks: [] });
    if (path === '/v1/EndUsers') {
      this.endUsers.push({ type: form.get('Type'), ...(JSON.parse(form.get('Attributes') ?? '{}') as Record<string, unknown>) });
      return this.answer(201, { sid: sid('IT') });
    }
    if (/\/Evaluations$/.test(path)) return this.answer(201, { status: 'compliant', results: [] });
    if (/\/EntityAssignments$/.test(path)) return this.answer(201, { sid: sid('BV') });
    if (path === '/v1/CustomerProfiles') this.profiles++;
    if (/^\/v1\/(CustomerProfiles|TrustProducts)$/.test(path)) return this.answer(201, { sid: sid('BU') });
    if (/^\/v1\/(CustomerProfiles|TrustProducts)\/BU[0-9a-f]{32}$/.test(path)) return this.answer(200, { status: 'pending-review' });
    if (path === '/v1/SupportingDocuments') return this.answer(201, { sid: sid('RD') });
    if (path.endsWith('/Addresses.json')) {
      for (const name of ['CustomerName', 'Street', 'City', 'Region', 'PostalCode', 'IsoCountry']) if ((form.get(name) ?? '').trim() === '') return this.refuse(`${name} is required`);
      this.addresses.push(form);
      return this.answer(201, { sid: sid('AD') });
    }
    if (path === '/v1/a2p/BrandRegistrations' && !get) {
      const brand = sid('BN');
      this.brands.set(brand, { status: 'PENDING' });
      return this.answer(201, { sid: brand, status: 'PENDING' });
    }
    const brandRead = /^\/v1\/a2p\/BrandRegistrations\/(BN[0-9a-f]{32})$/.exec(path);
    if (get && brandRead) {
      const brand = this.brands.get(brandRead[1] ?? '');
      return brand ? this.answer(200, { sid: brandRead[1], ...brand }) : this.notFound();
    }
    if (path === '/v1/Services' && get) return this.answer(200, { services: [...this.services.entries()].map(([s, v]) => ({ sid: s, friendly_name: v.name })) });
    if (path === '/v1/Services' && !get) {
      const service = sid('MG');
      this.services.set(service, { name: form.get('FriendlyName') ?? '', numbers: new Set(), pool: 400 });
      return this.answer(201, { sid: service });
    }
    const serviceOnly = /^\/v1\/Services\/(MG[0-9a-f]{32})$/.exec(path);
    if (serviceOnly && del) {
      const service = serviceOnly[1] ?? '';
      if (!this.services.has(service)) return this.notFound();
      if (this.failNextServiceDelete) {
        this.failNextServiceDelete = false;
        return this.unavailable();
      }
      for (const n of this.services.get(service)?.numbers ?? []) this.leaves(n);
      this.services.delete(service);
      this.held.delete(service);
      this.deleted.push(service);
      return this.answer(204, null);
    }
    const usecases = /^\/v1\/Services\/(MG[0-9a-f]{32})\/Compliance\/Usa2p\/Usecases$/.exec(path);
    if (usecases && get) {
      this.usecasesAsked.push({ service: usecases[1] ?? '', brand: url.searchParams.get('BrandRegistrationSid') });
      return this.answer(200, { us_app_to_person_usecases: this.usecases.map((u) => ({ ...u, name: u.code, description: '' })) });
    }
    const filing = /^\/v1\/Services\/(MG[0-9a-f]{32})\/Compliance\/Usa2p$/.exec(path);
    if (filing && !get) {
      if (this.loseNextBeforeFiling) {
        this.loseNextBeforeFiling = false;
        throw new Unanswered('the connection was cut before Twilio made the campaign');
      }
      const service = filing[1] ?? '';
      if (!this.services.has(service)) return this.notFound();
      if (this.held.has(service)) return this.refuse('A Messaging Service can only be linked with one Campaign at a time.');
      const problem = this.campaignProblem(form);
      if (problem !== null) return this.refuse(problem);
      this.campaigns.push(form);
      const keywords = form.getAll('OptInKeywords');
      const held: Held = {
        campaign_id: `CM${randomBytes(3).toString('hex').toUpperCase()}`,
        brand_registration_sid: form.get('BrandRegistrationSid') ?? '',
        us_app_to_person_usecase: form.get('UsAppToPersonUsecase') ?? '',
        description: form.get('Description') ?? '',
        message_flow: form.get('MessageFlow') ?? '',
        message_samples: form.getAll('MessageSamples'),
        opt_out_message: form.get('OptOutMessage'),
        help_message: form.get('HelpMessage'),
        opt_in_message: form.get('OptInMessage'),
        opt_in_keywords: keywords.length === 0 ? null : keywords,
        campaign_status: 'PENDING',
      };
      this.held.set(service, held);
      if (this.loseNextCampaign) {
        this.loseNextCampaign = false;
        throw new Unanswered('the connection was cut after Twilio made the campaign');
      }
      return this.answer(201, this.json(service, held));
    }
    if (filing && get) {
      const held = this.held.get(filing[1] ?? '');
      return this.answer(200, { compliance: held ? [this.json(filing[1] ?? '', held)] : [] });
    }
    const campaignAt = /^\/v1\/Services\/(MG[0-9a-f]{32})\/Compliance\/Usa2p\/(QE[0-9a-f]{32})$/.exec(path);
    if (campaignAt) {
      const [service, campaign] = [campaignAt[1] ?? '', campaignAt[2] ?? ''];
      const held = this.held.get(service);
      if (!held || campaign !== USA2P) return this.notFound();
      if (get) return this.answer(200, this.json(service, held));
      if (del) {
        if (held.campaign_status === 'SUSPENDED') return this.refuse('A suspended campaign cannot be deleted.', 21729);
        if (this.failNextCampaignDelete) {
          this.failNextCampaignDelete = false;
          return this.unavailable();
        }
        this.held.delete(service);
        this.deleted.push(`campaign@${service}`);
        return this.answer(204, null);
      }
      if (held.campaign_status !== 'FAILED') return this.refuse('Campaign update is allowed only for FAILURE state(s)');
      for (const name of ['HasEmbeddedLinks', 'HasEmbeddedPhone', 'MessageFlow', 'Description', 'AgeGated', 'DirectLending']) if ((form.get(name) ?? '') === '') return this.refuse(`${name} is required`);
      this.updates.push({ service, form });
      this.held.set(service, { ...held, description: form.get('Description') ?? held.description, message_flow: form.get('MessageFlow') ?? held.message_flow, message_samples: form.getAll('MessageSamples'), campaign_status: 'IN_PROGRESS', errors: undefined });
      if (this.loseNextUpdate) {
        this.loseNextUpdate = false;
        throw new Unanswered('the connection was cut after Twilio applied the update');
      }
      return this.answer(200, this.json(service, this.held.get(service) ?? held));
    }
    const join = /^\/v1\/Services\/(MG[0-9a-f]{32})\/PhoneNumbers$/.exec(path);
    if (join && !get) {
      const service = join[1] ?? '';
      const numberSid = form.get('PhoneNumberSid') ?? '';
      const target = this.services.get(service);
      if (!/^PN[0-9a-f]{32}$/.test(numberSid)) return this.refuse('PhoneNumberSid is required');
      if (!target) return this.notFound();
      if (target.numbers.has(numberSid)) return this.refuse('Phone Number or Short Code is already in the Messaging Service.', 21710);
      if (this.serviceHolding(numberSid) !== undefined) return this.refuse('Phone Number or Short Code is associated with another Messaging Service.', 21712);
      if (this.deregistering.has(numberSid)) return this.refuse('The phone number is being deregistered from its earlier campaign.', null);
      if (target.numbers.size >= target.pool) return this.refuse('Messaging Service Number Pool size limit reached', 21714);
      target.numbers.add(numberSid);
      this.joined.push({ service, numberSid });
      return this.answer(201, { sid: numberSid });
    }
    const leave = /^\/v1\/Services\/(MG[0-9a-f]{32})\/PhoneNumbers\/(PN[0-9a-f]{32})$/.exec(path);
    if (leave && del) {
      const numbers = this.services.get(leave[1] ?? '')?.numbers;
      if (!numbers?.delete(leave[2] ?? '')) return this.notFound();
      this.leaves(leave[2] ?? '');
      return this.answer(204, null);
    }
    if (path === '/v1/Tollfree/Verifications' && get) {
      const number = url.searchParams.get('TollfreePhoneNumberSid');
      return this.answer(200, {
        verifications: [...this.verifications.entries()]
          .filter(([, v]) => v.number === number)
          .map(([s, v]) => ({ sid: s, status: v.status, edit_allowed: v.edit_allowed, edit_expiration: v.edit_expiration ?? null, rejection_reasons: [{ reason: 'The opt-in picture shows no consent.' }] })),
      });
    }
    if (path === '/v1/Tollfree/Verifications' && !get) {
      this.verificationPosts.push({ path, form });
      const verification = sid('HH');
      this.verifications.set(verification, { number: form.get('TollfreePhoneNumberSid') ?? '', status: 'PENDING_REVIEW', edit_allowed: false });
      return this.answer(201, { sid: verification, status: 'PENDING_REVIEW' });
    }
    const verification = /^\/v1\/Tollfree\/Verifications\/(HH[0-9a-f]{32})$/.exec(path);
    if (verification) {
      const found = this.verifications.get(verification[1] ?? '');
      if (!found) return this.notFound();
      if (get) return this.answer(200, { sid: verification[1], status: found.status });
      if (del) {
        this.verifications.delete(verification[1] ?? '');
        this.deleted.push(verification[1] ?? '');
        return this.answer(204, null);
      }
      if (this.refuseNextEdit !== null) {
        const how = this.refuseNextEdit;
        this.refuseNextEdit = null;
        return how === 'rate' ? this.answer(429, { code: 20429, message: 'Too Many Requests', status: 429 }) : this.refuse('BusinessWebsite is not a valid URL.');
      }
      if (!found.edit_allowed) return this.refuse('This verification may not be edited.');
      this.verificationPosts.push({ path, form });
      found.status = 'PENDING_REVIEW';
      return this.answer(200, { sid: verification[1], status: 'PENDING_REVIEW' });
    }
    if (path === '/v1/Sinks') return this.answer(201, { sid: sid('DG') });
    if (path === '/v1/Subscriptions' && get) return this.answer(200, { subscriptions: this.subscriptions.map((s) => ({ description: s.description })) });
    if (path === '/v1/Subscriptions' && this.refuseSubscriptions) return this.unavailable();
    if (path === '/v1/Subscriptions') {
      this.subscriptions.push({ description: form.get('Description') ?? '', types: form.getAll('Types').map((t) => (JSON.parse(t) as { type: string }).type) });
      return this.answer(201, { sid: sid('DF') });
    }
    return this.answer(404, { code: 20404, message: `Not found: ${request.method} ${path}` });
  }

  private leaves(numberSid: string): void {
    if (this.registered.delete(numberSid)) this.deregistering.add(numberSid);
  }

  private json(service: string, held: Held) {
    return { sid: USA2P, messaging_service_sid: service, ...held };
  }

  private campaignProblem(form: URLSearchParams): string | null {
    for (const name of ['BrandRegistrationSid', 'Description', 'MessageFlow', 'UsAppToPersonUsecase', 'HasEmbeddedLinks', 'HasEmbeddedPhone']) if ((form.get(name) ?? '') === '') return `${name} is required`;
    const samples = form.getAll('MessageSamples');
    if (samples.length < 2 || samples.length > 5) return 'MessageSamples needs two to five samples';
    if (samples.some((s) => s.length < 20 || s.length > 1024)) return 'Each MessageSamples sample is 20 to 1024 characters';
    if ((form.get('Description') ?? '').length < 40) return 'Description is at least 40 characters';
    if ((form.get('MessageFlow') ?? '').length < 40) return 'MessageFlow is at least 40 characters';
    for (const name of ['OptOutMessage', 'HelpMessage', 'OptInMessage']) {
      const value = form.get(name);
      if (value !== null && (value.length < 20 || value.length > 320)) return `${name} is 20 to 320 characters`;
    }
    const keywords = form.getAll('OptInKeywords');
    if (keywords.some((k) => !/^[A-Za-z0-9]{1,255}$/.test(k))) return 'Each of OptInKeywords is alphanumeric, 255 characters at most';
    if (keywords.length > 0 && form.get('OptInMessage') === null) return 'OptInMessage is required with OptInKeywords';
    const codes = ['2FA', 'ACCOUNT_NOTIFICATION', 'AGENTS_FRANCHISES', 'CUSTOMER_CARE', 'DELIVERY_NOTIFICATION', 'FRAUD_ALERT', 'HIGHER_EDUCATION', 'LOW_VOLUME', 'MARKETING', 'MIXED', 'POLLING_VOTING', 'PUBLIC_SERVICE_ANNOUNCEMENT', 'SECURITY_ALERT', 'SOLE_PROPRIETOR', 'CHARITY', 'EMERGENCY', 'K12_EDUCATION', 'PROXY', 'SOCIAL'];
    if (!codes.includes(form.get('UsAppToPersonUsecase') ?? '')) return 'UsAppToPersonUsecase is not a use case';
    return null;
  }
}

function adapterOn(options: { campaignUpdates?: boolean } = {}) {
  const account = sid('AC');
  const stand = new StandIn();
  const reported: string[] = [];
  const twilio = createTwilio({
    settings: { accountSid: PARENT, username: PARENT, password: 'parent-token', isvProfile: ISV, light: null, noticesEmail: null, ...(options.campaignUpdates ? { campaignUpdates: true } : {}) },
    system: h.pools.migrator,
    hookBase: 'https://hooks.baysidedental.example',
    numbersKey: Buffer.alloc(32, 7),
    monthlyPrice: () => 1_000_000,
    findConnection: (_provider, ref) => Promise.resolve(ref === account ? { id: `connection-${ref}`, accountId: h.world.account('Harbor').id, subAccountId: null, secrets: ['subaccount-token'] } : null),
    deliver: (_path, body) => {
      reported.push(body);
      return Promise.resolve(new Response(null, { status: 200 }));
    },
    transport: stand.transport,
  });
  const post = async (events: unknown[]): Promise<number> => {
    const body = JSON.stringify(events);
    const url = `https://hooks.baysidedental.example${REVIEWS_PATH}?bodySHA256=${createHash('sha256').update(body).digest('hex')}`;
    const route = twilio.routes.find((r) => r.path === REVIEWS_PATH);
    if (!route) throw new Error('no reviews route');
    const answer = await route.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-twilio-signature': twilioSignature('subaccount-token', url, {}) }, body }));
    return answer.status;
  };
  return { stand, twilio, account, reported, post };
}

const events = (reported: readonly string[]) =>
  reported
    .map((body) => JSON.parse((JSON.parse(body) as { payload: string }).payload) as { id: string; type: string; data: { kind: string; carrierId: string; outcome: string; reason?: string; field?: string; problems?: unknown[]; limits?: unknown[]; vetted?: boolean } })
    .filter((e) => e.type === 'review');

const registrations = (reported: readonly string[]) =>
  reported.map((r) => JSON.parse((JSON.parse(r) as { payload: string }).payload) as { id: string; type: string; data: Record<string, unknown> }).filter((e) => e.type === 'registration');

function numberEvent(kind: 'registration' | 'deregistration', status: 'pending' | 'successful' | 'failed', o: { account: string; numberSid: string; service: string; at: number; id?: string; failureReason?: string }) {
  return {
    specversion: '1.0',
    id: o.id ?? sid('CE'),
    type: `com.twilio.messaging.compliance.number-${kind}.${status}`,
    time: new Date(o.at).toISOString(),
    data: { accountsid: o.account, phonenumbersid: o.numberSid, messagingservicesid: o.service, timestamp: o.at, updateddate: o.at, ...(o.failureReason === undefined ? {} : { failureReason: o.failureReason }) },
  };
}

const CONTACT = { name: 'Pat Lee', email: 'pat@baysidedental.example', phone: '+12025550161', title: 'Director' };

async function fileBrand(address: Address, taxId: string, options: { campaignUpdates?: boolean } = {}) {
  const on = adapterOn(options);
  const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', { type: 'standard', legalName: 'Bayside Dental Ltd', taxId, address, website: 'https://baysidedental.example', contact: CONTACT, entityType: 'corporation', industry: 'healthcare' }, { account: on.account });
  return { ...on, filed };
}

async function approvedBrand(options: { campaignUpdates?: boolean } = {}) {
  const on = await fileBrand(US, '12-3456789', options);
  on.stand.brands.set(on.filed.ref, { status: 'APPROVED' });
  await on.twilio.sweepReviews();
  return on;
}

async function serviceOf(ref: string): Promise<string> {
  const service = (await createStore(h.pools.migrator).review(ref))?.resources['service'];
  if (service === undefined) throw new Error(`no service kept for ${ref}`);
  return service;
}

async function numberIn(account: string, prefix = '+1202555'): Promise<string> {
  const numberSid = sid('PN');
  await createStore(h.pools.migrator).keepNumber({ number: `${prefix}${String(1000 + Math.floor(Math.random() * 8999))}`, ref: numberSid, numberSid, accountSid: account });
  return numberSid;
}

function businessOf(endUsers: readonly Record<string, unknown>[]): Record<string, unknown> {
  const business = endUsers.find((e) => e['type'] === 'customer_profile_business_information');
  if (!business) throw new Error(`no business information was filed: ${JSON.stringify(endUsers)}`);
  return business;
}

const UK: Address = { lines: ['1 Harbour Street'], city: 'London', region: null, postalCode: 'EC1A 1BB', country: 'GB' };
const US: Address = { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' };

const CAMPAIGN = {
  carrierGroup: 'standard',
  useCase: 'appointment-reminders',
  description: 'Reminders and confirmations of appointments customers booked with us.',
  samples: [
    'Bayside Dental: hi {first_name}, this is a reminder of your appointment tomorrow at 10:00. Reply C to confirm. Reply STOP to opt out.',
    'Hi {first_name}, your appointment on Friday at 14:30 is confirmed. Reply STOP to opt out.',
  ],
  optIn: 'Customers give their mobile number when they book online or by phone and tick a box agreeing to appointment texts.',
  optOutReply: 'You will no longer receive texts from us. Reply START to opt back in.',
  helpReply: 'For help, call us or reply with your question. Reply STOP to opt out.',
  privacyPolicyUrl: 'https://baysidedental.example/privacy',
  termsUrl: 'https://baysidedental.example/terms',
};

describe("an A2P brand's business information at the carrier", () => {
  it('regression: a UK company is filed with its Companies House number as one, operating from Europe, never as a US EIN', async () => {
    const { stand, filed } = await fileBrand(UK, '12345678');
    expect(filed.status, JSON.stringify(filed)).not.toBe('rejected');
    const business = businessOf(stand.endUsers);
    expect(business['business_registration_identifier']).toBe('CN');
    expect(business['business_registration_number']).toBe('12345678');
    expect(business['business_regions_of_operation']).toBe('EUROPE');
  }, 120_000);

  it('a US company is filed with its EIN, operating from the USA and Canada', async () => {
    const { stand, filed } = await fileBrand(US, '12-3456789');
    expect(filed.status, JSON.stringify(filed)).not.toBe('rejected');
    const business = businessOf(stand.endUsers);
    expect(business['business_registration_identifier']).toBe('EIN');
    expect(business['business_regions_of_operation']).toBe('USA_AND_CANADA');
  }, 120_000);

  it('regression: a Canadian company is filed with its business number', async () => {
    const { stand } = await fileBrand({ lines: ['1 Bay Street'], city: 'Toronto', region: 'ON', postalCode: 'M5J 2N8', country: 'CA' }, '123456789');
    const business = businessOf(stand.endUsers);
    expect(business['business_registration_identifier']).toBe('CBN');
    expect(business['business_regions_of_operation']).toBe('USA_AND_CANADA');
  }, 120_000);

  it('regression: an address given without a region, as a UK one is, is filed with its city as the region Twilio requires, rather than refused', async () => {
    const { stand, filed } = await fileBrand(UK, '12345678');
    expect(filed.status, JSON.stringify(filed)).not.toBe('rejected');
    expect(stand.addresses.map((a) => [a.get('City'), a.get('Region'), a.get('IsoCountry')])).toEqual([['London', 'London', 'GB']]);
  }, 120_000);

  it('regression: an address Twilio refuses is filed first, so it leaves no customer profile behind', async () => {
    const { stand, filed } = await fileBrand({ ...UK, postalCode: null }, '12345678');
    expect(filed.status).toBe('rejected');
    expect(filed.reason).toContain('PostalCode');
    expect(stand.profiles, 'no Trust Hub objects made for a brand whose address was refused').toBe(0);
  }, 120_000);

  it('a region given is filed as given', async () => {
    const { stand } = await fileBrand({ ...UK, region: 'Greater London' }, '12345678');
    expect(stand.addresses.map((a) => a.get('Region'))).toEqual(['Greater London']);
  }, 120_000);
});

describe('an A2P registration from brand to number, and the decisions on it', () => {
  it("regression: a campaign from a starter is within Twilio's limits and filed with its use case, samples, opt-in, replies and policy links; Twilio's decisions on the brand and the campaign reach their reviews; and a number joins the campaign's own service", async () => {
    const { stand, twilio, account, filed, reported } = await fileBrand(UK, '12345678');
    const store = createStore(h.pools.migrator);
    expect(filed.status).toBe('pending');
    const brandSid = [...stand.brands.keys()][0] ?? '';
    expect(filed.ref).toBe(brandSid);
    stand.brands.set(brandSid, { status: 'APPROVED' });
    await twilio.sweepReviews();
    expect((await store.review(brandSid))?.status).toBe('approved');
    expect(reported.some((r) => r.includes(brandSid) && r.includes('approved')), 'the decision was reported to the phone module').toBe(true);
    const campaign = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: brandSid, ...CAMPAIGN }, { account });
    expect(campaign.status, JSON.stringify(campaign)).toBe('pending');
    const sent = stand.campaigns[0];
    if (!sent) throw new Error('no campaign was filed');
    expect({
      brand: sent.get('BrandRegistrationSid'),
      useCase: sent.get('UsAppToPersonUsecase'),
      samples: sent.getAll('MessageSamples'),
      flow: sent.get('MessageFlow'),
      optOut: sent.get('OptOutMessage'),
      help: sent.get('HelpMessage'),
      links: sent.get('HasEmbeddedLinks'),
      privacy: sent.get('PrivacyPolicyUrl'),
      terms: sent.get('TermsAndConditionsUrl'),
      ageGated: sent.get('AgeGated'),
    }).toEqual({ brand: brandSid, useCase: 'ACCOUNT_NOTIFICATION', samples: CAMPAIGN.samples, flow: CAMPAIGN.optIn, optOut: CAMPAIGN.optOutReply, help: CAMPAIGN.helpReply, links: 'false', privacy: CAMPAIGN.privacyPolicyUrl, terms: CAMPAIGN.termsUrl, ageGated: 'false' });
    const service = await serviceOf(campaign.ref);
    expect(stand.held.has(service)).toBe(true);
    stand.decide(service, { campaign_status: 'VERIFIED' });
    await twilio.sweepReviews();
    expect((await store.review(campaign.ref))?.status).toBe('approved');
    const numberSid = await numberIn(account);
    expect(await twilio.carrier.joinCampaign?.(numberSid, campaign.ref)).toEqual({ ok: true, registered: false });
    expect(stand.joined).toEqual([{ service, numberSid }]);
  }, 180_000);

  it("regression: a brand or campaign Twilio fails is rejected with Twilio's reason, and the campaign's errors are reported as problems in our fields", async () => {
    const { stand, twilio, account, filed, reported } = await fileBrand(US, '12-3456789');
    const store = createStore(h.pools.migrator);
    stand.brands.set(filed.ref, { status: 'FAILED', failure_reason: 'The tax number does not match the legal name.' });
    await twilio.sweepReviews();
    expect(await store.review(filed.ref)).toMatchObject({ status: 'rejected', reason: 'The tax number does not match the legal name.' });
    const again = await twilio.carrier.submit('a2p-brand', 'Bayside Dental', { type: 'standard', legalName: 'Bayside Dental Two LLC', taxId: '12-3456780', address: US, website: 'https://baysidedental.example', contact: CONTACT }, { account });
    stand.brands.set(again.ref, { status: 'APPROVED' });
    await twilio.sweepReviews();
    const campaign = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: again.ref, ...CAMPAIGN }, { account });
    stand.decide(await serviceOf(campaign.ref), {
      campaign_status: 'FAILED',
      errors: [
        { error_code: 30897, description: 'The opt-in does not say how numbers are collected.', fields: ['MESSAGE_FLOW'] },
        { error_code: 30898, description: 'The second sample has no opt-out language.', fields: ['SAMPLE_MESSAGE_2'] },
      ],
    });
    await twilio.sweepReviews();
    expect(await store.review(campaign.ref)).toMatchObject({
      status: 'rejected',
      reason: 'The carriers did not approve the campaign. Fix what they found in it, then resubmit.\n\nDetails: The opt-in does not say how numbers are collected. The second sample has no opt-out language.',
    });
    const decided = events(reported).find((e) => e.data.carrierId === campaign.ref && e.data.outcome === 'rejected');
    expect(decided?.data).toMatchObject({
      field: 'optIn',
      vetted: true,
      problems: [
        { errorCode: '30897', description: 'The opt-in does not say how numbers are collected.', fields: ['optIn'] },
        { errorCode: '30898', description: 'The second sample has no opt-out language.', fields: ['samples.1'] },
      ],
    });
  }, 180_000);

  it("regression: a campaign whose answer was lost is found in the service its filing made, never as the brand's earlier campaign", async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    const store = createStore(h.pools.migrator);
    const first = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account });
    expect(first.status).toBe('pending');
    stand.loseNextCampaign = true;
    const second = await twilio.carrier.submit('a2p-campaign', 'marketing', { brandRef: filed.ref, ...CAMPAIGN, useCase: 'marketing' }, { account });
    expect(second).toMatchObject({ status: 'pending', unknown: true });
    const service = await serviceOf(second.ref);
    expect(stand.held.get(service)?.us_app_to_person_usecase).toBe('MARKETING');
    await twilio.sweepReviews();
    expect((await store.review(second.ref))?.resources).toMatchObject({ service, campaign: USA2P, tcr: stand.held.get(service)?.campaign_id });
    expect(service, 'the lost one is the second, not the first').not.toBe(await serviceOf(first.ref));
  }, 180_000);

  it('a campaign with one sample, as every starter had, is one Twilio refuses: it is rejected with what Twilio said, nothing filed or left behind', async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    const campaign = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN, samples: [CAMPAIGN.samples[0]] }, { account, id: 'one-sample' });
    expect(campaign.status).toBe('rejected');
    expect(campaign.reason).toContain('MessageSamples');
    expect(stand.campaigns).toEqual([]);
    expect([...stand.services.values()].filter((s) => s.name.startsWith('mados campaign')), 'the service made for it went with it').toEqual([]);
    expect(await createStore(h.pools.migrator).reviewAsked(account, 'a2p-campaign', 'one-sample'), 'nothing kept of a filing Twilio refused').toBeNull();
  }, 180_000);
});

describe('each A2P campaign in a Messaging Service of its own, under a reference of its own', () => {
  it("regression: every campaign answers by Twilio's one Usa2p SID, so each filing is kept under its own reference: a brand's second campaign and another account's are kept and decided apart", async () => {
    const one = await approvedBrand();
    const other = await approvedBrand();
    const store = createStore(h.pools.migrator);
    const first = await one.twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: one.filed.ref, ...CAMPAIGN }, { account: one.account });
    const second = await one.twilio.carrier.submit('a2p-campaign', 'marketing', { brandRef: one.filed.ref, ...CAMPAIGN, useCase: 'marketing' }, { account: one.account });
    const theirs = await other.twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: other.filed.ref, ...CAMPAIGN }, { account: other.account });
    expect([first, second, theirs].map((c) => c.status), JSON.stringify([first, second, theirs])).toEqual(['pending', 'pending', 'pending']);
    const refs = [first.ref, second.ref, theirs.ref];
    expect(new Set(refs).size).toBe(3);
    expect(refs).not.toContain(USA2P);
    for (const ref of refs) expect((await store.review(ref))?.resources['campaign']).toBe(USA2P);
    const [a, b] = [await serviceOf(first.ref), await serviceOf(second.ref)];
    expect(a).not.toBe(b);
    expect(one.stand.services.size).toBe(2);
    one.stand.decide(b, { campaign_status: 'FAILED', errors: [{ description: 'The samples are not marketing.' }] });
    await one.twilio.sweepReviews(one.account);
    expect([(await store.review(first.ref))?.status, (await store.review(second.ref))?.status, (await store.review(theirs.ref))?.status]).toEqual(['pending', 'rejected', 'pending']);
    expect(await one.twilio.carrier.submit('a2p-campaign', 'marketing', { brandRef: one.filed.ref, ...CAMPAIGN, useCase: 'marketing' }, { account: one.account })).toMatchObject({ ref: second.ref });
  }, 240_000);

  it('a number leaves another of our services (21712) to join a campaign, and joining one it is in already holds', async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    const first = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account });
    const second = await twilio.carrier.submit('a2p-campaign', 'marketing', { brandRef: filed.ref, ...CAMPAIGN, useCase: 'marketing' }, { account });
    const [a, b] = [await serviceOf(first.ref), await serviceOf(second.ref)];
    for (const s of [a, b]) stand.decide(s, { campaign_status: 'VERIFIED' });
    await twilio.sweepReviews();
    const numberSid = await numberIn(account);
    expect(await twilio.carrier.joinCampaign?.(numberSid, first.ref)).toEqual({ ok: true, registered: false });
    expect(await twilio.carrier.joinCampaign?.(numberSid, first.ref), 'joined already (21710)').toEqual({ ok: true, registered: false });
    expect(stand.serviceHolding(numberSid)).toBe(a);
    expect(await twilio.carrier.joinCampaign?.(numberSid, second.ref)).toEqual({ ok: true, registered: false });
    expect(stand.serviceHolding(numberSid)).toBe(b);
  }, 180_000);

  it("a number past a service's pool (21714) is refused with Twilio's words, and one Twilio let hold more takes it", async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    const campaign = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account });
    const service = await serviceOf(campaign.ref);
    stand.decide(service, { campaign_status: 'VERIFIED' });
    await twilio.sweepReviews();
    const pool = stand.services.get(service);
    if (!pool) throw new Error('no service');
    pool.pool = 1;
    expect(await twilio.carrier.joinCampaign?.(await numberIn(account), campaign.ref)).toEqual({ ok: true, registered: false });
    expect(await twilio.carrier.joinCampaign?.(await numberIn(account), campaign.ref)).toEqual({
      ok: false,
      reason: 'This campaign holds as many numbers as the carrier allows. Register another campaign for this number.\n\nDetails: 21714: Messaging Service Number Pool size limit reached',
    });
    pool.pool = 2;
    expect(await twilio.carrier.joinCampaign?.(await numberIn(account), campaign.ref)).toEqual({ ok: true, registered: false });
  }, 180_000);
});

describe('a filing asked again', () => {
  it('regression: one whose process stopped after its service was made is finished in that service when asked again, never filed in a second', async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    const store = createStore(h.pools.migrator);
    stand.hangNextCampaign = true;
    void twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account, id: 'crash-1' });
    for (let i = 0; i < 100 && stand.services.size === 0; i++) await new Promise((go) => setTimeout(go, 20));
    await new Promise((go) => setTimeout(go, 200));
    expect(stand.services.size).toBe(1);
    const again = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account, id: 'crash-1' });
    expect(again.status, JSON.stringify(again)).toBe('pending');
    expect(stand.services.size, 'no second service').toBe(1);
    expect(stand.campaigns, 'one campaign').toHaveLength(1);
    expect(await serviceOf(again.ref)).toBe([...stand.services.keys()][0]);
    expect((await store.review(again.ref))?.resources['campaign']).toBe(USA2P);
  }, 180_000);

  it('one whose answer was lost after Twilio made it is found at Twilio when asked again, and answered as known', async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    stand.loseNextCampaign = true;
    const lost = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account, id: 'lost-after' });
    expect(lost).toMatchObject({ status: 'pending', unknown: true });
    const again = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account, id: 'lost-after' });
    expect(again).toEqual({ ref: lost.ref, status: 'pending', reason: null, field: null });
    expect(stand.campaigns).toHaveLength(1);
    expect(stand.services.size).toBe(1);
  }, 180_000);
});

describe('a failed campaign filed again', () => {
  it('is deleted with its service and filed anew in a new one, where Twilio has not turned on its update', async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    const store = createStore(h.pools.migrator);
    const first = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account, id: 'filing-1' });
    const oldService = await serviceOf(first.ref);
    stand.decide(oldService, { campaign_status: 'FAILED', errors: [{ description: 'The opt-in is not described.', fields: ['MESSAGE_FLOW'] }] });
    await twilio.sweepReviews();
    const optIn = 'Customers tick an unticked box on our booking form agreeing to receive appointment texts from us.';
    const again = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN, optIn, replaces: first.ref, changes: ['optIn'] }, { account, id: 'filing-2' });
    expect(again.status, JSON.stringify(again)).toBe('pending');
    expect(again.ref).not.toBe(first.ref);
    expect(again.inPlace).toBeUndefined();
    expect(stand.deleted).toEqual([`campaign@${oldService}`, oldService]);
    expect(stand.updates).toEqual([]);
    expect(await serviceOf(again.ref)).not.toBe(oldService);
    expect((await store.review(first.ref))?.status).toBe('withdrawn');
    expect(await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN, optIn, replaces: first.ref, changes: ['optIn'] }, { account, id: 'filing-2' })).toMatchObject({ ref: again.ref, status: 'pending' });
    expect(stand.campaigns).toHaveLength(2);
  }, 180_000);

  it('is corrected in place under the same SID where Twilio turned on its update and only what it updates changed; a changed use case is filed anew', async () => {
    const { stand, twilio, account, filed, reported } = await approvedBrand({ campaignUpdates: true });
    const store = createStore(h.pools.migrator);
    const first = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account, id: 'in-place-1' });
    const service = await serviceOf(first.ref);
    stand.decide(service, { campaign_status: 'FAILED', errors: [{ description: 'The description is too vague.', fields: ['USE_CASE_DESCRIPTION'] }] });
    await twilio.sweepReviews();
    const description = 'Reminders and confirmations of the dental appointments our patients booked with us.';
    const again = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN, description, replaces: first.ref, changes: ['description'] }, { account, id: 'in-place-2' });
    expect(again).toMatchObject({ ref: first.ref, status: 'pending', inPlace: true });
    expect(stand.updates.map((u) => [u.service, u.form.get('Description'), u.form.get('DirectLending')])).toEqual([[service, description, 'false']]);
    expect(stand.deleted).toEqual([]);
    expect((await store.review(first.ref))?.status).toBe('pending');
    stand.decide(service, { campaign_status: 'VERIFIED' });
    await twilio.sweepReviews();
    expect(events(reported).filter((e) => e.data.carrierId === first.ref).map((e) => e.data.outcome)).toEqual(['rejected', 'approved']);
    const other = await twilio.carrier.submit('a2p-campaign', 'marketing', { brandRef: filed.ref, ...CAMPAIGN, useCase: 'marketing' }, { account, id: 'in-place-3' });
    const otherService = await serviceOf(other.ref);
    stand.decide(otherService, { campaign_status: 'FAILED', errors: [{ description: 'The samples are not marketing.' }] });
    await twilio.sweepReviews();
    const anew = await twilio.carrier.submit('a2p-campaign', 'mixed', { brandRef: filed.ref, ...CAMPAIGN, useCase: 'mixed', replaces: other.ref, changes: ['useCase'] }, { account, id: 'in-place-4' });
    expect(anew.ref).not.toBe(other.ref);
    expect(stand.deleted).toContain(`campaign@${otherService}`);
  }, 180_000);

  it('regression: a correction whose use case or replies differ from what Twilio holds is filed anew, whatever the changes named, so Twilio is never left with the old ones', async () => {
    const { stand, twilio, account, filed } = await approvedBrand({ campaignUpdates: true });
    const first = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account, id: 'held-1' });
    const service = await serviceOf(first.ref);
    stand.decide(service, { campaign_status: 'FAILED', errors: [{ description: 'The samples are not reminders.' }] });
    await twilio.sweepReviews();
    const marketing = await twilio.carrier.submit('a2p-campaign', 'marketing', { brandRef: filed.ref, ...CAMPAIGN, useCase: 'marketing', replaces: first.ref, changes: [] }, { account, id: 'held-2' });
    expect(marketing.ref).not.toBe(first.ref);
    expect(marketing.inPlace).toBeUndefined();
    expect(stand.updates).toEqual([]);
    expect(stand.held.get(await serviceOf(marketing.ref))?.us_app_to_person_usecase).toBe('MARKETING');
    const service2 = await serviceOf(marketing.ref);
    stand.decide(service2, { campaign_status: 'FAILED', errors: [{ description: 'The help reply gives no contact.' }] });
    await twilio.sweepReviews();
    const helpReply = 'For help, call Bayside Dental on 202-555-0161. Reply STOP to opt out.';
    const helped = await twilio.carrier.submit('a2p-campaign', 'marketing', { brandRef: filed.ref, ...CAMPAIGN, useCase: 'marketing', helpReply, replaces: marketing.ref, changes: ['description'] }, { account, id: 'held-3' });
    expect(helped.ref).not.toBe(marketing.ref);
    expect(stand.held.get(await serviceOf(helped.ref))?.help_message).toBe(helpReply);
  }, 180_000);

  it('regression: a correction in place whose answer was lost is the same campaign, answered as in place, and asked again is not filed again', async () => {
    const { stand, twilio, account, filed } = await approvedBrand({ campaignUpdates: true });
    const first = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account, id: 'lost-update-1' });
    const service = await serviceOf(first.ref);
    stand.decide(service, { campaign_status: 'FAILED', errors: [{ description: 'The description is too vague.' }] });
    await twilio.sweepReviews();
    const description = 'Reminders and confirmations of the dental appointments our patients booked with us.';
    const ask = { brandRef: filed.ref, ...CAMPAIGN, description, replaces: first.ref, changes: ['description'] };
    stand.loseNextUpdate = true;
    const lost = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, ask, { account, id: 'lost-update-2' });
    expect(lost).toMatchObject({ ref: first.ref, status: 'pending', inPlace: true, unknown: true });
    expect(await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, ask, { account, id: 'lost-update-2' })).toMatchObject({ ref: first.ref, status: 'pending', inPlace: true });
    expect(stand.updates).toHaveLength(1);
    expect(stand.campaigns).toHaveLength(1);
  }, 180_000);
});

describe('a campaign withdrawn, and one Twilio changes after its decision', () => {
  it('a withdrawal deletes the campaign and its service, which returns its numbers; one already gone is withdrawn; a suspended one Twilio refuses', async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    const store = createStore(h.pools.migrator);
    const campaign = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account });
    const service = await serviceOf(campaign.ref);
    stand.decide(service, { campaign_status: 'SUSPENDED' });
    const refused = await twilio.carrier.withdraw?.('a2p-campaign', campaign.ref, { account });
    expect(refused).toMatchObject({ ok: false });
    expect(stand.services.has(service), 'a suspended campaign keeps its service').toBe(true);
    stand.decide(service, { campaign_status: 'VERIFIED' });
    expect(await twilio.carrier.withdraw?.('a2p-campaign', campaign.ref, { account })).toEqual({ ok: true });
    expect(stand.deleted).toEqual([`campaign@${service}`, service]);
    expect((await store.review(campaign.ref))?.status).toBe('withdrawn');
    expect(await twilio.carrier.withdraw?.('a2p-campaign', campaign.ref, { account }), 'withdrawn already').toEqual({ ok: true });
    expect(await twilio.carrier.joinCampaign?.(sid('PN'), campaign.ref)).toMatchObject({ ok: false });
    expect(await twilio.carrier.withdraw?.('a2p-campaign', 'refused:never-filed', { account })).toEqual({ ok: true });
  }, 180_000);

  it("regression: a campaign whose filing's answer was lost is withdrawn only once Twilio confirms it gone: deleted itself in its service, and kept while Twilio does not answer", async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    const store = createStore(h.pools.migrator);
    stand.loseNextCampaign = true;
    const lost = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account, id: 'withdraw-lost' });
    expect(lost.unknown).toBe(true);
    const service = await serviceOf(lost.ref);
    stand.failNextCampaignDelete = true;
    expect(await twilio.carrier.withdraw?.('a2p-campaign', lost.ref, { account })).toMatchObject({ ok: false, unknown: true });
    expect(stand.held.has(service)).toBe(true);
    expect((await store.review(lost.ref))?.status).toBe('pending');
    stand.failNextServiceDelete = true;
    expect(await twilio.carrier.withdraw?.('a2p-campaign', lost.ref, { account })).toEqual({ ok: true });
    expect(stand.held.has(service), 'no campaign left to bill').toBe(false);
    expect((await store.review(lost.ref))?.status).toBe('withdrawn');
  }, 180_000);

  it("a verified campaign's limits are reported; read again, a suspension is reported once more, and one Twilio deleted is reported ended", async () => {
    const { stand, twilio, account, filed, reported } = await approvedBrand();
    const store = createStore(h.pools.migrator);
    const campaign = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account });
    const service = await serviceOf(campaign.ref);
    stand.decide(service, { campaign_status: 'VERIFIED', rate_limits: { att: { mps: 75, msg_class: 'A' }, tmobile: { brand_tier: 'TOP' } } });
    await twilio.sweepReviews();
    const mine = () => events(reported).filter((e) => e.data.carrierId === campaign.ref);
    expect(mine().map((e) => e.data)).toEqual([
      expect.objectContaining({
        outcome: 'approved',
        limits: [
          { carrier: 'AT&T', perSecond: 75, perMinute: null, perDay: null, tier: 'A', shared: false },
          { carrier: 'T-Mobile', perSecond: null, perMinute: null, perDay: null, tier: 'TOP', shared: true },
        ],
      }),
    ]);
    await twilio.sweepReviews(account);
    expect(mine()).toHaveLength(1);
    stand.decide(service, { campaign_status: 'SUSPENDED', errors: [{ description: 'Texts were sent without consent.' }] });
    await twilio.sweepReviews(account);
    expect(mine().map((e) => [e.data.outcome, e.data.reason])).toEqual([
      ['approved', undefined],
      ['suspended', 'The carriers suspended the campaign, so its numbers stop texting US numbers. Contact support to have it looked at.\n\nDetails: Texts were sent without consent.'],
    ]);
    stand.held.delete(service);
    await twilio.sweepReviews(account);
    expect(mine().map((e) => e.data.outcome)).toEqual(['approved', 'suspended', 'expired']);
    expect(new Set(mine().map((e) => e.id)).size).toBe(3);
    expect((await store.review(campaign.ref))?.status).toBe('expired');
  }, 180_000);

  it("the use cases a brand may register are read from Twilio's Usecases list through an empty service of the brand's, made once, in our names", async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    stand.usecases = [
      { code: 'ACCOUNT_NOTIFICATION', post_approval_required: false },
      { code: 'MARKETING', post_approval_required: false },
      { code: 'EMERGENCY', post_approval_required: true },
      { code: 'AGENTS_FRANCHISES', post_approval_required: false },
      { code: 'POLITICAL', post_approval_required: false },
    ];
    const listed = await twilio.carrier.useCases?.(filed.ref, { account });
    expect(listed).toEqual([
      { useCase: 'appointment-reminders', postApproval: false },
      { useCase: 'marketing', postApproval: false },
      { useCase: 'notifications', postApproval: false },
      { useCase: 'emergency', postApproval: true },
      { useCase: 'agents-franchises', postApproval: false },
    ]);
    await twilio.carrier.useCases?.(filed.ref, { account });
    expect(new Set(stand.usecasesAsked.map((a) => a.service)).size, 'one service, made once').toBe(1);
    expect(stand.usecasesAsked.every((a) => a.brand === filed.ref)).toBe(true);
    const service = stand.usecasesAsked[0]?.service ?? '';
    expect(stand.held.has(service), 'no campaign is filed in it').toBe(false);
  }, 180_000);

  it('an agents and franchises campaign is filed as Twilio names it, and keywords that opt people in are filed with the reply to them', async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    const campaign = await twilio.carrier.submit('a2p-campaign', 'agents-franchises', { brandRef: filed.ref, ...CAMPAIGN, useCase: 'agents-franchises', optInKeywords: ['join', 'START'], optInMessage: 'Bayside Dental: you are signed up for appointment texts. Reply STOP to opt out.' }, { account });
    expect(campaign.status, JSON.stringify(campaign)).toBe('pending');
    const sent = stand.campaigns.at(-1);
    expect([sent?.get('UsAppToPersonUsecase'), sent?.getAll('OptInKeywords'), sent?.get('OptInMessage')]).toEqual(['AGENTS_FRANCHISES', ['JOIN', 'START'], 'Bayside Dental: you are signed up for appointment texts. Reply STOP to opt out.']);
  }, 180_000);
});

describe('a toll-free verification', () => {
  const VERIFY = {
    useCase: 'appointment-reminders',
    samples: ['Your appointment is tomorrow at 9am. Reply STOP to opt out.'],
    optIn: 'Customers tick a box on our booking form.',
    optInProof: ['https://baysidedental.example/opt-in.png'],
    business: { name: 'Bayside Dental Ltd', website: 'https://baysidedental.example', address: UK, contact: { name: 'Pat Lee', email: 'pat@baysidedental.example', phone: '+447700900123' }, type: 'corporation', registrationNumber: '12345678', registrationCountry: 'GB' },
    privacyPolicyUrl: 'https://baysidedental.example/privacy',
    termsUrl: 'https://baysidedental.example/terms',
  };

  async function tollFreeNumber() {
    const on = adapterOn();
    const numberSid = await numberIn(on.account, '+1833555');
    return { ...on, numberSid };
  }

  it('is refused without the privacy policy and terms links Twilio requires, and filed with them and the registration authority of the business’s country', async () => {
    const { stand, twilio, account, numberSid } = await tollFreeNumber();
    const refused = await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, privacyPolicyUrl: undefined, numberRef: numberSid }, { account, id: 'tf-1' });
    expect(refused).toMatchObject({ status: 'rejected', field: 'privacyPolicyUrl' });
    expect(stand.verificationPosts).toEqual([]);
    const filed = await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, numberRef: numberSid, helpReply: 'For help, reply HELP or call us.' }, { account, id: 'tf-2' });
    expect(filed.status, JSON.stringify(filed)).toBe('pending');
    const form = stand.verificationPosts[0]?.form;
    expect([form?.get('PrivacyPolicyUrl'), form?.get('TermsAndConditionsUrl'), form?.get('BusinessRegistrationNumber'), form?.get('BusinessRegistrationAuthority'), form?.get('BusinessRegistrationCountry'), form?.get('HelpMessageSample')]).toEqual([
      VERIFY.privacyPolicyUrl,
      VERIFY.termsUrl,
      '12345678',
      'CRN',
      'GB',
      'For help, reply HELP or call us.',
    ]);
  }, 180_000);

  it('rejected, it is edited in place while Twilio allows it, else deleted and filed anew', async () => {
    const { stand, twilio, account, numberSid } = await tollFreeNumber();
    const first = await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, numberRef: numberSid }, { account, id: 'tf-edit-1' });
    const held = stand.verifications.get(first.ref);
    if (!held) throw new Error('no verification was filed');
    Object.assign(held, { status: 'TWILIO_REJECTED', edit_allowed: true });
    const edited = await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, numberRef: numberSid, optIn: 'Customers tick an unticked box on our booking form.' }, { account, id: 'tf-edit-2' });
    expect(edited.ref).toBe(first.ref);
    const edit = stand.verificationPosts.at(-1);
    expect([edit?.path.endsWith(first.ref), edit?.form.get('TollfreePhoneNumberSid'), edit?.form.get('EditReason')]).toEqual([true, null, 'Corrected as the carrier asked.']);
    Object.assign(held, { status: 'TWILIO_REJECTED', edit_allowed: false });
    const anew = await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, numberRef: numberSid, optIn: 'Customers tick an unticked box on our booking form, and we keep the record.' }, { account, id: 'tf-edit-3' });
    expect(anew.status, JSON.stringify(anew)).toBe('pending');
    expect(anew.ref).not.toBe(first.ref);
    expect(stand.deleted).toContain(first.ref);
  }, 180_000);

  it('regression: an edit Twilio refuses (too many requests, a field it finds wrong) keeps the rejected verification, never deleted and filed anew; one whose edit window passed is', async () => {
    const { stand, twilio, account, numberSid } = await tollFreeNumber();
    const first = await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, numberRef: numberSid }, { account, id: 'tf-keep-1' });
    const held = stand.verifications.get(first.ref);
    if (!held) throw new Error('no verification was filed');
    Object.assign(held, { status: 'TWILIO_REJECTED', edit_allowed: true, edit_expiration: new Date(Date.now() + 86_400_000).toISOString() });
    stand.refuseNextEdit = 'rate';
    expect(await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, numberRef: numberSid }, { account, id: 'tf-keep-2' })).toMatchObject({
      status: 'rejected',
      reason: 'The carrier is busy right now. Wait a minute, then try again.\n\nDetails: 20429: Too Many Requests',
    });
    stand.refuseNextEdit = 'invalid';
    expect(await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, numberRef: numberSid }, { account, id: 'tf-keep-3' })).toMatchObject({
      status: 'rejected',
      reason: 'The carrier refused it. Check the details, then try again, or contact support if it happens again.\n\nDetails: 21604: BusinessWebsite is not a valid URL.',
    });
    expect(stand.deleted).toEqual([]);
    expect([...stand.verifications.keys()]).toEqual([first.ref]);
    expect(stand.verificationPosts, 'only the first filing').toHaveLength(1);
    held.edit_expiration = new Date(Date.now() - 60_000).toISOString();
    const anew = await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, numberRef: numberSid }, { account, id: 'tf-keep-4' });
    expect(anew.ref).not.toBe(first.ref);
    expect(stand.deleted).toEqual([first.ref]);
  }, 180_000);

  it('regression: asked again for a number Twilio verified, it answers verified as it stands, without the links a new submission needs, never pending or rejected again', async () => {
    const { stand, twilio, account, numberSid } = await tollFreeNumber();
    const store = createStore(h.pools.migrator);
    const first = await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, numberRef: numberSid }, { account, id: 'tf-approved-1' });
    const held = stand.verifications.get(first.ref);
    if (!held) throw new Error('no verification was filed');
    held.status = 'TWILIO_APPROVED';
    await twilio.sweepReviews(account);
    expect((await store.review(first.ref))?.status).toBe('approved');
    const again = await twilio.carrier.submit('toll-free', '+18335550100', { ...VERIFY, privacyPolicyUrl: undefined, termsUrl: undefined, numberRef: numberSid }, { account, id: 'tf-approved-2' });
    expect(again).toMatchObject({ ref: first.ref, status: 'approved' });
    expect((await store.review(first.ref))?.status, 'still approved').toBe('approved');
    expect(stand.verificationPosts).toHaveLength(1);
  }, 180_000);
});

describe("a number's registration in its campaign, and a filing whose answer was lost", () => {
  it("joining a campaign the number is pending registration, and Twilio's registration posts, verified, are reported as they come", async () => {
    const { stand, twilio, account, filed, reported, post } = await approvedBrand();
    const campaign = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account });
    const service = await serviceOf(campaign.ref);
    stand.decide(service, { campaign_status: 'VERIFIED' });
    await twilio.sweepReviews();
    const numberSid = await numberIn(account);
    expect(await twilio.carrier.joinCampaign?.(numberSid, campaign.ref)).toEqual({ ok: true, registered: false });
    expect(stand.subscriptions.find((s) => s.description === `mados registrations ${account}`)?.types).toEqual([
      'com.twilio.messaging.compliance.number-registration.pending',
      'com.twilio.messaging.compliance.number-registration.successful',
      'com.twilio.messaging.compliance.number-registration.failed',
      'com.twilio.messaging.compliance.number-deregistration.pending',
      'com.twilio.messaging.compliance.number-deregistration.successful',
      'com.twilio.messaging.compliance.number-deregistration.failed',
    ]);
    const at = Date.now();
    const body = JSON.stringify([
      numberEvent('registration', 'successful', { account, numberSid, service, at, id: 'EVregistered1' }),
      numberEvent('registration', 'failed', { account, numberSid, service, at: at + 1000, id: 'EVfailed1', failureReason: 'https://www.twilio.com/docs/api/errors/30126' }),
    ]);
    const url = `https://hooks.baysidedental.example${REVIEWS_PATH}?bodySHA256=${createHash('sha256').update(body).digest('hex')}`;
    const route = twilio.routes.find((r) => r.path === REVIEWS_PATH);
    if (!route) throw new Error('no reviews route');
    expect((await route.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-twilio-signature': 'not-the-signature' }, body }))).status, 'an unsigned post is refused').toBe(403);
    expect(await post(JSON.parse(body) as unknown[])).toBe(204);
    expect(registrations(reported)).toEqual([
      { id: 'twilio:registration:EVregistered1', type: 'registration', data: { numberRef: numberSid, status: 'registered', at, campaignRef: campaign.ref } },
      {
        id: 'twilio:registration:EVfailed1',
        type: 'registration',
        data: { numberRef: numberSid, status: 'failed', at: at + 1000, campaignRef: campaign.ref, reason: 'The carriers did not register the number. Add it to the campaign again, or contact support if it fails again.\n\nDetails: Error 30126' },
      },
    ]);
  }, 180_000);

  it("regression: Twilio's registration posts out of order are reported only when about the number's own service and newer than the newest taken: a campaign it left, or an older state, changes nothing", async () => {
    const { stand, twilio, account, filed, reported, post } = await approvedBrand();
    const a = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account });
    const b = await twilio.carrier.submit('a2p-campaign', 'marketing', { brandRef: filed.ref, ...CAMPAIGN, useCase: 'marketing' }, { account });
    const [serviceA, serviceB] = [await serviceOf(a.ref), await serviceOf(b.ref)];
    for (const s of [serviceA, serviceB]) stand.decide(s, { campaign_status: 'VERIFIED' });
    await twilio.sweepReviews();
    const numberSid = await numberIn(account);
    const at = Date.now();
    await twilio.carrier.joinCampaign?.(numberSid, a.ref);
    expect(await post([numberEvent('registration', 'successful', { account, numberSid, service: serviceA, at: at + 2000, id: 'EVa-ok' })])).toBe(204);
    expect(await post([numberEvent('registration', 'pending', { account, numberSid, service: serviceA, at: at + 1000, id: 'EVa-old-pending' })]), 'a stale post is answered, so Twilio does not send it again').toBe(204);
    await twilio.carrier.joinCampaign?.(numberSid, b.ref);
    expect(await post([numberEvent('registration', 'successful', { account, numberSid, service: serviceA, at: at + 9000, id: 'EVa-late' })])).toBe(204);
    expect(await post([numberEvent('registration', 'pending', { account, numberSid, service: serviceB, at: at + 8000, id: 'EVb-pending' })])).toBe(204);
    expect(registrations(reported).map((e) => [e.id, e.data['status'], e.data['campaignRef'], e.data['at']])).toEqual([
      ['twilio:registration:EVa-ok', 'registered', a.ref, at + 2000],
      ['twilio:registration:EVb-pending', 'pending', b.ref, at + 8000],
    ]);
  }, 180_000);

  it('regression: a number moving to another campaign that Twilio does not take while it deregisters it leaves the old one and waits, and joins once Twilio posts its deregistration ended', async () => {
    const { stand, twilio, account, filed, post } = await approvedBrand();
    const a = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account });
    const b = await twilio.carrier.submit('a2p-campaign', 'marketing', { brandRef: filed.ref, ...CAMPAIGN, useCase: 'marketing' }, { account });
    const [serviceA, serviceB] = [await serviceOf(a.ref), await serviceOf(b.ref)];
    for (const s of [serviceA, serviceB]) stand.decide(s, { campaign_status: 'VERIFIED' });
    await twilio.sweepReviews();
    const numberSid = await numberIn(account);
    await twilio.carrier.joinCampaign?.(numberSid, a.ref);
    stand.registered.add(numberSid);
    expect(await twilio.carrier.joinCampaign?.(numberSid, b.ref)).toEqual({ ok: true, registered: false });
    expect(stand.serviceHolding(numberSid)).toBeUndefined();
    stand.deregistering.delete(numberSid);
    expect(await post([numberEvent('deregistration', 'successful', { account, numberSid, service: serviceA, at: Date.now() })])).toBe(204);
    expect(stand.serviceHolding(numberSid)).toBe(serviceB);
  }, 180_000);

  it("a number is not added to a campaign when the account's registration posts cannot be set up, since they are Twilio's only word of its registration", async () => {
    const { stand, twilio, account, filed } = await approvedBrand();
    const campaign = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account });
    stand.decide(await serviceOf(campaign.ref), { campaign_status: 'VERIFIED' });
    await twilio.sweepReviews();
    const numberSid = await numberIn(account);
    stand.refuseSubscriptions = true;
    const refused = await twilio.carrier.joinCampaign?.(numberSid, campaign.ref);
    expect(refused !== undefined && !refused.ok ? refused.reason : 'joined').toContain('try again');
    expect(stand.joined).toEqual([]);
    stand.refuseSubscriptions = false;
    expect(await twilio.carrier.joinCampaign?.(numberSid, campaign.ref)).toEqual({ ok: true, registered: false });
  }, 180_000);

  it('a filing whose answer was lost is answered as not known, and one Twilio never had is reported as never filed, not vetted', async () => {
    const { stand, twilio, account, filed, reported } = await approvedBrand();
    const store = createStore(h.pools.migrator);
    stand.loseNextBeforeFiling = true;
    const lost = await twilio.carrier.submit('a2p-campaign', CAMPAIGN.useCase, { brandRef: filed.ref, ...CAMPAIGN }, { account, id: 'lost-before' });
    expect(lost).toMatchObject({ status: 'pending', unknown: true });
    await h.pools.migrator.query("UPDATE twilio.reviews SET created_at = now() - interval '2 hours' WHERE ref = $1", [lost.ref]);
    await twilio.sweepReviews(account);
    expect(await store.review(lost.ref)).toMatchObject({ status: 'rejected', detail: { notFiled: true } });
    const decided = events(reported).find((e) => e.data.carrierId === lost.ref);
    expect(decided?.data).toMatchObject({ outcome: 'rejected', notFiled: true, vetted: false });
  }, 180_000);
});
