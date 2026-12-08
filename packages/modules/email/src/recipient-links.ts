// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { asVisitor, type LinkOutcome, type RecipientLink } from '@mados/tools';

const UNSUBSCRIBE_ROUTE = '/email/unsubscribe';
const PREFERENCES_ROUTE = '/email/preferences/update';

export function emailRecipientLinks(api: (request: Request) => Promise<Response>): RecipientLink[] {
  return [
    {
      path: '/email/unsubscribe',
      ask: 'Unsubscribe from this marketing email?',
      choices: [{ value: 'unsubscribe', label: 'Unsubscribe' }],
      oneClick: true,
      act: async (request, token): Promise<LinkOutcome> => {
        const done = await asVisitor(api, request, UNSUBSCRIBE_ROUTE, { token });
        if (!done.ok) return { ok: false, said: done.message };
        const business = typeof done.data['sendingBusiness'] === 'string' ? done.data['sendingBusiness'] : 'This business';
        const address = typeof done.data['address'] === 'string' ? done.data['address'] : 'you';
        return { ok: true, said: `You're unsubscribed. ${business} will send no more marketing email to ${address}.` };
      },
    },
    {
      path: '/email/preferences',
      ask: 'Your email preferences',
      choices: [
        { value: 'none', label: 'Unsubscribe from all marketing email' },
        { value: 'all', label: 'Get marketing email again' },
      ],
      oneClick: false,
      act: async (request, token, choice): Promise<LinkOutcome> => {
        const done = await asVisitor(api, request, PREFERENCES_ROUTE, { token, subscribed: choice === 'all' ? 'all' : [] });
        if (!done.ok) return { ok: false, said: done.message };
        if (done.data['pendingConfirmation'] === true) return { ok: true, said: 'Check your inbox: confirm from the email we just sent, and marketing email starts again.' };
        return { ok: true, said: choice === 'all' ? "You'll get marketing email again." : "You're unsubscribed from all marketing email." };
      },
    },
    {
      path: '/email/confirm',
      ask: 'Get marketing email again?',
      choices: [{ value: 'confirm', label: 'Yes, subscribe me again' }],
      oneClick: false,
      act: async (request, token): Promise<LinkOutcome> => {
        const done = await asVisitor(api, request, PREFERENCES_ROUTE, { token, confirm: true });
        return done.ok ? { ok: true, said: "You're subscribed again." } : { ok: false, said: done.message };
      },
    },
  ];
}
