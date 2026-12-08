// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { Unanswered, createStore, createTwilio, type HttpAnswer, type HttpRequest } from '@mados/twilio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';

const sid = (prefix: string) => `${prefix}${randomBytes(16).toString('hex')}`;
const PARENT = sid('AC');
const ISV = sid('BU');

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface BrandState {
  status: string;
  customer_profile_bundle_sid?: string;
  a2p_profile_bundle_sid?: string;
  identity_status?: string;
  brand_score?: number | null;
  tcr_id?: string | null;
  brand_feedback?: string[];
  failure_reason?: string | null;
  errors?: unknown[];
  brand_type: string;
}

class StandIn {
  readonly posts: { method: string; path: string; form: URLSearchParams }[] = [];
  readonly endUsers = new Map<string, { type: string; attributes: Record<string, unknown> }>();
  readonly documents = new Map<string, { type: string; attributes: Record<string, unknown> }>();
  readonly assigned = new Map<string, string[]>();

  readonly brands = new Map<string, BrandState>();
  readonly vettings = new Map<string, string>();
  readonly updates = new Map<string, number>();
  cutNextBrand = false;
  loseNextBrand = false;

  private answer = (status: number, body: unknown): HttpAnswer => ({ status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) });

  readonly transport = (request: HttpRequest): Promise<HttpAnswer> => {
    try {
      return Promise.resolve(this.route(request));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };

  posted(path: RegExp): { method: string; path: string; form: URLSearchParams }[] {
    return this.posts.filter((p) => p.method === 'POST' && path.test(p.path));
  }

  private route(request: HttpRequest): HttpAnswer {
    const path = new URL(request.url).pathname;
    const form = new URLSearchParams(request.body?.toString('utf8') ?? '');
    const get = request.method === 'GET';
    this.posts.push({ method: request.method, path, form });
    if (get && path === '/v1/Sinks') return this.answer(200, { sinks: [] });
    if (path === '/v1/Sinks') return this.answer(201, { sid: sid('DG') });
    if (path === '/v1/Subscriptions') return this.answer(201, { sid: sid('DF') });
    if (path === '/v1/EndUsers' && !get) {
      const made = sid('IT');
      this.endUsers.set(made, { type: form.get('Type') ?? '', attributes: JSON.parse(form.get('Attributes') ?? '{}') as Record<string, unknown> });
      return this.answer(201, { sid: made });
    }
    const endUser = /^\/v1\/EndUsers\/(IT[0-9a-f]{32})$/.exec(path);
    if (endUser) {
      const known = this.endUsers.get(endUser[1] ?? '');
      if (!known) return this.answer(404, { code: 20404, message: 'Not found' });
      if (!get) known.attributes = JSON.parse(form.get('Attributes') ?? '{}') as Record<string, unknown>;
      return this.answer(200, { sid: endUser[1], type: known.type, attributes: known.attributes });
    }
    if (/\/Evaluations$/.test(path)) return this.answer(201, { status: 'compliant', results: [] });
    const assignments = /^\/v1\/(?:CustomerProfiles|TrustProducts)\/(BU[0-9a-f]{32})\/EntityAssignments$/.exec(path);
    if (assignments) {
      const bundle = assignments[1] ?? '';
      if (get) return this.answer(200, { results: (this.assigned.get(bundle) ?? []).map((object) => ({ object_sid: object })) });
      this.assigned.set(bundle, [...(this.assigned.get(bundle) ?? []), form.get('ObjectSid') ?? '']);
      return this.answer(201, { sid: sid('BV') });
    }
    if (/^\/v1\/(CustomerProfiles|TrustProducts)$/.test(path)) return this.answer(201, { sid: sid('BU') });
    if (/^\/v1\/(CustomerProfiles|TrustProducts)\/BU[0-9a-f]{32}$/.test(path)) return this.answer(200, { status: 'pending-review' });
    if (path === '/v1/SupportingDocuments' && !get) {
      const made = sid('RD');
      this.documents.set(made, { type: form.get('Type') ?? '', attributes: JSON.parse(form.get('Attributes') ?? '{}') as Record<string, unknown> });
      return this.answer(201, { sid: made });
    }
    const document = /^\/v1\/SupportingDocuments\/(RD[0-9a-f]{32})$/.exec(path);
    if (document) {
      const known = this.documents.get(document[1] ?? '');
      if (!known) return this.answer(404, { code: 20404, message: 'Not found' });
      if (!get && form.get('Attributes') !== null) known.attributes = JSON.parse(form.get('Attributes') ?? '{}') as Record<string, unknown>;
      return this.answer(200, { sid: document[1], type: known.type, attributes: known.attributes });
    }
    if (path.endsWith('/Addresses.json')) return this.answer(201, { sid: sid('AD') });
    if (path === '/v1/a2p/BrandRegistrations' && get) return this.answer(200, { data: [...this.brands.entries()].map(([b, state]) => ({ sid: b, ...state })) });
    if (path === '/v1/a2p/BrandRegistrations' && !get) {
      if (this.cutNextBrand) {
        this.cutNextBrand = false;
        throw new Unanswered('the connection was cut before Twilio got the brand');
      }
      const brand = sid('BN');
      this.brands.set(brand, { status: 'PENDING', brand_type: form.get('BrandType') ?? 'STANDARD', customer_profile_bundle_sid: form.get('CustomerProfileBundleSid') ?? '', a2p_profile_bundle_sid: form.get('A2PProfileBundleSid') ?? '' });
      if (this.loseNextBrand) {
        this.loseNextBrand = false;
        throw new Unanswered('the connection was cut after Twilio made the brand');
      }
      return this.answer(201, { sid: brand, status: 'PENDING' });
    }
    const brandPath = /^\/v1\/a2p\/BrandRegistrations\/(BN[0-9a-f]{32})(\/[A-Za-z0-9]+)?$/.exec(path);
    if (brandPath) {
      const id = brandPath[1] ?? '';
      const brand = this.brands.get(id);
      if (!brand) return this.answer(404, { code: 20404, message: 'The requested resource was not found' });
      const sub = brandPath[2] ?? '';
      if (sub === '' && get) return this.answer(200, { sid: id, ...brand });
      if (sub === '') {
        if (brand.status !== 'FAILED') return this.answer(400, { code: 21725, message: 'Only failed brands can be updated.' });
        const n = (this.updates.get(id) ?? 0) + 1;
        if (n > 3) return this.answer(400, { code: 21724, message: 'The brand has been updated the most times allowed; contact support.' });
        this.updates.set(id, n);
        this.brands.set(id, { ...brand, status: 'PENDING', errors: [], brand_feedback: [], failure_reason: null });
        return this.answer(202, { sid: id, status: 'PENDING' });
      }
      if (sub === '/SmsOtp' && !get) return this.answer(201, { account_sid: PARENT, brand_registration_sid: id });
      if (sub === '/2fa' && !get) return this.answer(201, { brand_registration_sid: id });
      if (sub === '/Vettings' && get) return this.answer(200, { data: this.vettings.has(id) ? [{ vetting_provider: 'aegis', vetting_status: this.vettings.get(id) }] : [] });
    }
    return this.answer(404, { code: 20404, message: `Not found: ${request.method} ${path}` });
  }
}

