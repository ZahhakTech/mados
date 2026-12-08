// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const CAMPAIGN_STATUSES = ['draft', 'pending', 'approved', 'rejected', 'suspended', 'expired'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export type StoredCampaignStatus = 'draft' | 'pending' | 'approved' | 'rejected';
export interface CampaignStanding {
  status: StoredCampaignStatus;
  standing?: 'suspended' | 'expired' | null;
}

export const campaignStatus = (d: CampaignStanding): CampaignStatus => d.standing ?? d.status;

export const storedStatus = (status: CampaignStatus): Required<CampaignStanding> =>
  status === 'suspended' || status === 'expired' ? { status: 'rejected', standing: status } : { status, standing: null };

export type MonthTier = 'standard' | 'low-volume' | 'sole-proprietor' | 'charity' | 'emergency' | 'agents-franchises';

export type UseCaseReview = 'post-approval' | 'non-profit' | null;

interface UseCase {
  kind: 'standard' | 'special';
  month: Exclude<MonthTier, 'sole-proprietor'>;
  review: UseCaseReview;
}

export const USE_CASES = {
  'appointment-reminders': { kind: 'standard', month: 'standard', review: null },
  'customer-care': { kind: 'standard', month: 'standard', review: null },
  marketing: { kind: 'standard', month: 'standard', review: null },
  notifications: { kind: 'standard', month: 'standard', review: null },
  'delivery-notifications': { kind: 'standard', month: 'standard', review: null },
  'two-factor': { kind: 'standard', month: 'standard', review: null },
  'security-alerts': { kind: 'standard', month: 'standard', review: null },
  'fraud-alerts': { kind: 'standard', month: 'standard', review: null },
  'higher-education': { kind: 'standard', month: 'standard', review: null },
  'polling-voting': { kind: 'standard', month: 'standard', review: null },
  'public-service-announcements': { kind: 'standard', month: 'standard', review: null },
  mixed: { kind: 'standard', month: 'standard', review: null },
  'low-volume-mixed': { kind: 'standard', month: 'low-volume', review: null },
  charity: { kind: 'special', month: 'charity', review: 'non-profit' },
  emergency: { kind: 'special', month: 'emergency', review: 'post-approval' },
  'k12-education': { kind: 'special', month: 'standard', review: 'post-approval' },
  proxy: { kind: 'special', month: 'standard', review: 'post-approval' },
  social: { kind: 'special', month: 'standard', review: 'post-approval' },
  'agents-franchises': { kind: 'special', month: 'agents-franchises', review: null },
} as const satisfies Record<string, UseCase>;

export type CampaignUseCase = keyof typeof USE_CASES;
export const CAMPAIGN_USE_CASES = Object.keys(USE_CASES) as [CampaignUseCase, ...CampaignUseCase[]];

export const UNOFFERED = {
  political: 'Political campaigns need the brand vetted by Campaign Verify first, which is not set up here.',
  sweepstakes: 'The carriers publish no price for sweepstakes campaigns, so none is filed here.',
} as const satisfies Record<string, string>;
export type UnofferedUseCase = keyof typeof UNOFFERED;
export const UNOFFERED_USE_CASES = Object.keys(UNOFFERED) as [UnofferedUseCase, ...UnofferedUseCase[]];

const isUseCase = (value: string): value is CampaignUseCase => Object.hasOwn(USE_CASES, value);

const brandKind = (type: string): 'sole-proprietor' | 'low-volume' | 'standard' => (type === 'sole-proprietor' ? 'sole-proprietor' : type === 'low-volume' ? 'low-volume' : 'standard');

export function campaignMonthTier(brandType: string, useCase: string): MonthTier {
  if (brandKind(brandType) === 'sole-proprietor') return 'sole-proprietor';
  return isUseCase(useCase) ? USE_CASES[useCase].month : 'standard';
}

export const campaignMonthItem = (brandType: string, useCase: string): string => `a2p.campaign.month.${campaignMonthTier(brandType, useCase)}`;

