// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { socialAvailabilityFromEnv } from '@mados/marketing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true, relay: { social: true } });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = (): Driver => rest(h, 'Acme Admin', 'Acme');
const sam = (): Driver => rest(h, 'Sam', 'Acme');
const MINUTE = 60_000;
const soon = (label: string) => `${label} is not available yet; it is coming soon.`;
const words = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 300)}` : `${o.error.code} ${o.error.message} ${JSON.stringify(o.error.fields ?? [])}`);
const setting = (value: string | undefined) => {
  h.fakes.marketing.available.names = socialAvailabilityFromEnv(value === undefined ? {} : { MADOS_SOCIAL_NETWORKS: value });
};
const fake = (network: string) => (network === 'fake-photos' ? h.fakes.marketing.photos : h.fakes.marketing.social);
const sent = (network: string, ref: string) => fake(network).posts(ref).filter((p) => p.payload !== null).length;

async function connect(network: string): Promise<{ outcome: Outcome; ref: string }> {
  const f = fake(network);
  const { ref } = f.account({ name: `Bayside Dental ${network} ${Math.random().toString(36).slice(2, 6)}` });
  return { outcome: await admin().call('social-accounts.connect', { network, code: f.approve([ref]).code }), ref };
}

describe('through a relay', () => {
  it('a network coming soon is refused before the relay signs in; a queued post for its account leaves through no relay; the account disconnects; an available network connects and posts', async () => {
    setting(undefined);
    const photos = await connect('fake-photos');
    const photosAccount = ok<{ accounts: { id: string }[] }>(photos.outcome, 'connecting Fake Photos through the relay').accounts[0]?.id;
    const social = await connect('fake-social');
    const socialAccount = ok<{ accounts: { id: string }[] }>(social.outcome, 'connecting Fake Social through the relay').accounts[0]?.id;
    if (!photosAccount || !socialAccount) throw new Error('an account did not connect');
    const p = ok<{ id: string }>(await sam().call('social.posts.create', { accountIds: [photosAccount, socialAccount], text: 'Late openings on Thursdays.' }), 'drafting');
    ok(await sam().call('social.posts.schedule', { id: p.id, at: new Date(h.clock.now() + 10 * MINUTE).toISOString() }), 'scheduling');

    setting('fake-social');
    const refused = await connect('fake-photos');
    const forLink = await admin().call('social-accounts.connect', { network: 'fake-photos' });
    await h.clock.advance(15 * MINUTE);
    const after = ok<{ targets: { accountId: string; status: string; reason: string | null }[] }>(await sam().call('social.posts.get', { id: p.id }), 'reading the post');
    const target = after.targets.find((t) => t.accountId === photosAccount);
    const gone = await admin().call('social-accounts.disconnect', { id: photosAccount });
    expect({
      refused: !refused.outcome.ok && refused.outcome.error.code === 'invalid_input' && words(refused.outcome).includes(soon('Fake Photos')),
      forLink: !forLink.ok && words(forLink).includes(soon('Fake Photos')),
      photos: [target?.status, (target?.reason ?? '').includes(soon('Fake Photos'))],
      reachedPhotos: sent('fake-photos', photos.ref),
      reachedSocial: sent('fake-social', social.ref),
      disconnected: gone.ok ? (gone.data as { status: string }).status : words(gone),
    }).toEqual({ refused: true, forLink: true, photos: ['failed', true], reachedPhotos: 0, reachedSocial: 1, disconnected: 'disconnected' });
    setting(undefined);
  }, 4 * 60_000);
});
