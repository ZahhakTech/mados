// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Captured, EmailMessage, ProviderFailure } from '../../tests/src/fakes.ts';
import type { FakeImap } from '../../tests/src/fakes-imap.ts';
import type { MailProviderFake } from '../../tests/src/fakes-mailbox.ts';
import type { Media, Webhook, WebhookResult } from './fakes.ts';

export type OutboundEmail = Captured<
  EmailMessage & {
    headers: Record<string, string>;
    replyTo?: string;
    cc?: readonly string[];
    bcc?: readonly string[];
    attachments?: Media[];
    provider: string;
  }
>;

export interface InboundEmail extends Webhook {
  from: string;
  to: string[];
  subject: string;
  text?: string;
  html?: string;
  attachments?: Media[];
  spam?: boolean;
}

export interface EmailFake {
  readonly sent: OutboundEmail[];
  failNext(failure: ProviderFailure): void;
  receive(message: InboundEmail): Promise<WebhookResult>;
  report(
    providerId: string,
    event: 'delivered' | 'deferred' | 'bounced' | 'complained' | 'opened' | 'clicked',
    options?: Webhook & { bounce?: 'mailbox-does-not-exist' | 'permanent-other' | 'temporary'; url?: string; scanner?: boolean; at?: string },
  ): Promise<WebhookResult>;
  behaveNext(behaviour: 'timeout-after-accept'): void;
  lookup(ref: string): Promise<boolean | null>;
  failRawStoreNext(): void;
}

export interface OwnEmailFake {
  keys(provider: 'ses' | 'mailgun' | 'sendgrid', valid?: boolean): Record<string, string>;
  fail(provider: 'ses' | 'mailgun' | 'sendgrid'): void;
}

export interface DnsFake {
  publish(records: readonly { type: string; host: string; value: string }[]): void;
  remove(type: string, host: string): void;
}

export interface MailboxFake {
  signIn(provider: 'gmail' | 'outlook', address: string): string;
  imap(address: string, password?: string): { host: string; port: number; username: string; password: string };
  deliver(address: string, mail: { from: string; subject: string; text: string }, options?: { push?: boolean }): Promise<{ id: string }>;
  write(address: string, mail: { to: string; subject: string; text: string; inReplyTo?: string }): Promise<{ id: string }>;
  sentFolder(address: string): { id: string; to: string; subject: string; text: string; inReplyTo?: string }[];
  revoke(address: string): Promise<WebhookResult>;
  rateLimit(address: string, on: boolean): void;
}

export interface ValidationFake {
  set(address: string, result: 'valid' | 'invalid' | 'risky'): void;
  readonly checked: { address: string; at: string }[];
}

export interface EmailFakes {
  email: EmailFake;
  ownEmail: OwnEmailFake;
  dns: DnsFake;
  mailbox: MailboxFake;
  gmail: MailProviderFake;
  outlook: MailProviderFake;
  imap: FakeImap;
  validation: ValidationFake;
}
