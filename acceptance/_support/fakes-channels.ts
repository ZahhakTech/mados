// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ProviderFailure } from '../../tests/src/fakes.ts';
import type { SendBehaviour } from '../../tests/src/fakes-send.ts';
import type { Media, Webhook, WebhookResult } from './fakes.ts';

export interface ChannelSend {
  id: string;
  at: string;
  account: string;
  to: string;
  body: string;
  media?: Media[];
  template?: { name: string; variables: Record<string, string> };
  tag?: string;
  reply?: 'public' | 'private';
}

export interface SignInAccount {
  name: string;
  address?: string;
  kind?: 'business' | 'professional' | 'personal';
  country?: string;
  linked?: SignInAccount[];
  businessApp?: boolean;
}

export interface ChannelInbound extends Webhook {
  account: string;
  from: string;
  name?: string;
  body: string;
  media?: Media[];
  at?: string;
  kind?: 'message' | 'story-reply' | 'comment';
  postId?: string;
}

export interface ChannelFake {
  readonly sent: ChannelSend[];
  readonly refused: { to: string; at: string; reason: string }[];
  failNext(failure: ProviderFailure): void;
  signIn(account: SignInAccount): string;
  receive(message: ChannelInbound): Promise<WebhookResult>;
  report(providerId: string, status: 'sent' | 'delivered' | 'read' | 'failed', options?: Webhook & { reason?: string }): Promise<WebhookResult>;
  revoke(account: string, reason: string): Promise<WebhookResult>;
  behaveNext(behaviour: SendBehaviour): void;
  lookup(ref: string): Promise<boolean | null>;
  throttle(account: string, sends?: number): void;
  replay(externalId: string): Promise<WebhookResult>;
}

export interface WhatsAppFake extends ChannelFake {
  quality(account: string, rating: 'high' | 'medium' | 'low', messagingLimit: number): Promise<WebhookResult>;
  review(template: string, outcome: { approve: true } | { reject: string } | { category: 'utility' | 'marketing' | 'authentication' }): Promise<WebhookResult>;
  noAccount(phone: string): void;
  echo(message: { account: string; to: string; body: string; at?: string } & Webhook): Promise<WebhookResult>;
}

export interface FacebookFake extends ChannelFake {
  hidden(commentId: string): boolean;
  remove(commentId: string): Promise<WebhookResult | null>;
  directId(commenter: string): string;
}

export interface TelegramFake extends ChannelFake {
  token(bot: string, valid?: boolean): string;
  block(handle: string, bot?: string): void;
}

export interface Visitor {
  id: string;
  device: string;
}

export interface ChatFake {
  open(widget: string, device?: string): Promise<Visitor>;
  write(visitor: Visitor, body: string): Promise<WebhookResult>;
  form(visitor: Visitor, details: { email?: string; phone?: string }): Promise<WebhookResult>;
  leave(visitor: Visitor): Promise<void>;
  shown(visitor: Visitor): Promise<{ messages: { body: string; from: 'visitor' | 'staff' | 'ai'; at: string; buttons?: { text: string; value: string }[] }[]; typing: boolean; aiNotice: boolean }>;
  tap(visitor: Visitor, choice: string): Promise<WebhookResult>;
}

export interface AppChannelFake {
  readonly url: string;
  readonly received: { id: string; at: string; body: unknown; signatureValid: boolean }[];
}

export interface ChannelFakes {
  whatsapp: WhatsAppFake;
  facebook: FacebookFake;
  instagram: FacebookFake;
  telegram: TelegramFake;
  tiktok: ChannelFake;
  chat: ChatFake;
  appChannel: AppChannelFake;
}
