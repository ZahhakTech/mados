// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it, vi } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

it('recovers a Facebook post ID after the dispatcher misses the publish response', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const admin = rest(h, 'Acme Admin');
    const facebook = h.fakes.socialApis.facebook;
    const account = facebook.account();
    const link = ok<{ signInUrl: string }>(await admin.call('social-accounts.connect', { network: 'facebook' }), 'start sign-in');
    const state = new URL(link.signInUrl).searchParams.get('state');
    const connected = ok<{ accounts: { id: string }[] }>(await admin.call('social-accounts.connect', { network: 'facebook', code: account.code, state }), 'connect Facebook');
    const post = ok<{ id: string }>(await admin.call('social.posts.create', { accountIds: connected.accounts.map(a => a.id), text: 'Spring hours' }), 'draft post');
    const provider = h.workerParts.sendProviders['social'];
    if (!provider) throw new Error('The social send provider is missing.');
    const send = provider.send.bind(provider);
    let receipt: string | undefined;
    vi.spyOn(provider, 'send').mockImplementation(async (request, options) => {
      const result = await send(request, options);
      if (result.status !== 'sent') return result;
      receipt = result.providerId;
      return { status: 'uncertain' };
    });
    ok(await admin.call('social.posts.publish', { id: post.id }), 'publish post');
    await expect.poll(async () => {
      await h.clock.advance(300_000);
      return ok<{ targets: { status: string; url: string | null }[] }>(await admin.call('social.posts.get', { id: post.id }), 'read post').targets[0];
    }, { timeout: 60_000, interval: 500 }).toMatchObject({ status: 'published', url: expect.stringContaining('facebook.com') as string });
    expect(receipt).toBeTruthy();
    expect(facebook.posts(account.ref)).toHaveLength(1);
  } finally {
    vi.restoreAllMocks();
    await h.close();
  }
}, 300_000);