function adapterOn(options: { mockBrands?: boolean } = {}) {
  const account = sid('AC');
  const stand = new StandIn();
  const reported: { data: Record<string, unknown>; id: string }[] = [];
  const answers: number[] = [];
  const told: string[] = [];
  const twilio = createTwilio({
    settings: { accountSid: PARENT, username: PARENT, password: 'parent-token', isvProfile: ISV, light: null, noticesEmail: null, ...(options.mockBrands === true ? { mockBrands: true } : {}) },
    system: h.pools.migrator,
    hookBase: 'https://hooks.baysidedental.example',
    numbersKey: Buffer.alloc(32, 7),
    monthlyPrice: () => 1_000_000,
    findConnection: (_provider, ref) => Promise.resolve(ref === account ? { id: `connection-${ref}`, accountId: h.world.account('Harbor').id, subAccountId: null, secrets: ['subaccount-token'] } : null),
    deliver: (_path, body) => {
      const payload = JSON.parse((JSON.parse(body) as { payload: string }).payload) as { id: string; data: Record<string, unknown> };
      reported.push({ data: payload.data, id: payload.id });
      return Promise.resolve(new Response(null, { status: answers.shift() ?? 200 }));
    },
    onError: (error) => told.push(error instanceof Error ? error.message : String(error)),
    transport: stand.transport,
  });
  return { stand, twilio, account, reported, told, answers, store: createStore(h.pools.migrator) };
}

