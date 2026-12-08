// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from './boot.ts';
import { restDriver, type Driver, type Outcome } from './drivers.ts';

export const SIGN_UP_CARD = 'fake_pm_visa_4242';

export interface SignUpInput {
  accountName: string;
  email: string;
  name?: string;
  kind?: 'agency' | 'single-business';
  planId?: string;
  acceptedPriceMicros?: number;
  paymentMethodToken?: string;
  acceptTerms?: boolean;
}

export function signUpInput(input: SignUpInput): Record<string, unknown> {
  const planId = input.planId ?? 'free';
  return {
    name: input.name ?? 'Owner',
    accountName: input.accountName,
    email: input.email,
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    acceptTerms: input.acceptTerms ?? true,
    planId,
    interval: 'month',
    ...(input.acceptedPriceMicros !== undefined ? { acceptedPriceMicros: input.acceptedPriceMicros } : planId === 'free' ? { acceptedPriceMicros: 0 } : {}),
    paymentMethodToken: input.paymentMethodToken ?? SIGN_UP_CARD,
  };
}

export interface SignedUp {
  id: string;
  email: string;
  next: string;
  host: string;
  answered: string;
}

export async function signUpWithCard(h: Harness, visitor: Driver, input: SignUpInput): Promise<SignedUp> {
  const mark = h.fakes.email.sent.length;
  const outcome: Outcome = await visitor.call('accounts.signup.create', signUpInput(input));
  if (!outcome.ok) throw new Error(`signing ${input.email} up: ${outcome.error.code}: ${outcome.error.message}`);
  const made = outcome.data as { status: string; email: string; next?: string };
  if (made.status === 'confirm-email') made.next = await openEmailedLink(h, made.email, mark);
  if ((made.status !== 'created' && made.status !== 'confirm-email') || made.next === undefined) throw new Error(`signing ${input.email} up answered ${made.status}, not created`);
  const { rows } = await h.pools.migrator.query<{ account_id: string }>('SELECT account_id::text FROM users WHERE lower(email) = lower($1) ORDER BY created_at DESC LIMIT 1', [made.email]);
  const id = rows[0]?.account_id;
  if (id === undefined) throw new Error(`signing ${input.email} up made no Account`);
  return { id, email: made.email, next: made.next, host: new URL(made.next).host, answered: made.status };
}

export async function openEmailedLink(h: Harness, email: string, mark: number): Promise<string> {
  let last = 'no confirmation email';
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 250))) {
    await h.clock.advance(0);
    const text = h.fakes.email.sent.slice(mark).filter((m) => m.to.some((to) => to.toLowerCase() === email.toLowerCase())).map((m) => `${m.text ?? ''} ${m.html ?? ''}`).join(' ');
    const link = /https:\/\/[^\s"'<>]+\/auth\/email\/confirm\?token=[^\s"'<>&]+/.exec(text)?.[0];
    if (link === undefined) continue;
    const url = new URL(link);
    const page = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: url.host, subAccountId: null, token: () => Promise.resolve(null) });
    const opened = await page.call('auth.email-confirmation.complete', { token: url.searchParams.get('token') ?? '' });
    const next = opened.ok ? (opened.data as { next?: string }).next : undefined;
    if (next !== undefined) return next;
    last = opened.ok ? 'no next' : `${opened.error.code}: ${opened.error.message}`;
  }
  throw new Error(`opening the link emailed to ${email}: ${last}`);
}
