// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const REVIEWED = '2026-11-29';

export const FEE_SOURCES = {
  smsUs: 'https://www.twilio.com/en-us/sms/pricing/us',
  smsCa: 'https://www.twilio.com/en-us/sms/pricing/ca',
  voiceUs: 'https://www.twilio.com/en-us/voice/pricing/us',
  conference: 'https://www.twilio.com/en-us/voice/conference/pricing',
  failedText: 'https://www.twilio.com/en-us/changelog/twilio-will-bill-for-failed-messages-starting-september-30--2024',
  a2p: 'https://support.twilio.com/hc/en-us/articles/1260803965530',
  lookup: 'https://www.twilio.com/en-us/user-authentication-identity/pricing/lookup',
} as const;

export type FeeSource = keyof typeof FEE_SOURCES;
export type Sender = 'local' | 'tollfree';
export type Direction = 'out' | 'in';

export type CarrierFee = {
  kind: 'carrier-fee';
  product: 'sms' | 'mms';
  country: string;
  sender: Sender;
  direction: Direction;
  network: { name: string; match: RegExp } | 'other';
  amount: number;
  from: string;
  until?: string;
  source: FeeSource;
};

export type MmsBase = { kind: 'mms-base'; country: string; sender: Sender; direction: Direction; amount: number; from: string; until?: string; source: FeeSource };

export type NoTextFees = { kind: 'no-text-fees'; country: string; from: string; until?: string; url: string };

export type OwnFee = { kind: 'fee'; item: string; margin: 'usage' | 'fees'; unit: string; label: string; amount: number; from: string; until?: string; source: FeeSource };

export type FeeEntry = CarrierFee | MmsBase | NoTextFees | OwnFee;

const usd = (dollars: number): number => Math.round(dollars * 1_000_000);

const ATT = { name: 'AT&T', match: /\bat&t\b|\bat\s*&\s*t\b|cingular/i };
const TMOBILE = { name: 'T-Mobile', match: /t-?mobile|sprint|metropcs|metro by/i };
const VERIZON = { name: 'Verizon', match: /verizon/i };
const USCELLULAR = { name: 'US Cellular', match: /u\.?\s?s\.?\s?cellular/i };
const BELL = { name: 'Bell & Virgin', match: /\bbell\b|virgin/i };
const FREEDOM = { name: 'Freedom Mobile', match: /freedom/i };
const ROGERS = { name: 'Rogers & Fido', match: /rogers|fido/i };
const TELUS = { name: 'Telus', match: /telus|koodo/i };
const VIDEOTRON = { name: 'Videotron', match: /vid[eé]otron/i };

function carrierFees(country: string, sender: Sender, network: CarrierFee['network'], fees: [number | null, number | null, number | null, number | null], source: FeeSource, from: string): CarrierFee[] {
  const [smsOut, smsIn, mmsOut, mmsIn] = fees;
  const out: CarrierFee[] = [];
  const add = (product: 'sms' | 'mms', direction: Direction, amount: number | null) => {
    out.push({ kind: 'carrier-fee', product, country, sender, direction, network, amount: amount === null ? 0 : usd(amount), from, source });
  };
  add('sms', 'out', smsOut);
  add('sms', 'in', smsIn);
  add('mms', 'out', mmsOut);
  add('mms', 'in', mmsIn);
  return out;
}

const US_FEES: FeeEntry[] = [
  ...carrierFees('US', 'local', ATT, [0.0035, 0.0035, 0.009, 0.009], 'smsUs', REVIEWED),
  ...carrierFees('US', 'local', TMOBILE, [0.0045, 0.0025, 0.01, 0.01], 'smsUs', REVIEWED),
  ...carrierFees('US', 'local', VERIZON, [0.005, null, 0.007, null], 'smsUs', REVIEWED),
  ...carrierFees('US', 'local', USCELLULAR, [0.005, 0.0025, 0.01, 0.01], 'smsUs', REVIEWED),
  ...carrierFees('US', 'local', 'other', [0.0042, null, 0.01, null], 'smsUs', REVIEWED),
  ...carrierFees('US', 'tollfree', ATT, [0.0035, 0.0035, 0.009, 0.009], 'smsUs', REVIEWED),
  ...carrierFees('US', 'tollfree', TMOBILE, [0.0045, 0.0025, 0.01, 0.01], 'smsUs', REVIEWED),
  ...carrierFees('US', 'tollfree', VERIZON, [0.005, null, 0.007, null], 'smsUs', REVIEWED),
  ...carrierFees('US', 'tollfree', USCELLULAR, [0.0045, 0.0025, 0.01, 0.01], 'smsUs', REVIEWED),
  ...carrierFees('US', 'tollfree', 'other', [0.0042, null, 0.01, null], 'smsUs', REVIEWED),
  { kind: 'mms-base', country: 'US', sender: 'local', direction: 'out', amount: usd(0.022), from: REVIEWED, source: 'smsUs' },
  { kind: 'mms-base', country: 'US', sender: 'local', direction: 'in', amount: usd(0.0165), from: REVIEWED, source: 'smsUs' },
  { kind: 'mms-base', country: 'US', sender: 'tollfree', direction: 'out', amount: usd(0.022), from: REVIEWED, source: 'smsUs' },
  { kind: 'mms-base', country: 'US', sender: 'tollfree', direction: 'in', amount: usd(0.02), from: REVIEWED, source: 'smsUs' },
];