const US = { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' };
const CONTACT = { name: 'Pat Lee', email: 'pat@baysidedental.example', phone: '+12025550161', title: 'Director' };
const details = (more: Record<string, unknown> = {}) => ({ type: 'standard', legalName: 'Bayside Dental LLC', taxId: '12-3456789', address: US, website: 'https://baysidedental.example', contact: CONTACT, entityType: 'llc', industry: 'healthcare', ...more });

const lastFacts = (reported: { data: Record<string, unknown> }[], ref: string) => [...reported].reverse().find((r) => r.data['carrierId'] === ref)?.data;

describe('filing each kind of brand', () => {
  it('a low-volume standard brand is filed STANDARD with SkipAutomaticSecVet, a standard one without it, a sole proprietor SOLE_PROPRIETOR', async () => {
    const on = adapterOn();
    for (const type of ['low-volume', 'standard', 'sole-proprietor']) {
      const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(type === 'sole-proprietor' ? { type, taxId: null } : { type }), { account: on.account, id: `ask-${type}` });
      expect(filed.status, JSON.stringify(filed)).toBe('pending');
    }
    const brands = on.stand.posted(/^\/v1\/a2p\/BrandRegistrations$/).map((p) => [p.form.get('BrandType'), p.form.get('SkipAutomaticSecVet')]);
    expect(brands).toEqual([
      ['STANDARD', 'true'],
      ['STANDARD', null],
      ['SOLE_PROPRIETOR', null],
    ]);
  }, 120_000);

  it("a test server's mock switch files every brand as Twilio's mock brand, free and outside the Registry; a customer's server never does", async () => {
    const mock = adapterOn({ mockBrands: true });
    await mock.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: mock.account, id: 'ask-mock' });
    expect(mock.stand.posted(/^\/v1\/a2p\/BrandRegistrations$/).map((p) => p.form.get('Mock'))).toEqual(['true']);
    const real = adapterOn();
    await real.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: real.account, id: 'ask-real' });
    expect(real.stand.posted(/^\/v1\/a2p\/BrandRegistrations$/).map((p) => p.form.get('Mock'))).toEqual([null]);
  }, 120_000);

  it("a public company's A2P profile names it public, with its listing and the contact Authentication+ emails", async () => {
    const on = adapterOn();
    await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ stock: { exchange: 'NASDAQ', ticker: 'BYSD' } }), { account: on.account, id: 'ask-public' });
    const profile = [...on.stand.endUsers.values()].find((e) => e.type === 'us_a2p_messaging_profile_information');
    expect(profile?.attributes).toEqual({ company_type: 'public', stock_exchange: 'NASDAQ', stock_ticker: 'BYSD', brand_contact_email: CONTACT.email });
  }, 120_000);
});

