// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { RelayRefusal, defineSeam, type RelayConnector } from '@mados/relay';
import { monthPrice } from './prices.ts';
import type { Ability, NumberType } from './schemas.ts';

export interface OfferedNumber {
  number: string;
  country: string;
  type: NumberType;
  abilities: Ability[];
  region: string | null;
  locality?: string | null;
  monthlyPriceMicros: number;
}

export interface NumberQuery {
  country: string;
  areaCode?: string;
  locality?: string;
  contains?: string;
  type?: NumberType;
  abilities?: Ability[];
  limit: number;
}

export type ReviewKind = 'regulatory-bundle' | 'a2p-brand' | 'a2p-campaign' | 'toll-free' | 'port' | 'display-name' | 'emergency-address' | 'caller-id';

export interface ReviewAnswer {
  ref: string;
  status: 'pending' | 'approved' | 'rejected';
  reason: string | null;
  field: string | null;
  unknown?: true;
  mock?: true;
  inPlace?: true;
}

export interface ReviewProblem {
  errorCode: string | null;
  description: string;
  fields: string[];
}

export interface CampaignLimit {
  carrier: string;
  perSecond: number | null;
  perMinute: number | null;
  perDay: number | null;
  tier: string | null;
  shared: boolean;
}

export interface CallLegRequest {
  to: string;
  kind: 'original' | 'transfer' | 'participant' | 'forward';
}

export type NotDone = {
  ok: false;
  reason: string;
  unknown?: true;
  retryable?: boolean;
  credentialsRefused?: true;
  moved?: true;
};

export type CarrierResult = { ok: true; ref: string } | NotDone;

export interface SoftphoneKey {
  id: string;
  secret?: string;
}

export type CallControl =
  | { kind: 'leg'; leg: CallLegRequest }
  | { kind: 'connect'; to: string }
  | { kind: 'leave'; to: string }
  | { kind: 'mute' | 'hold'; on: boolean }
  | { kind: 'digits'; digits: string }
  | { kind: 'stop-recording'; transcript?: boolean }
  | { kind: 'hangup' }
  | { kind: 'redirect'; instructions: string; eventId?: string }
  | { kind: 'tone'; tone: 'warning' }
  | { kind: 'bridge'; ref: string; notice: boolean };

export interface BundleField {
  key: string;
  label: string;
  description: string;
  required: boolean;
  choices?: string[];
  pattern?: string;
}

export interface BundleDocument {
  key: string;
  label: string;
  description: string;
  accepted: {
    type: string;
    label: string;
    file: boolean;
    fields: string[];
  }[];
}

export interface BundleRequirements {
  fields: BundleField[];
  documents: BundleDocument[];
  nameField: string | null;
  addressIn: string | null;
  answered?: Readonly<Record<string, string>>;
}

export type CarrierGroup = 'standard' | 'light';

export interface BrandFacts {
  status: 'pending' | 'in-review' | 'approved' | 'failed' | 'suspended' | 'deletion-pending' | 'deleted' | 'deletion-failed';
  identity?: 'self-declared' | 'unverified' | 'verified' | 'vetted-verified' | null | undefined;
  score?: number | null | undefined;
  registryId?: string | null | undefined;
  russell3000?: boolean | null | undefined;
  feedback?: string[] | undefined;
  reason?: string | null | undefined;
  errors?: { errorCode: string | null; description: string }[] | undefined;
  vetting?: 'pending' | 'vetted' | 'failed' | null | undefined;
  authentication?: 'pending' | 'verified' | 'expired' | 'failed' | null | undefined;
  confirmation?: 'sent' | 'confirmed' | null | undefined;
  at?: string | null | undefined;
}

export type BrandAsk =
  | { kind: 'resend-code' }
  | { kind: 'vet' }
  | { kind: 'retry-authentication'; email: string }
  | { kind: 'appeal'; category: string; explanation: string }
  | { kind: 'delete' };

export type BrandAnswer = { ok: true; facts: BrandFacts | null; byHand?: true } | NotDone;

