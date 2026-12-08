// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { platformField } from '@mados/tools';
import { EMAIL_ACTION_END, EMAIL_ACTION_MARK, SystemEmailInput, layoutEmail, type EmailBlock } from '@mados/shared';
import type * as z from 'zod';

export { systemEmailAllowed as systemAllowed } from '@mados/shared';

export const SystemEmail = platformField(SystemEmailInput);
export type SystemEmail = z.output<typeof SystemEmailInput>;

const REASONS: readonly [RegExp, (business: string) => string][] = [
  [/^informational:(bookings?|appointments?|reminders|follow-up)$/, (b) => `You got this email because of an appointment with ${b}.`],
  [/^informational:(receipts|payments)$/, (b) => `You got this email because of a payment, an invoice or a document from ${b}.`],
  [/^informational:portal-/, (b) => `You got this email because you are a member of ${b}'s Client Portal.`],
  [/^informational:consent-confirmation$/, (b) => `You got this email because this address was given to ${b}.`],
  [/^informational:webinars$/, (b) => `You got this email because you registered for a webinar with ${b}.`],
  [/^informational:app-access$/, (b) => `You got this email because this address has an account with an app of ${b}.`],
  [/^informational:form-submissions$/, (b) => `You got this email because a form of ${b} sends its answers to this address.`],
  [/^informational:verification$/, (b) => `You got this email because someone asked ${b} to check it is you.`],
  [/^informational:report$/, (b) => `You got this email because you get this scheduled report from ${b}.`],
  [/^informational:social-invite$/, (b) => `You got this email because ${b} asked you to connect your social accounts.`],
  [/^informational:preferences$/, (b) => `You got this email because someone asked to get email from ${b} again at this address.`],
  [/^marketing$/, (b) => `You got this email because you are a customer of ${b}.`],
];

export function systemReason(purpose: string, business: string): string {
  return REASONS.find(([pattern]) => pattern.test(purpose))?.[1](business) ?? `You got this email from ${business}.`;
}

export interface SystemFrame {
  business: string;
  colour?: string;
  from: readonly string[];
  links: readonly { label: string; url: string }[];
}

export function frameSystemEmail(system: SystemEmail, email: { subject: string; html: string | null; text: string; purpose: string }, frame: SystemFrame): { html: string; text: string } {
  const action = system.action && (email.text.includes(system.action.url) || (email.html ?? '').includes(system.action.url)) ? system.action : undefined;
  const button = action === undefined ? [] : [{ kind: 'button' as const, label: action.label, url: action.url }];
  let body: EmailBlock[];
  if (email.html !== null) {
    const at = email.html.indexOf(EMAIL_ACTION_MARK);
    const end = at === -1 ? -1 : email.html.indexOf(EMAIL_ACTION_END, at);
    const marked = at !== -1 && action !== undefined;
    const before = marked ? email.html.slice(0, at) : email.html;
    const after = marked ? (end === -1 ? email.html.slice(at + EMAIL_ACTION_MARK.length) : email.html.slice(end + EMAIL_ACTION_END.length)) : '';
    body = [{ kind: 'html', html: before, text: email.text }, ...button, ...(after.trim() === '' ? [] : [{ kind: 'html' as const, html: after, text: '' }])];
  } else if (action === undefined || !email.text.includes(action.url)) body = [{ kind: 'text', text: email.text }, ...button];
  else {
    const at = email.text.indexOf(action.url);
    const tidy = (words: string) => words.split(action.url).join('').replace(/[ \t]+$/gm, '');
    body = [{ kind: 'text', text: tidy(email.text.slice(0, at)) }, ...button, { kind: 'text', text: tidy(email.text.slice(at + action.url.length)) }];
  }
  return layoutEmail({
    brand: { name: frame.business, ...(frame.colour === undefined ? {} : { colour: frame.colour }) },
    subject: email.subject,
    ...(system.lang === undefined ? {} : { lang: system.lang }),
    body,
    text: email.text,
    footer: { why: systemReason(email.purpose, frame.business), from: frame.from, links: frame.links },
  });
}