describe("Twilio's facts about a brand", () => {
  it("reach the phone module with its review, each set once: a failure with its feedback and errors, then the brand's approval", async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-facts' });
    on.stand.brands.set(filed.ref, { status: 'IN_REVIEW', brand_type: 'STANDARD' });
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, filed.ref)).toMatchObject({ outcome: 'pending', brand: { status: 'in-review' } });
    const count = on.reported.length;
    await on.twilio.sweepReviews();
    expect(on.reported.length, 'the same facts are reported once').toBe(count);
    on.stand.brands.set(filed.ref, { status: 'FAILED', identity_status: 'UNVERIFIED', tcr_id: 'BTCR123', brand_score: null, brand_feedback: ['TAX_ID'], errors: [{ error_code: 30795, description: 'The tax id does not match the legal name.', fields: ['business_registration_number'] }], brand_type: 'STANDARD' });
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, filed.ref)).toMatchObject({
      outcome: 'rejected',
      reason: 'The tax id does not match the legal name.',
      brand: { status: 'failed', identity: 'unverified', registryId: 'BTCR123', feedback: ['TAX_ID'], errors: [{ errorCode: '30795', description: 'The tax id does not match the legal name.' }] },
    });
    expect((await on.store.review(filed.ref))?.status).toBe('rejected');
  }, 120_000);

  it("a sole proprietor's brand APPROVED but UNVERIFIED is reported waiting for the reply, and approved once verified", async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Pat Lee', details({ type: 'sole-proprietor', taxId: null }), { account: on.account, id: 'ask-sole' });
    on.stand.brands.set(filed.ref, { status: 'APPROVED', identity_status: 'UNVERIFIED', brand_type: 'SOLE_PROPRIETOR' });
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, filed.ref)).toMatchObject({ outcome: 'pending', brand: { status: 'approved', identity: 'unverified', confirmation: 'sent' } });
    expect((await on.store.review(filed.ref))?.status).toBe('pending');
    expect(await on.twilio.carrier.brand(filed.ref, { kind: 'resend-code' }, { account: on.account, ask: 'operation:resend-1' })).toEqual({ ok: true, facts: null });
    await on.twilio.carrier.brand(filed.ref, { kind: 'resend-code' }, { account: on.account, ask: 'operation:resend-1' });
    expect(on.stand.posted(/\/SmsOtp$/)).toHaveLength(1);
    on.stand.brands.set(filed.ref, { status: 'APPROVED', identity_status: 'VERIFIED', brand_type: 'SOLE_PROPRIETOR' });
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, filed.ref)).toMatchObject({ outcome: 'approved', brand: { identity: 'verified', confirmation: 'confirmed' } });
  }, 120_000);

  it('an approved brand Twilio later suspends is reported when the account posts that something changed', async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-suspend' });
    on.stand.brands.set(filed.ref, { status: 'APPROVED', identity_status: 'VETTED_VERIFIED', brand_score: 77, tcr_id: 'BTCR9', brand_type: 'STANDARD' });
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, filed.ref)).toMatchObject({ outcome: 'approved', brand: { score: 77 } });
    on.stand.brands.set(filed.ref, { status: 'SUSPENDED', identity_status: 'VETTED_VERIFIED', brand_score: 77, tcr_id: 'BTCR9', brand_type: 'STANDARD' });
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, filed.ref)).toMatchObject({ outcome: 'rejected', brand: { status: 'suspended' } });
  }, 120_000);
});

