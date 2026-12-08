// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Captured, ProviderFailure, SmsMessage } from '../../tests/src/fakes.ts';
import type { ChannelFakes } from './fakes-channels.ts';
import type { EmailFakes } from './fakes-email.ts';
import type { PhoneFakes } from './fakes-phone.ts';
import { visitorChat } from './visitor-chat.ts';

export interface Media {
  fileName: string;
  contentType: string;
  contentBase64: string;
  infected?: boolean;
}

export interface Webhook {
  signedBy?: string;
  signature?: 'valid' | 'wrong' | 'stale';
  times?: number;
}

export interface WebhookResult {
  status: number;
  externalId: string;
}

export interface InboundSms extends Webhook {
  from: string;
  to: string;
  body: string;
  media?: Media[];
}

export type OutboundSms = Captured<SmsMessage & { media?: Media[] }>;

export interface SmsFake {
  readonly sent: OutboundSms[];
  failNext(failure: ProviderFailure): void;
  receive(message: InboundSms): Promise<WebhookResult>;
  report(providerId: string, status: 'sent' | 'delivered' | 'undelivered' | 'failed', options?: Webhook & { errorCode?: string; billedSegments?: number }): Promise<WebhookResult>;
  behaveNext(behaviour: 'timeout-after-accept' | 'crash-after-accept' | 'drop-before-accept'): void;
  throttle(number: string, sends?: number): void;
  duplicateWebhooks(on: boolean): void;
  lookup(ref: string): Promise<boolean | null>;
}

export type MessagingFakes = { sms: SmsFake } & ChannelFakes & EmailFakes & PhoneFakes;

export function fake<K extends keyof MessagingFakes>(h: Harness, key: K): MessagingFakes[K] {
  if (key === 'chat') return visitorChat(h) as MessagingFakes[K];
  const target = (h.fakes as unknown as Record<string, object | undefined>)[key as string];
  return new Proxy(target ?? {}, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (value === undefined && typeof property === 'string') {
        throw new Error(`the harness's fake ${String(key)} provider has no "${property}" yet`);
      }
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
    },
  }) as MessagingFakes[K];
}

export function since<T>(list: readonly T[], mark: number): T[] {
  return list.slice(mark);
}
