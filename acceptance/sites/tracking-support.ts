// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Driver } from '../../tests/src/drivers.ts';
import { S, addressOf, done, form, placeForm, publish, publishForm, rest, siteWith, submit, visitor, type Form, type Live, type Project } from './helpers.ts';

export async function acmeWithForm(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]): Promise<{ site: Project & { live: Live }; quote: Form }> {
  const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }, { key: 'name', label: 'Name', type: 'text', mapTo: 'contact.name' }]));
  const site = await siteWith(h, expect, 'Acme home', ['/', '/pricing', '/services']);
  const placed = await placeForm(h, expect, site, quote.id);
  return { site: await publish(h, expect, placed), quote };
}

export async function known(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], site: Project & { live: Live }, quote: Form, email: string, allows: boolean): Promise<{ d: Driver; token: string }> {
  const d = visitor(h);
  const choice = await done(expect, d, S.VisitorConsent, { url: addressOf(site), choices: { necessary: true, preferences: allows, analytics: allows, marketing: allows } }, allows ? 'allowing tracking' : 'refusing tracking');
  expect.done(await submit(d, quote.id, { email }, { pageUrl: addressOf(site), deviceToken: choice.visitorToken }), `submitting the form as ${email}`);
  return { d, token: choice.visitorToken };
}