describe('resubmitting a rejected brand', () => {
  it('corrects Trust Hub and updates the same registration once per ask; a fourth update is refused as Twilio refuses it', async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-resubmit' });
    on.stand.brands.set(filed.ref, { status: 'FAILED', tcr_id: 'BTCR42', brand_feedback: ['TAX_ID'], brand_type: 'STANDARD' });
    await on.twilio.sweepReviews();
    const again = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ taxId: '98-7654321', resubmits: filed.ref }), { account: on.account, id: 'ask-resubmit-2' });
    expect(again).toEqual({ ref: filed.ref, status: 'pending', reason: null, field: null });
    const business = [...on.stand.endUsers.values()].find((e) => e.type === 'customer_profile_business_information');
    expect(business?.attributes['business_registration_number'], 'the business information was given its attributes again').toBe('98-7654321');
    expect(on.stand.posted(/^\/v1\/(CustomerProfiles|TrustProducts)\/BU[0-9a-f]{32}\/Evaluations$/).length, 'both bundles evaluated at filing and again').toBe(4);
    expect(on.stand.posted(new RegExp(`^/v1/a2p/BrandRegistrations/${filed.ref}$`))).toHaveLength(1);
    expect(await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ taxId: '98-7654321', resubmits: filed.ref }), { account: on.account, id: 'ask-resubmit-2' })).toMatchObject({ ref: filed.ref, status: 'pending' });
    expect(on.stand.posted(new RegExp(`^/v1/a2p/BrandRegistrations/${filed.ref}$`))).toHaveLength(1);
    expect((await on.store.review(filed.ref))?.status, 'followed again').toBe('pending');
    for (const n of [3, 4]) {
      on.stand.brands.set(filed.ref, { status: 'FAILED', tcr_id: 'BTCR42', brand_type: 'STANDARD' });
      expect((await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ resubmits: filed.ref }), { account: on.account, id: `ask-resubmit-${n}` })).status).toBe('pending');
    }
    on.stand.brands.set(filed.ref, { status: 'FAILED', tcr_id: 'BTCR42', brand_type: 'STANDARD' });
    const fourth = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ resubmits: filed.ref }), { account: on.account, id: 'ask-resubmit-5' });
    expect(fourth.status).toBe('rejected');
    expect(fourth.reason).toContain('contact support');
  }, 180_000);

  it('regression: the same verdict after a resubmission is a new event, never taken for a replay of the first', async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-again-failed' });
    const failed: BrandState = { status: 'FAILED', identity_status: 'UNVERIFIED', tcr_id: 'BTCR77', brand_feedback: ['TAX_ID'], brand_type: 'STANDARD' };
    on.stand.brands.set(filed.ref, failed);
    await on.twilio.sweepReviews();
    await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ resubmits: filed.ref }), { account: on.account, id: 'ask-again-failed-2' });
    on.stand.brands.set(filed.ref, failed);
    await on.twilio.sweepReviews();
    const rejections = on.reported.filter((r) => r.data['carrierId'] === filed.ref && r.data['outcome'] === 'rejected').map((r) => r.id);
    expect(rejections).toHaveLength(2);
    expect(new Set(rejections).size, 'two events, each applied').toBe(2);
  }, 120_000);

  it('regression: a brand whose answer was lost is answered as not known, and once the sweep finds Twilio never had it, reported as never filed', async () => {
    const on = adapterOn();
    on.stand.cutNextBrand = true;
    const lost = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-lost' });
    expect(lost).toMatchObject({ status: 'pending', unknown: true });
    expect(await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-lost' }), 'asked again, still not known').toMatchObject({ ref: lost.ref, unknown: true });
    await h.pools.migrator.query("UPDATE twilio.reviews SET created_at = now() - interval '2 hours' WHERE ref = $1", [lost.ref]);
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, lost.ref)).toMatchObject({ outcome: 'rejected', notFiled: true });
  }, 120_000);

  it('regression: a brand whose answer was lost but which Twilio made, and failed, is reported by its facts, never as one that was not filed', async () => {
    const on = adapterOn();
    on.stand.loseNextBrand = true;
    const lost = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-lost-made' });
    expect(lost).toMatchObject({ status: 'pending', unknown: true });
    const made = [...on.stand.brands.keys()][0] ?? '';
    const state = on.stand.brands.get(made);
    if (!state) throw new Error('Twilio made no brand');
    on.stand.brands.set(made, { ...state, status: 'FAILED', identity_status: 'UNVERIFIED', brand_feedback: ['TAX_ID'] });
    await h.pools.migrator.query("UPDATE twilio.reviews SET created_at = now() - interval '2 hours' WHERE ref = $1", [lost.ref]);
    await on.twilio.sweepReviews();
    const said = lastFacts(on.reported, lost.ref);
    expect(said).toMatchObject({ outcome: 'rejected', brand: { status: 'failed', feedback: ['TAX_ID'] } });
    expect(said?.['notFiled']).toBeUndefined();
    expect((await on.store.review(lost.ref))?.resources['brand']).toBe(made);
  }, 120_000);

  it('a brand that never reached The Campaign Registry is filed anew', async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-anew' });
    on.stand.brands.set(filed.ref, { status: 'FAILED', tcr_id: null, brand_type: 'STANDARD' });
    const again = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ resubmits: filed.ref }), { account: on.account, id: 'ask-anew-2' });
    expect(again.status).toBe('pending');
    expect(again.ref).not.toBe(filed.ref);
    expect(on.stand.posted(/^\/v1\/a2p\/BrandRegistrations$/)).toHaveLength(2);
  }, 120_000);
});