export const CAMPAIGN_VETTING_ITEM = 'a2p.campaign';

export function useCaseRefusal(useCase: CampaignUseCase, listed: readonly string[] | null, brandType = 'standard'): string | null {
  if (useCase === 'mixed' && brandKind(brandType) === 'low-volume') return 'A low-volume brand files texts of several kinds as low-volume mixed, at its lower month: choose that.';
  if (listed === null) return null;
  return listed.includes(useCase) ? null : 'The carriers do not let this brand register it.';
}

export function numbersAllowed(brandType: string): number | null {
  return brandKind(brandType) === 'sole-proprietor' ? 1 : null;
}

export const CAMPAIGN_LIMITS = {
  description: { min: 40, max: 4096 },
  optIn: { min: 40, max: 2048 },
  samples: { min: 2, max: 5 },
  sample: { min: 20, max: 1024 },
  optOutReply: { min: 20, max: 320 },
  helpReply: { min: 20, max: 320 },
  optInMessage: { min: 20, max: 320 },
  optInKeywords: { max: 255 },
} as const;

export interface CampaignText {
  useCase: string;
  description: string;
  samples: string[];
  optIn: string;
  optOutReply: string;
  helpReply: string;
}

export interface CampaignPolicies {
  privacyPolicyUrl?: string;
  termsUrl?: string;
  ageGated?: boolean;
  directLending?: boolean;
  optInKeywords?: string[];
  optInMessage?: string;
}

export function isPublicLink(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || !host.includes('.')) return false;
  if (host === 'localhost' || /\.(localhost|local|internal|lan|home|test|invalid)$/.test(host)) return false;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return !(a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
  }
  return !host.startsWith('[');
}

const LINKS = { privacyPolicyUrl: "a link to the business's privacy policy", termsUrl: "a link to the business's terms and conditions" } as const;

export function campaignProblem(fields: Omit<CampaignText, 'useCase'> & CampaignPolicies): { field: string; message: string } | null {
  for (const field of ['privacyPolicyUrl', 'termsUrl'] as const) {
    const link = fields[field];
    if (link === undefined || link.trim() === '') return { field, message: `The carriers reject a campaign without ${LINKS[field]}: give the page's full https address.` };
    if (!isPublicLink(link.trim())) return { field, message: `The carriers open ${LINKS[field]} from the internet: give the full https address of a public page, not ${link}.` };
  }
  const keywords = fields.optInKeywords ?? [];
  if (keywords.length > 0) {
    if (keywords.some((k) => !/^[A-Za-z0-9]+$/.test(k))) return { field: 'optInKeywords', message: 'Each opt-in keyword is one word of letters and digits, such as JOIN.' };
    if (keywords.join(',').length > CAMPAIGN_LIMITS.optInKeywords.max) return { field: 'optInKeywords', message: `The carriers take opt-in keywords of ${CAMPAIGN_LIMITS.optInKeywords.max} characters in all.` };
    const reply = (fields.optInMessage ?? '').trim().length;
    const { min, max } = CAMPAIGN_LIMITS.optInMessage;
    if (reply < min || reply > max) return { field: 'optInMessage', message: `The carriers need the reply to someone who texts an opt-in keyword, of ${min} to ${max} characters; this one has ${reply}.` };
  }
  const between = (field: 'description' | 'optIn' | 'optOutReply' | 'helpReply', what: string) => {
    const { min, max } = CAMPAIGN_LIMITS[field];
    const length = fields[field].trim().length;
    return length < min || length > max ? { field, message: `The carriers need ${what} of ${min} to ${max} characters; this one has ${length}.` } : null;
  };
  const { samples, sample } = CAMPAIGN_LIMITS;
  if (fields.samples.length < samples.min || fields.samples.length > samples.max) return { field: 'samples', message: `The carriers need ${samples.min} to ${samples.max} sample messages; this campaign has ${fields.samples.length}.` };
  const short = fields.samples.findIndex((m) => m.trim().length < sample.min || m.trim().length > sample.max);
  if (short >= 0) return { field: `samples.${short}`, message: `Each sample message must be ${sample.min} to ${sample.max} characters, as a real message would be.` };
  return between('description', 'a description') ?? between('optIn', 'how people opt in, described') ?? between('optOutReply', 'an opt-out reply') ?? between('helpReply', 'a help reply');
}

