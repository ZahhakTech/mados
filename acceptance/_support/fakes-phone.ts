// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ProviderFailure } from '../../tests/src/fakes.ts';
import type { Webhook, WebhookResult } from './fakes.ts';

export interface Leg {
  to: string;
  state: 'ringing' | 'connected' | 'ended' | 'cancelled' | 'no-answer';
}

export interface CarrierCall {
  id: string;
  at: string;
  direction: 'inbound' | 'outbound';
  channel: 'call' | 'whatsapp';
  from: string;
  to: string;
  callerName: string | null;
  emergency: boolean;
  emergencyAddress: unknown;
  drop: boolean;
  legs: Leg[];
  heard: string[];
  recording: boolean;
  recordedSeconds: number;
  outcome: 'rejected' | 'ringing' | 'connected' | 'voicemail' | 'ended';
  voicemailGreeting: string | null;
}

export interface VoiceFake {
  readonly calls: CarrierCall[];
  failNext(failure: ProviderFailure): void;
  ring(call: Webhook & { from: string; to: string; channel?: 'call' | 'whatsapp'; spam?: boolean; room?: string }): Promise<WebhookResult>;
  answer(callId: string): Promise<WebhookResult>;
  talk(callId: string, seconds: number): Promise<WebhookResult>;
  noAnswer(callId: string): Promise<WebhookResult>;
  hangup(callId: string): Promise<WebhookResult>;
  press(callId: string, digits: string): Promise<WebhookResult>;
  leaveVoicemail(callId: string, seconds: number, words: string): Promise<WebhookResult>;
  say(callId: string, who: 'contact' | 'user', words: string): Promise<WebhookResult>;
  dropFails(to: string, reason: string): void;
  dropOutcomeUnknown(to: string): void;
  whatsAppCallPermission(from: string, to: string, allowed: boolean): void;
}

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

export type Review = 'regulatory-bundle' | 'a2p-brand' | 'a2p-campaign' | 'toll-free' | 'port-in' | 'display-name' | 'emergency-address';

export interface CarrierFake {
  offer(numbers: { number: string; country: string; type: 'local' | 'mobile' | 'toll-free'; abilities: ('sms' | 'mms' | 'voice')[] }[]): void;
  readonly lookups: { phone: string; at: string }[];
  lineType(phone: string, type: 'mobile' | 'landline' | 'voip' | 'unknown' | 'invalid', carrier?: string): void;
  decide(
    kind: Review,
    outcome: 'approved' | 'rejected' | 'suspended' | 'expired',
    options?: {
      reason?: string;
      field?: string;
      subject?: string;
      brand?: BrandFacts;
      problems?: { errorCode: string | null; description: string; fields: string[] }[];
      limits?: { carrier: string; perSecond: number | null; perMinute: number | null; perDay: number | null; tier: string | null; shared: boolean }[];
      notFiled?: true;
    },
  ): Promise<WebhookResult>;
  brandFacts(facts: BrandFacts, options?: { subject?: string; reason?: string; field?: string }): Promise<WebhookResult>;
  confirmsBy(how: 'code' | 'reply'): void;
  reply(phone: string, words: string): Promise<WebhookResult>;
  refuseNextBrandAsk(reason: string): void;
  readonly brandAsks: { ref: string; ask: { kind: string }; under: string | null }[];
  loseNextFiling(): void;
  registersNumbersLater(on: boolean): void;
  registerNumber(number: string, status: 'registered' | 'failed', reason?: string): Promise<WebhookResult>;
  useCasesFor(subject: string, useCases: { useCase: string; postApproval: boolean }[] | null): void;
  correctsInPlace(on: boolean): void;
  refuseWithdrawNext(reason: string): void;
  readonly withdrawn: string[];
  readonly campaignNumbers: ReadonlyMap<string, readonly string[]>;
  rejectAddressNext(reason: string): void;
  code(phone: string): string;
  keypad(phone: string): void;
  type(phone: string, digits: string): Promise<WebhookResult>;
  portOut(phone: string): Promise<WebhookResult>;
  ownAccount(provider: 'twilio' | 'telnyx' | 'sip', numbers: string[]): Record<string, string>;
  suspend(provider: 'twilio' | 'telnyx'): void;
  readonly senderNames: ReadonlyMap<string, { name: string; sid: string; ref: string }>;
  refuseSenderNameNext(reason: string): void;
  senderNameSignsIn(check: ((account: string) => Promise<boolean>) | null): void;
  readonly billing: {
    set(provider: string, day: string, records: readonly { ref: string; cost: bigint }[]): void;
    failFetch(): void;
    restore(): void;
    readonly fetches: readonly { provider: string; day: string; ok: boolean }[];
  };
}

export interface PhoneFakes {
  voice: VoiceFake;
  carrier: CarrierFake;
}