describe('what is asked about a registered brand', () => {
  it('Authentication+ again is one POST to 2fa per ask; a vetting, an appeal and a deletion go to our team and are followed until Twilio does them', async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ type: 'low-volume', stock: { exchange: 'NASDAQ', ticker: 'BYSD' } }), { account: on.account, id: 'ask-asks' });
    on.stand.brands.set(filed.ref, { status: 'APPROVED', identity_status: 'UNVERIFIED', errors: [{ error_code: 21738, description: 'The Authentication+ email expired before it was verified.' }], brand_type: 'STANDARD' });
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, filed.ref)).toMatchObject({ brand: { authentication: 'expired' } });
    await on.twilio.carrier.brand(filed.ref, { kind: 'retry-authentication', email: CONTACT.email }, { account: on.account, ask: 'operation:auth-1' });
    await on.twilio.carrier.brand(filed.ref, { kind: 'retry-authentication', email: CONTACT.email }, { account: on.account, ask: 'operation:auth-1' });
    expect(on.stand.posted(/\/2fa$/)).toHaveLength(1);
    on.stand.brands.set(filed.ref, { status: 'APPROVED', identity_status: 'VERIFIED', brand_type: 'STANDARD' });
    const before = on.stand.posts.filter((p) => p.method === 'POST').length;
    expect(await on.twilio.carrier.brand(filed.ref, { kind: 'vet' }, { account: on.account, ask: 'operation:vet-1' })).toEqual({ ok: true, facts: null, byHand: true });
    await on.twilio.carrier.brand(filed.ref, { kind: 'vet' }, { account: on.account, ask: 'operation:vet-1' });
    expect(on.stand.posts.filter((p) => p.method === 'POST').length).toBe(before);
    expect(Object.keys((await on.store.review(filed.ref))?.resources ?? {}).filter((k) => k.startsWith('ask:vet:'))).toEqual(['ask:vet:operation:vet-1']);
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, filed.ref)).toMatchObject({ outcome: 'pending', brand: { vetting: 'pending' } });
    on.stand.vettings.set(filed.ref, 'SUCCESS');
    on.stand.brands.set(filed.ref, { status: 'APPROVED', identity_status: 'VETTED_VERIFIED', brand_score: 81, brand_type: 'STANDARD' });
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, filed.ref)).toMatchObject({ outcome: 'approved', brand: { vetting: 'vetted', score: 81, authentication: 'verified' } });
    const appeal = await on.twilio.carrier.brand(filed.ref, { kind: 'appeal', category: 'score', explanation: 'The score does not reflect the business’s ten years of trading.' }, { account: on.account, ask: 'operation:appeal-1' });
    expect(appeal).toEqual({ ok: true, facts: null, byHand: true });
    expect((await on.store.review(filed.ref))?.resources['ask:appeal:operation:appeal-1'], 'the appeal kept with what it says').toContain('ten years of trading');
    await on.twilio.carrier.brand(filed.ref, { kind: 'delete' }, { account: on.account, ask: 'operation:delete-1' });
    on.stand.brands.delete(filed.ref);
    await on.twilio.sweepReviews();
    expect(lastFacts(on.reported, filed.ref)).toMatchObject({ brand: { status: 'deleted' } });
  }, 180_000);

  it('a brand of another account is not asked about', async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-other' });
    expect(await on.twilio.carrier.brand(filed.ref, { kind: 'resend-code' }, { account: sid('AC') })).toMatchObject({ ok: false });
    expect(on.stand.posted(/\/SmsOtp$/)).toHaveLength(0);
  }, 120_000);
});


