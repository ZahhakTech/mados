// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { platformMailTools } from './tools/platform-mail.ts';
import { actingUser, registerKindHooks, type RecordUndoTarget } from '@mados/record-core';
import { findProviderConnection } from '@mados/db';
import type { LinkHost } from '@mados/shared';
import type { AnyTool } from '@mados/tools';
import type { Pool } from 'pg';
import { BLOCK, DOMAIN, EMAIL, MAILBOX, PREFERENCES, REPLY_SETTINGS, SENDER, SUPPRESSION, TEMPLATE, undoTarget, USER_DEFAULT, VALIDATION_SETTINGS } from './objects.ts';
import { DEFAULT_ZONES, type DnsResolver, type EmailDeps, type EmailZones, type MailboxService, type RawStore, type SendingProvider, type ValidationProvider } from './providers.ts';
import { emailUndoTarget, followEmailMerge } from './merge.ts';
import { mailboxSight } from './sync.ts';
import { dispatchTools } from './tools/dispatch.ts';
import { eventsTool } from './tools/events.ts';
import { checkDomainRestore, checkSenderRestore, domainTools, senderTools } from './tools/domains.ts';
import { emailLoggedAs, healthTools, logTools, seenEmails, suppressionTools } from './tools/log.ts';
import { knownMailboxes, mailboxTools, mailboxUndoTarget } from './tools/mailboxes.ts';
import { recipientTools } from './tools/recipient.ts';
import { bulkCancelTool, retryTool, sendTool } from './tools/sending.ts';
import { settingsTools } from './tools/settings.ts';
import { blockTools, spamCheckTool, templateTools } from './tools/templates.ts';
import { retentionTools } from './tools/retention.ts';
import { statsTools } from './tools/stats.ts';
import { engagementTools } from './tools/engagement.ts';

function emailUndoTargets(deps: EmailDeps): Readonly<Record<string, RecordUndoTarget>> {
  return {
    [DOMAIN.kind]: undoTarget(DOMAIN, checkDomainRestore),
    [SENDER.kind]: undoTarget(SENDER, checkSenderRestore),
    [USER_DEFAULT.kind]: undoTarget(USER_DEFAULT),
    [REPLY_SETTINGS.kind]: undoTarget(REPLY_SETTINGS),
    [VALIDATION_SETTINGS.kind]: undoTarget(VALIDATION_SETTINGS),
    [SUPPRESSION.kind]: undoTarget(SUPPRESSION),
    [PREFERENCES.kind]: undoTarget(PREFERENCES),
    [MAILBOX.kind]: mailboxUndoTarget(deps),
    [TEMPLATE.kind]: undoTarget(TEMPLATE),
    [BLOCK.kind]: undoTarget(BLOCK),
    [EMAIL.kind]: emailUndoTarget,
  };
}

export interface EmailOptions {
  pools: { app: Pool; migrator?: Pool };
  sending?: SendingProvider | null;
  rawStore?: RawStore | null;
  consent?: boolean;
  linkKey: string;
  dns?: DnsResolver | null;
  mailboxes?: MailboxService | null;
  validation?: ValidationProvider | null;
  zones?: GivenZones;
  linkHost?: LinkHost;
  now?: () => number;
}

export interface EmailModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
}

export type GivenZones = { readonly [K in keyof EmailZones]?: EmailZones[K] | undefined };

function zonesOf(given: GivenZones | undefined): EmailZones {
  if (given === undefined) return DEFAULT_ZONES;
  return new Proxy(DEFAULT_ZONES, { get: (ours, name) => (Reflect.get(given, name) as unknown) ?? (Reflect.get(ours, name) as unknown) });
}

export function createEmail(options: EmailOptions): EmailModule {
  if (options.linkKey.length < 16) throw new Error('the Email link key must be at least 16 characters');
  const deps: EmailDeps = {
    dns: options.dns ?? null,
    mailboxes: options.mailboxes ?? null,
    validation: options.validation ?? null,
    zones: zonesOf(options.zones),
    linkKey: options.linkKey,
    linkHost: options.linkHost ?? null,
    now: options.now ?? Date.now,
    findConnection: async (provider, ref) => {
      const found = await findProviderConnection(options.pools.app, provider, ref);
      const own = provider === options.sending?.name ? options.sending.signingSecret(ref) : provider === options.mailboxes?.name ? options.mailboxes.signingSecret?.(ref) : undefined;
      return found && own !== undefined ? { ...found, secrets: [own] } : found;
    },
    sending: options.sending ?? null,
    consent: options.consent ?? true,
    rawStore: options.rawStore ?? null,
  };
  registerKindHooks(MAILBOX.kind, { seesObjects: knownMailboxes });
  registerKindHooks(EMAIL.kind, { seesObjects: seenEmails, merged: followEmailMerge, loggedAs: emailLoggedAs });
  const tools = [
    ...domainTools(deps),
    ...senderTools(deps),
    ...settingsTools(deps),
    sendTool(deps),
    retryTool(deps),
    bulkCancelTool(),
    ...dispatchTools(deps),
    eventsTool(deps),
    spamCheckTool(),
    ...recipientTools(deps),
    ...suppressionTools(deps),
    ...healthTools(deps),
    ...logTools(),
    ...statsTools(),
    ...engagementTools(),
    ...mailboxTools(deps),
    ...templateTools(deps),
    ...retentionTools(),
    ...blockTools(deps),
    ...platformMailTools(options.pools.migrator ?? null),
  ];
  registerKindHooks(CONVERSATION_MESSAGE, { query: (context) => Promise.resolve({ where: mailboxSight(actingUser(context.tenant)) }) }, 'email');
  return { tools, undoTargets: emailUndoTargets(deps) };
}

const CONVERSATION_MESSAGE = 'message';

export type { DnsResolver, EmailZones, MailboxChanges, MailboxService, MailboxSignIn, ProviderDomain, RawStore, SendingProvider, SyncedMail, ValidationAnswer, ValidationProvider } from './providers.ts';
export { GMAIL_SEND_NETWORK, MAILBOX_SEND_SEAM, SENDING_SEAM, relayMailboxes, relaySending, type RelayMailboxOptions, type RelaySendingOptions } from './providers.ts';
export { createOwnEmailProviders, type OwnEmailProvider } from './own-providers.ts';
export { SES_EVENTS_PATH, createSes, sentLookup, insightOf, type Ses, type SesOptions, type SesSettings } from './ses/ses.ts';
export { emailZonesFromEnv, sesFromEnv } from './ses/env.ts';
export { httpsTransport, type AwsTransport } from './ses/aws.ts';
export { SMTP_PROVIDER, createSmtp, type Smtp, type SmtpOptions } from './smtp/smtp.ts';
export { smtpFromEnv, type SmtpSettings, type SmtpTls } from './smtp/env.ts';
export { RECONCILE_EVERY_MS, startMailboxSync } from './sync.ts';
export { parseNotice, type Notice } from './notices.ts';
export { PLATFORM_MAIL_CONNECTION, platformMailNotice, platformMailSuppressed, type PlatformMailSuppression } from './platform-mail.ts';
export { readLink, signLink, linkUrl, type LinkClaims } from './tokens.ts';
export { emailRecipientLinks } from './recipient-links.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
