// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fixPage, type ToolContext } from '@mados/tools';

const domainKey = (id: string) => `email-domain-failing:email-domain:${id}`;
const mailboxKey = (id: string) => `mailbox-reconnect:mailbox:${id}`;
const pausedKey = (id: string) => `email-marketing-paused:email-domain:${id}`;

export function marketingPaused(context: ToolContext, domain: { id: string; domain: string }, reason: string): void {
  context.activity.event({
    type: 'email-domains.marketing-paused',
    schemaVersion: 1,
    data: {
      domainId: domain.id,
      reason,
      attention: {
        key: pausedKey(domain.id),
        kind: 'email-marketing-paused',
        title: `Marketing email from ${domain.domain} is paused`,
        detail: `${reason} Transactional email still goes. Send marketing only to people who asked for it, remove addresses that bounce or complain, then resume marketing email once the rate is back under its limit.`,
        about: { kind: 'email-domain', id: domain.id },
        fix: { label: 'Resume marketing email', tool: 'email-health.resume', input: { domainId: domain.id }, url: null },
        right: { module: 'email', action: 'manage-settings' },
      },
    },
  });
}

export function marketingResumed(context: ToolContext, domainId: string): void {
  context.activity.event({ type: 'email-domains.marketing-resumed', schemaVersion: 1, data: { domainId, attentionResolved: pausedKey(domainId) } });
}

export function domainFailing(context: ToolContext, domain: { id: string; domain: string }, reason: string): void {
  context.activity.event({
    type: 'email-domains.failing',
    schemaVersion: 1,
    data: {
      domainId: domain.id,
      reason,
      attention: {
        key: domainKey(domain.id),
        kind: 'email-domain-failing',
        title: `${domain.domain} stopped sending`,
        detail: `${reason} Restore the record in the domain's DNS, then check the domain again.`,
        about: { kind: 'email-domain', id: domain.id },
        fix: { label: 'Check the domain again', tool: 'email-domains.verify', input: { id: domain.id }, url: null },
        right: { module: 'email', action: 'manage-settings' },
      },
    },
  });
}

export function domainRestored(context: ToolContext, domainId: string): void {
  context.activity.event({ type: 'email-domains.restored', schemaVersion: 1, data: { domainId, attentionResolved: domainKey(domainId) } });
}

export function mailboxNeedsReconnect(context: ToolContext, mailbox: { id: string; address: string; provider: string }, reason: string): void {
  context.activity.event({
    type: 'mailboxes.needs-reconnect',
    schemaVersion: 1,
    data: {
      mailboxId: mailbox.id,
      attention: {
        key: mailboxKey(mailbox.id),
        kind: 'mailbox-reconnect',
        title: `${mailbox.address} needs to reconnect`,
        detail: `${reason} Until then, replies from it are refused; send through our sending instead.`,
        about: { kind: 'mailbox', id: mailbox.id },
          fix: { label: 'Reconnect the mailbox', tool: 'mailboxes.connect', input: { provider: mailbox.provider }, url: fixPage(context.tenant.subAccountId, 'settings/email') },
        right: { module: 'conversations', action: 'send' },
      },
    },
  });
}

export function mailboxReconnected(context: ToolContext, mailboxId: string): void {
  context.activity.event({ type: 'mailboxes.reconnected', schemaVersion: 1, data: { mailboxId, attentionResolved: mailboxKey(mailboxId) } });
}