describe("Trust Hub's own values for what a brand is", () => {
  it("regression: a sole proprietor's vertical is one of Trust Hub's (PROFESSIONAL, not PROFESSIONAL_SERVICES) or left out; a government body and a non-profit are filed as such", async () => {
    const on = adapterOn();
    await on.twilio.carrier.submit('a2p-brand', 'Pat Lee', details({ type: 'sole-proprietor', taxId: null, industry: 'professional-services' }), { account: on.account, id: 'ask-sole-vertical' });
    await on.twilio.carrier.submit('a2p-brand', 'Pat Lee Two', details({ type: 'sole-proprietor', taxId: null, legalName: 'Pat Lee Two', industry: 'construction' }), { account: on.account, id: 'ask-sole-none' });
    const sole = [...on.stand.endUsers.values()].filter((e) => e.type === 'sole_proprietor_information').map((e) => e.attributes['vertical'] ?? null);
    expect(sole).toEqual(['PROFESSIONAL', null]);
    await on.twilio.carrier.submit('a2p-brand', 'City of Bayside', details({ legalName: 'City of Bayside', entityType: 'government', industry: 'professional-services' }), { account: on.account, id: 'ask-government' });
    await on.twilio.carrier.submit('a2p-brand', 'Bayside Food Bank', details({ legalName: 'Bayside Food Bank', entityType: 'non-profit', industry: 'healthcare' }), { account: on.account, id: 'ask-nonprofit' });
    const business = (name: string) => [...on.stand.endUsers.values()].find((e) => e.type === 'customer_profile_business_information' && e.attributes['business_name'] === name)?.attributes;
    const profile = (name: string) => [...on.stand.endUsers.values()].filter((e) => e.type === 'us_a2p_messaging_profile_information').at(name === 'City of Bayside' ? -2 : -1)?.attributes;
    expect(business('City of Bayside')).toMatchObject({ business_type: 'Non-profit Corporation', business_industry: 'GOVERNMENT' });
    expect(profile('City of Bayside')).toMatchObject({ company_type: 'government' });
    expect(business('Bayside Food Bank')).toMatchObject({ business_type: 'Non-profit Corporation', business_industry: 'NOT_FOR_PROFIT' });
    expect(profile('Bayside Food Bank')).toMatchObject({ company_type: 'non-profit' });
  }, 120_000);

  it('regression: a mock brand is answered as one, so nothing is charged for it', async () => {
    const mock = adapterOn({ mockBrands: true });
    expect(await mock.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: mock.account, id: 'ask-mock-answer' })).toMatchObject({ status: 'pending', mock: true });
    expect(await mock.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: mock.account, id: 'ask-mock-answer' }), 'asked again').toMatchObject({ mock: true });
    const real = adapterOn();
    expect((await real.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: real.account, id: 'ask-real-answer' })).mock).toBeUndefined();
  }, 120_000);
});

