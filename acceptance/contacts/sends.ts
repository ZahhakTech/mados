// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { withdraw } from '../consent/support.ts';
import { CAST_SENDER, MARKETING_TOOLS, SENDER_TOOLS, marketingReady, sender } from '../_support/email.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, V, fresh, type Message } from '../_support/messaging.ts';
import { done, rest } from '../_support/steps.ts';

export { person } from '../conversations/people.ts';
export { sms, texted } from '../_support/messaging.ts';

export const SMS_TOOLS = ['contacts.create', 'conversations.send', ...ACCOUNT_TOOLS, ...READ_TOOLS] as const;
export const MAIL_TOOLS = ['contacts.create', 'conversations.send', 'consent.withdraw', ...SENDER_TOOLS, ...MARKETING_TOOLS] as const;

export async function marketingEmail(h: Harness, expect: Expect, contactId: string): Promise<Message> {
  await sender(h, expect);
  await marketingReady(h, expect);
  return done(
    expect,
    rest(h, 'Sam'),
    V.Send,
    { contactId, channel: 'email', from: CAST_SENDER, subject: fresh('Our spring offer'), body: 'Twenty percent off this week.', purpose: 'marketing' },
    'a marketing email',
  );
}

export async function unsubscribed(h: Harness, expect: Expect, email: string): Promise<void> {
  await withdraw(h, expect, { destination: { email }, channel: 'email', purpose: 'marketing', method: 'unsubscribe-link' }, `${email} unsubscribes from marketing email`);
}

let addresses = 0;
export function freshEmail(name = 'ada'): string {
  return `${name}.${Date.now().toString(36)}${++addresses}@example.com`;
}