export const BUSINESS_NAME = '{business_name}';

export const withBusinessName = (text: CampaignText, name: string): CampaignText => {
  const fill = (s: string) => s.split(BUSINESS_NAME).join(name);
  return { ...text, description: fill(text.description), samples: text.samples.map(fill), optIn: fill(text.optIn), optOutReply: fill(text.optOutReply), helpReply: fill(text.helpReply) };
};

export const REPLIES: Readonly<Pick<CampaignText, 'optOutReply' | 'helpReply'>> = {
  optOutReply: `${BUSINESS_NAME}: you will no longer receive texts from us. Reply START to opt back in.`,
  helpReply: `${BUSINESS_NAME}: for help, reply with your question and we will answer. Reply STOP to opt out.`,
};

export function startingWording(useCase: string, name: string): { description: string | null; samples: string[]; optIn: string | null; optOutReply: string; helpReply: string } {
  const starter = STARTERS[useCase];
  const fill = (s: string) => s.split(BUSINESS_NAME).join(name);
  if (starter === undefined) return { description: null, samples: [], optIn: null, optOutReply: fill(REPLIES.optOutReply), helpReply: fill(REPLIES.helpReply) };
  const filled = withBusinessName(starter, name);
  return { description: filled.description, samples: filled.samples, optIn: filled.optIn, optOutReply: filled.optOutReply, helpReply: filled.helpReply };
}

export const STARTERS: Readonly<Record<string, CampaignText>> = {
  'appointment-reminders': {
    useCase: 'appointment-reminders',
    description: 'Reminders and confirmations of appointments customers booked with us.',
    samples: [
      `${BUSINESS_NAME}: hi {first_name}, this is a reminder of your appointment tomorrow at 10:00. Reply C to confirm. Reply STOP to opt out.`,
      'Hi {first_name}, your appointment on Friday at 14:30 is confirmed. Reply STOP to opt out.',
    ],
    optIn: 'Customers give their mobile number when they book online or by phone and tick a box agreeing to appointment texts.',
    optOutReply: 'You will no longer receive texts from us. Reply START to opt back in.',
    helpReply: 'For help, call us or reply with your question. Reply STOP to opt out.',
  },
  'customer-care': {
    useCase: 'customer-care',
    description: 'Answers to questions customers send us and updates on their requests.',
    samples: [
      `Thanks for your message, {first_name}. Your request is with the ${BUSINESS_NAME} team and we will reply today. Reply STOP to opt out.`,
      'Hi {first_name}, your order is ready to collect from tomorrow at 9:00. Reply with any questions. Reply STOP to opt out.',
    ],
    optIn: 'Customers text us first, or give their number on our contact form and agree to receive replies by text.',
    optOutReply: 'You will no longer receive texts from us. Reply START to opt back in.',
    helpReply: 'For help, reply with your question. Reply STOP to opt out.',
  },
  marketing: {
    useCase: 'marketing',
    description: 'Offers and news for customers who asked to receive them.',
    samples: [
      `${BUSINESS_NAME}: {first_name}, our spring offer is here: 20% off this week. Reply STOP to opt out.`,
      'New this month at our studio: evening classes from Tuesday. Book on our website. Reply STOP to opt out.',
    ],
    optIn: 'Customers tick an unticked box on our website form agreeing to receive marketing texts.',
    optOutReply: 'You will no longer receive marketing texts from us. Reply START to opt back in.',
    helpReply: 'For help, reply with your question. Reply STOP to opt out.',
  },
};