describe('each paid ask taken before Twilio is asked', () => {
  it('regression: the same Authentication+ retry asked twice at once posts to 2fa once', async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ stock: { exchange: 'NASDAQ', ticker: 'BYSD' } }), { account: on.account, id: 'ask-at-once' });
    const ask = { kind: 'retry-authentication' as const, email: CONTACT.email };
    await Promise.all([on.twilio.carrier.brand(filed.ref, ask, { account: on.account, ask: 'operation:auth-race' }), on.twilio.carrier.brand(filed.ref, ask, { account: on.account, ask: 'operation:auth-race' })]);
    expect(on.stand.posted(/\/2fa$/)).toHaveLength(1);
  }, 120_000);

  it("regression: Authentication+ again first gives the A2P profile the contact's email as the brand has it, keeping its other attributes", async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ stock: { exchange: 'NASDAQ', ticker: 'BYSD' } }), { account: on.account, id: 'ask-new-email' });
    await on.twilio.carrier.brand(filed.ref, { kind: 'retry-authentication', email: 'ir@baysidedental.example' }, { account: on.account, ask: 'operation:auth-email' });
    const profile = [...on.stand.endUsers.entries()].find(([, e]) => e.type === 'us_a2p_messaging_profile_information');
    expect(profile?.[1].attributes).toEqual({ company_type: 'public', stock_exchange: 'NASDAQ', stock_ticker: 'BYSD', brand_contact_email: 'ir@baysidedental.example' });
    const order = on.stand.posts.filter((p) => p.method === 'POST').map((p) => p.path);
    expect(order.indexOf(`/v1/EndUsers/${profile?.[0] ?? ''}`), 'the email is changed before Twilio sends it again').toBeLessThan(order.findIndex((p) => p.endsWith('/2fa')));
    expect(order.indexOf(`/v1/EndUsers/${profile?.[0] ?? ''}`)).toBeGreaterThan(-1);
  }, 120_000);

  it('regression: a resubmission Twilio took whose record was lost is never filed as a new brand', async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-crash' });
    on.stand.brands.set(filed.ref, { status: 'FAILED', tcr_id: 'BTCR55', brand_type: 'STANDARD' });
    await on.twilio.sweepReviews();
    on.stand.brands.set(filed.ref, { status: 'PENDING', tcr_id: 'BTCR55', brand_type: 'STANDARD' });
    const again = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ resubmits: filed.ref }), { account: on.account, id: 'ask-crash-2' });
    expect(again).toMatchObject({ ref: filed.ref, status: 'pending' });
    expect(on.stand.posted(/^\/v1\/a2p\/BrandRegistrations$/), 'no second brand').toHaveLength(1);
    expect((await on.store.review(filed.ref))?.status, 'followed again').toBe('pending');
  }, 120_000);

  it("regression: an older brand's address is corrected through the address document its customer profile holds", async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-old-address' });
    const kept = await on.store.review(filed.ref);
    const document = kept?.resources['addressDocument'] ?? '';
    await h.pools.migrator.query("UPDATE twilio.reviews SET resources = resources - 'addressDocument' WHERE ref = $1", [filed.ref]);
    on.stand.brands.set(filed.ref, { status: 'FAILED', tcr_id: 'BTCR56', brand_type: 'STANDARD' });
    await on.twilio.sweepReviews();
    const before = on.stand.documents.get(document)?.attributes['address_sids'];
    await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details({ address: { ...US, lines: ['2 Main Street'] }, resubmits: filed.ref }), { account: on.account, id: 'ask-old-address-2' });
    const after = on.stand.documents.get(document)?.attributes['address_sids'];
    expect(after, 'the profile names the corrected address').not.toEqual(before);
    expect(on.stand.posted(new RegExp(`^/v1/SupportingDocuments/${document}$`))).toHaveLength(1);
  }, 120_000);
});

describe('a report the phone module cannot place yet', () => {
  it('regression: answered 404 (its record not committed yet), it is told again rather than taken as delivered', async () => {
    const on = adapterOn();
    const filed = await on.twilio.carrier.submit('a2p-brand', 'Bayside Dental', details(), { account: on.account, id: 'ask-404' });
    on.stand.brands.set(filed.ref, { status: 'APPROVED', identity_status: 'VERIFIED', tcr_id: 'BTCR404', brand_type: 'STANDARD' });
    on.answers.push(404);
    await on.twilio.sweepReviews();
    expect(on.reported.filter((r) => r.data['carrierId'] === filed.ref)).toHaveLength(1);
    expect((await on.store.review(filed.ref))?.reported, 'not delivered').toBe(false);
    await on.twilio.sweepReviews();
    expect(on.reported.filter((r) => r.data['carrierId'] === filed.ref && r.data['outcome'] === 'approved')).toHaveLength(2);
    expect((await on.store.review(filed.ref))?.reported).toBe(true);
  }, 120_000);
});