const CA_FEES: FeeEntry[] = (['local', 'tollfree'] as const).flatMap((sender): FeeEntry[] => [
  ...carrierFees('CA', sender, BELL, [0.0087, null, 0.0323, null], 'smsCa', REVIEWED),
  ...carrierFees('CA', sender, FREEDOM, [0.0067, null, 0.0089, null], 'smsCa', REVIEWED),
  ...carrierFees('CA', sender, ROGERS, [0.0084, null, 0.017, null], 'smsCa', REVIEWED),
  ...carrierFees('CA', sender, TELUS, [0.0073, null, 0.0146, null], 'smsCa', REVIEWED),
  ...carrierFees('CA', sender, VIDEOTRON, [0.0067, null, 0.0089, null], 'smsCa', REVIEWED),
  ...carrierFees('CA', sender, 'other', [0.0064, null, 0.0079, null], 'smsCa', REVIEWED),
  { kind: 'mms-base', country: 'CA', sender, direction: 'out', amount: usd(0.022), from: REVIEWED, source: 'smsCa' },
  { kind: 'mms-base', country: 'CA', sender, direction: 'in', amount: sender === 'local' ? usd(0.0165) : usd(0.02), from: REVIEWED, source: 'smsCa' },
]);

export const NO_TEXT_FEE_COUNTRIES: readonly string[] = [
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GB', 'GE', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
];
const NO_TEXT_FEES: FeeEntry[] = NO_TEXT_FEE_COUNTRIES.map((country) => ({ kind: 'no-text-fees', country, from: REVIEWED, url: `https://www.twilio.com/en-us/sms/pricing/${country.toLowerCase()}` }));

const A2P_FROM = '2025-08-01';
const a2p = (item: string, dollars: number, label: string): OwnFee => ({ kind: 'fee', item, margin: 'fees', unit: 'fee', label, amount: usd(dollars), from: A2P_FROM, source: 'a2p' });
const A2P_FEES: FeeEntry[] = [
  a2p('a2p.brand.standard', 46, "A standard brand's registration and its secondary vetting"),
  a2p('a2p.brand.low-volume', 4.5, "A low-volume standard brand's registration"),
  a2p('a2p.brand.sole-proprietor', 4.5, "A sole proprietor brand's registration"),
  a2p('a2p.brand.vetting', 41.5, "A brand's secondary vetting"),
  a2p('a2p.brand.appeal', 11, "A brand's vetting appeal"),
  a2p('a2p.brand.authentication-retry', 12.5, "A public company brand's Authentication+ retry"),
  a2p('a2p.campaign', 15, "A campaign's vetting, at each submission"),
  { ...a2p('a2p.campaign.month.standard', 10, "A standard campaign's month"), unit: 'month' },
  { ...a2p('a2p.campaign.month.low-volume', 1.5, "A low-volume mixed campaign's month"), unit: 'month' },
  { ...a2p('a2p.campaign.month.sole-proprietor', 2, "A sole proprietor campaign's month"), unit: 'month' },
  { ...a2p('a2p.campaign.month.charity', 3, "A charity campaign's month"), unit: 'month' },
  { ...a2p('a2p.campaign.month.emergency', 5, "An emergency services campaign's month"), unit: 'month' },
  { ...a2p('a2p.campaign.month.agents-franchises', 30, "An agents and franchises campaign's month"), unit: 'month' },
];

const CONFERENCE_RATES: readonly [region: string, where: string, dollars: number][] = [
  ['us1', 'the US', 0.0018],
  ['us2', 'the US', 0.0018],
  ['ie1', 'Dublin', 0.0025],
  ['de1', 'Frankfurt', 0.0025],
  ['jp1', 'Tokyo', 0.003],
  ['sg1', 'Singapore', 0.003],
  ['au1', 'Sydney', 0.003],
  ['br1', 'São Paulo', 0.004],
];
const CONFERENCE_FEES: FeeEntry[] = [
  ...CONFERENCE_RATES.map(([region, where, dollars]): FeeEntry => ({ kind: 'fee', item: `voice.conference.${region}`, margin: 'usage', unit: 'minute', label: `A participant's minute in a call's conference mixed in ${where}`, amount: usd(dollars), from: REVIEWED, source: 'conference' })),
  { kind: 'fee', item: 'voice.conference', margin: 'usage', unit: 'minute', label: "A participant's minute in a call's conference whose region could not be read: the dearest region's", amount: usd(CONFERENCE_RATES.reduce((m, r) => Math.max(m, r[2]), 0)), from: REVIEWED, source: 'conference' },
];

export const FEE_TABLE: readonly FeeEntry[] = [
  ...US_FEES,
  ...CA_FEES,
  ...NO_TEXT_FEES,
  ...A2P_FEES,
  { kind: 'fee', item: 'lookup', margin: 'usage', unit: 'lookup', label: "A phone number's carrier and line type", amount: usd(0.008), from: REVIEWED, source: 'lookup' },
  { kind: 'fee', item: 'voice.app', margin: 'usage', unit: 'minute', label: 'A minute of the leg a person (in the app) or an AI agent (over SIP) is on', amount: usd(0.004), from: REVIEWED, source: 'voiceUs' },
  ...CONFERENCE_FEES,
  { kind: 'fee', item: 'sms.failed', margin: 'usage', unit: 'message', label: 'A text the carrier reported failed: its processing fee', amount: usd(0.001), from: '2024-09-30', source: 'failedText' },
  { kind: 'fee', item: 'voice.amd', margin: 'usage', unit: 'call', label: 'Answering machine detection on a call we place', amount: usd(0.0075), from: REVIEWED, source: 'voiceUs' },
  { kind: 'fee', item: 'voice.transcript.live', margin: 'usage', unit: 'minute', label: "A minute of a call's live transcript", amount: usd(0.027), from: '2026-12-01', source: 'voiceUs' },
];

export function feesOn(day: string, table: readonly FeeEntry[] = FEE_TABLE): FeeEntry[] {
  return table.filter((e) => e.from <= day && (e.until === undefined || day < e.until));
}