export interface Carrier {
  readonly provider: string;
  readonly soleProprietorConfirms?: 'code' | 'reply';
  openAccount(subAccountId: string, options?: { group?: CarrierGroup; beside?: string }): Promise<{ account: string; secret: string; softphoneKey?: SoftphoneKey }>;
  search(query: NumberQuery): Promise<OfferedNumber[] | { ok: false; reason: string }>;
  offered(number: string): Promise<OfferedNumber | null>;
  buy(number: string, options: { account: string; bundleRef: string | null; ask?: string }): Promise<CarrierResult>;
  release(ref: string): Promise<void>;
  restore(ref: string, options?: { bundleRef: string | null }): Promise<boolean>;
  move(ref: string, account: string): Promise<CarrierResult>;
  emergencyAddress(ref: string, address: unknown): Promise<{ ok: true } | { ok: false; reason: string }>;
  submit(kind: ReviewKind, subject: string, details: Record<string, unknown>, options?: { account?: string; id?: string }): Promise<ReviewAnswer>;
  joinCampaign?(numberRef: string, campaignRef: string): Promise<{ ok: true; registered?: boolean } | { ok: false; reason: string }>;
  useCases?(brandRef: string, options: { account: string }): Promise<{ useCase: string; postApproval: boolean }[] | null>;
  withdraw?(kind: ReviewKind, ref: string, options: { account: string }): Promise<{ ok: true } | NotDone>;
  requirements(query: { country: string; numberType: NumberType }): Promise<BundleRequirements | null>;
  confirm(kind: ReviewKind, ref: string, code: string): Promise<boolean>;
  brand(ref: string, ask: BrandAsk, options: { account: string; ask?: string }): Promise<BrandAnswer>;
  lookup(phone: string): Promise<{ lineType: 'mobile' | 'landline' | 'voip' | 'unknown' | 'invalid'; carrier: string | null }>;
  call(call: {
    from: string;
    to: string;
    callerName: string | null;
    emergency: boolean;
    emergencyAddress: unknown;
    ringUser: string | null;
    record: boolean;
    notice: boolean;
    transcribe?: boolean;
    channel?: 'call' | 'whatsapp';
    detectMachine?: boolean;
    detectMachineLater?: boolean;
    account?: string;
    ownNumber?: { accountId: string; subAccountId: string; numberId: string };
    via?: string;
    ask?: string;
    callId?: string;
    room?: { address: string; ringSeconds: number };
  }): Promise<CarrierResult>;
  whatsAppNumber(number: string, account: string): Promise<CarrierResult>;
  whatsAppCallPermission(user: string, business: string): Promise<boolean>;
  requestWhatsAppCallPermission(user: string, business: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  control(ref: string, change: CallControl): Promise<{ ok: true } | NotDone>;
  drop(drop: { from: string; to: string; script: string; ask?: string }): Promise<CarrierResult>;
  verificationCall(phone: string, options?: { account?: string; ask?: string }): Promise<{ ref: string; code: string; flow?: 'spoken' | 'keypad' }>;
  portOutPin(ref: string): Promise<string | { ok: false; reason: string }>;
  softphoneToken?(account: string, userId: string, key: SoftphoneKey): Promise<{ token: string; identity: string; expiresAt: string }>;
  callCountries?(account: string, countries: readonly string[]): Promise<{ ok: true } | { ok: false; reason: string }>;
  senderName?(account: string, name: string | null, options: { ref: string }): Promise<CarrierResult>;
}

export const CARRIER_SEAM = defineSeam<Carrier>(
  'phone.carrier',
  [
    'openAccount',
    'search',
    'offered',
    'buy',
    'release',
    'restore',
    'move',
    'emergencyAddress',
    'submit',
    'requirements',
    'joinCampaign',
    'useCases',
    'withdraw',
    'confirm',
    'brand',
    'lookup',
    'call',
    'whatsAppNumber',
    'whatsAppCallPermission',
    'requestWhatsAppCallPermission',
    'control',
    'drop',
    'verificationCall',
    'portOutPin',
    'softphoneToken',
    'callCountries',
    'senderName',
  ],
  {
    open(_method, answer) {
      if (!answer.ok) return true;
      const value = answer.value as { ok?: unknown; status?: unknown } | null;
      return value?.ok === false || value?.status === 'rejected';
    },
  },
);

export const CALL_FALLBACK_ANSWER = { data: { instructions: '<Say>We cannot take your call right now. Please try again later.</Say><Hangup/>' } } as const;

const REFUSING = ['buy', 'move', 'emergencyAddress', 'joinCampaign', 'withdraw', 'brand', 'call', 'whatsAppNumber', 'requestWhatsAppCallPermission', 'control', 'drop', 'portOutPin', 'callCountries', 'senderName'] as const;

const OPTIONAL = ['joinCampaign', 'useCases', 'withdraw', 'softphoneToken', 'callCountries', 'senderName'] as const;

export interface RelayCarrierOptions {
  provider?: string;
  optional?: readonly (typeof OPTIONAL)[number][];
  soleProprietorConfirms?: 'code' | 'reply';
}

export function relayCarrier(connector: RelayConnector, options: RelayCarrierOptions = {}): Carrier {
  const asked = (value: unknown): string | undefined => {
    const ask = (value as { ask?: unknown } | undefined)?.ask;
    return typeof ask === 'string' ? ask : undefined;
  };
  const keyed = (method: string, ...parts: (string | undefined)[]): string | undefined => (parts.includes(undefined) ? undefined : `${CARRIER_SEAM.name}:${method}:${parts.join(':')}`);
  const relayed = connector.seam(CARRIER_SEAM, {
    fixed: { provider: options.provider ?? 'twilio', soleProprietorConfirms: options.soleProprietorConfirms ?? (options.provider === undefined ? 'reply' : 'code') },
    key(method, args) {
      switch (method) {
        case 'buy':
          return keyed(method, asked(args[1]), String(args[0]));
        case 'call':
        case 'drop': {
          const { from, to } = args[0] as { from: string; to: string };
          return keyed(method, asked(args[0]), from, to);
        }
        case 'verificationCall':
          return keyed(method, asked(args[1]), String(args[0]));
        case 'brand':
          return keyed(method, asked(args[2]), String(args[0]), (args[1] as BrandAsk | undefined)?.kind);
        case 'submit': {
          const id = (args[3] as { id?: string } | undefined)?.id;
          return keyed(method, String(args[0]), id, createHash('sha256').update(JSON.stringify([args[1], args[2]])).digest('hex').slice(0, 24));
        }
        default:
          return undefined;
      }
    },
    subAccount: (method, args) => (method === 'openAccount' ? String(args[0]) : undefined),
  });
  const carrier: Record<string, unknown> = { ...relayed };
  for (const method of REFUSING) {
    const ask = (...args: unknown[]) => (relayed[method] as (...given: unknown[]) => Promise<unknown>)(...args);
    carrier[method] = (...args: unknown[]) =>
      ask(...args).catch((error: unknown) => {
        if (error instanceof RelayRefusal) return { ok: false as const, reason: error.message };
        throw error;
      });
  }
  for (const method of OPTIONAL) if (options.optional && !options.optional.includes(method)) delete carrier[method];
  return carrier as unknown as Carrier;
}

const COUNTRIES: readonly [string, string][] = [
  ['353', 'IE'],
  ['351', 'PT'],
  ['358', 'FI'],
  ['420', 'CZ'],
  ['971', 'AE'],
  ['972', 'IL'],
  ['20', 'EG'],
  ['27', 'ZA'],
  ['30', 'GR'],
  ['31', 'NL'],
  ['32', 'BE'],
  ['33', 'FR'],
  ['34', 'ES'],
  ['36', 'HU'],
  ['39', 'IT'],
  ['40', 'RO'],
  ['41', 'CH'],
  ['43', 'AT'],
  ['44', 'GB'],
  ['45', 'DK'],
  ['46', 'SE'],
  ['47', 'NO'],
  ['48', 'PL'],
  ['49', 'DE'],
  ['51', 'PE'],
  ['52', 'MX'],
  ['54', 'AR'],
  ['55', 'BR'],
  ['56', 'CL'],
  ['57', 'CO'],
  ['60', 'MY'],
  ['61', 'AU'],
  ['62', 'ID'],
  ['63', 'PH'],
  ['64', 'NZ'],
  ['65', 'SG'],
  ['66', 'TH'],
  ['81', 'JP'],
  ['82', 'KR'],
  ['84', 'VN'],
  ['86', 'CN'],
  ['90', 'TR'],
  ['91', 'IN'],
  ['1', 'US'],
  ['7', 'KZ'],
];



export function countryOf(number: string): string | null {
  const digits = number.replace(/^\+/, '');
  for (const [code, country] of COUNTRIES) if (digits.startsWith(code)) return country;
  return null;
}

const TOLL_FREE = /^\+18(00|33|44|55|66|77|88)/;

export function numberTypeOf(number: string): NumberType {
  return TOLL_FREE.test(number) ? 'toll-free' : countryOf(number) !== 'US' && /^\+447/.test(number) ? 'mobile' : 'local';
}

const SIMULATED_DOCUMENTS: Readonly<Record<string, { label: string; description: string }>> = {
  'proof-of-address': { label: 'Proof of address', description: 'A utility bill or bank statement for the business address from the last 3 months.' },
  'business-registration': { label: 'Business registration', description: "The business's registration certificate or an extract from the business register." },
};
const SIMULATED_RULES: Readonly<Record<string, readonly string[]>> = { GB: ['proof-of-address'], DE: ['proof-of-address', 'business-registration'], FR: ['proof-of-address'], AU: ['proof-of-address'] };

export function simulatedRequirements(country: string): BundleRequirements | null {
  const kinds = SIMULATED_RULES[country];
  if (kinds === undefined) return null;
  return {
    fields: [],
    documents: kinds.map((kind) => {
      const doc = SIMULATED_DOCUMENTS[kind] ?? { label: kind, description: '' };
      return { key: kind, label: doc.label, description: doc.description, accepted: [{ type: kind, label: doc.label, file: true, fields: ['address_sids'] }] };
    }),
    nameField: null,
    addressIn: country,
  };
}

export interface SimulatedCarrierOptions {
  reviews?: 'approve' | 'pending';
  unavailable?: readonly string[];
}

export function simulatedCarrier(options: SimulatedCarrierOptions = {}): Carrier {
  const unavailable = new Set(options.unavailable ?? []);
  const codes = new Map<string, string>();
  const verifications = new Map<string, string>();
  const ref = (prefix: string) => `${prefix}_${randomBytes(8).toString('hex')}`;
  const sold = new Map<string, { number: string; account: string }>();
  const holding = new Map<string, string>();
  const senderNames = new Map<string, { name: string; ref: string }>();
  const offered = (number: string): OfferedNumber | null => {
    if (!/^\+[1-9]\d{6,14}$/.test(number) || unavailable.has(number)) return null;
    const country = countryOf(number);
    if (country === null) return null;
    const type = numberTypeOf(number);
    const abilities: Ability[] = type === 'toll-free' ? ['sms', 'voice'] : ['sms', 'mms', 'voice'];
    return { number, country, type, abilities, region: null, monthlyPriceMicros: monthPrice(type) };
  };
  return {
    provider: 'simulated',
    openAccount: (subAccountId) => Promise.resolve({ account: `AC_${subAccountId.replace(/-/g, '')}`, secret: randomBytes(24).toString('hex') }),
    search(query) {
      const out: OfferedNumber[] = [];
      const code = COUNTRIES.find(([, country]) => country === query.country)?.[0];
      if (code === undefined || query.locality !== undefined) return Promise.resolve(out);
      const area = query.type === 'toll-free' ? '833' : (query.areaCode ?? (code === '1' ? '202' : '20'));
      for (let n = 0; out.length < query.limit && n < 9000; n++) {
        const tail = String(123 + n).padStart(4, '0');
        const number = code === '1' ? `+1${area}555${tail}` : `+${code}${area}7123${tail}`;
        const found = offered(number);
        if (!found) continue;
        if (query.contains !== undefined && !number.includes(query.contains.replace(/\D/g, ''))) continue;
        if (query.type !== undefined && found.type !== query.type) continue;
        if (query.abilities?.some((a) => !found.abilities.includes(a))) continue;
        out.push(found);
      }
      return Promise.resolve(out);
    },
    offered: (number) => Promise.resolve(offered(number)),
    buy(number, { account }) {
      const held = holding.get(number);
      if (held !== undefined) return Promise.resolve(sold.get(held)?.account === account ? { ok: true as const, ref: held } : { ok: false as const, reason: 'The carrier has already sold this number.' });
      if (!offered(number)) return Promise.resolve({ ok: false as const, reason: 'The carrier does not offer this number.' });
      const id = ref('PN');
      sold.set(id, { number, account });
      holding.set(number, id);
      return Promise.resolve({ ok: true as const, ref: id });
    },
    release(id) {
      const found = sold.get(id);
      if (found && holding.get(found.number) === id) holding.delete(found.number);
      return Promise.resolve();
    },
    restore(id) {
      const found = sold.get(id);
      if (!found) return Promise.resolve(true);
      const held = holding.get(found.number);
      if (held !== undefined && held !== id) return Promise.resolve(false);
      holding.set(found.number, id);
      return Promise.resolve(true);
    },
    move(id, account) {
      const found = sold.get(id);
      if (found) found.account = account;
      return Promise.resolve({ ok: true as const, ref: id });
    },
    emergencyAddress: () => Promise.resolve({ ok: true as const }),
    withdraw: () => Promise.resolve({ ok: true as const }),
    submit(kind) {
      const id = ref(kind.replace(/[^a-z]/g, '').slice(0, 6).toUpperCase());
      if (kind === 'a2p-brand') codes.set(id, String(randomInt(100000, 999999)));
      const status = options.reviews === 'pending' || kind === 'port' ? 'pending' : 'approved';
      return Promise.resolve({ ref: id, status, reason: null, field: null });
    },
    requirements: ({ country }) => Promise.resolve(simulatedRequirements(country)),
    confirm: (_kind, id, code) => Promise.resolve(codes.get(id) === code || options.reviews !== 'pending'),
    brand(id, ask) {
      const pending = options.reviews === 'pending';
      switch (ask.kind) {
        case 'resend-code':
          codes.set(id, String(randomInt(100000, 999999)));
          return Promise.resolve({ ok: true as const, facts: { status: 'pending' as const, confirmation: 'sent' as const } });
        case 'vet':
          return Promise.resolve({ ok: true as const, facts: pending ? { status: 'approved' as const, vetting: 'pending' as const } : { status: 'approved' as const, vetting: 'vetted' as const, score: 75, identity: 'vetted-verified' as const } });
        case 'retry-authentication':
          return Promise.resolve({ ok: true as const, facts: { status: pending ? ('in-review' as const) : ('approved' as const), authentication: pending ? ('pending' as const) : ('verified' as const) } });
        case 'appeal':
          return Promise.resolve({ ok: true as const, facts: null });
        case 'delete':
          return Promise.resolve({ ok: true as const, facts: { status: 'deleted' as const } });
      }
    },
    lookup: (phone) => Promise.resolve({ lineType: /^\+[1-9]\d{6,14}$/.test(phone) ? 'mobile' : 'invalid', carrier: 'Simulated Mobile' }),
    call: () => Promise.resolve({ ok: true as const, ref: ref('CA') }),
    whatsAppNumber: () => Promise.resolve({ ok: true as const, ref: ref('WA') }),
    whatsAppCallPermission: () => Promise.resolve(true),
    requestWhatsAppCallPermission: () => Promise.resolve({ ok: true as const }),
    control: () => Promise.resolve({ ok: true as const }),
    drop: () => Promise.resolve({ ok: true as const, ref: ref('DR') }),
    verificationCall(phone) {
      const code = String(randomInt(100000, 999999));
      const id = ref('VN');
      verifications.set(id, phone);
      return Promise.resolve({ ref: id, code });
    },
    portOutPin: (ref) => Promise.resolve(String(1000 + (parseInt(createHash('sha256').update(ref).digest('hex').slice(0, 8), 16) % 9000))),
    senderName(account, name) {
      if (name === null) {
        senderNames.delete(account);
        return Promise.resolve({ ok: true as const, ref: '' });
      }
      const held = senderNames.get(account);
      if (held?.name === name) return Promise.resolve({ ok: true as const, ref: held.ref });
      const made = { name, ref: ref('AI') };
      senderNames.set(account, made);
      return Promise.resolve({ ok: true as const, ref: made.ref });
    },
  };
}
