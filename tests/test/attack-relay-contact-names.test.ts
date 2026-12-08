// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { MINUTE, later } from './attack-bulk-send.ts';
import { fresh, stored } from './attack-conversations.ts';
import { ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, relay: { channels: true } });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const settle = async () => {
  await h.engine?.settle();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await h.engine?.settle();
};
const acme = () => h.world.subAccount('Acme').id;
const channelCalls = (at: number, channel: string) =>
  h.fakes.relay.calls.slice(at).filter((c) => c.seam === `conversations.channel.${channel}`).map((c) => ({ call: `${c.method ?? '?'}:${c.status ?? 'none'}`, subAccount: c.subAccountId === acme() ? 'Acme' : String(c.subAccountId) }));

async function connected(): Promise<{ page: string; gram: string }> {
  const names = { page: fresh('Named Page'), gram: fresh('Named Gram') };
  const out = ok<{ connected: { channel: string }[] }>(
    await rest(h, ADMIN).call('channel-accounts.connect', { channel: 'facebook', name: names.page, includeLinked: true, credentials: { code: h.fakes.facebook.signIn({ name: names.page, linked: [{ name: names.gram, kind: 'professional' }] }) } }),
    'connecting a Page and its Instagram account',
  ).connected;
  expect(out.map((a) => a.channel).sort()).toEqual(['facebook', 'instagram']);
  return names;
}

async function writes(network: 'facebook' | 'instagram', account: string, name: string): Promise<{ firstName: string | null; lastName: string | null }> {
  const body = fresh(`hello on ${network}`);
  expect((await h.fakes[network].receive({ account, from: `person-${fresh('p').slice(-8)}`, body, name })).status).toBe(200);
  const [row] = await stored(h, body);
  await settle();
  await later(h, MINUTE);
  await settle();
  const contact = ok<{ firstName: string | null; lastName: string | null }>(await rest(h, ADMIN).call('contacts.get', { id: row?.contact_id }), 'reading the Contact');
  return { firstName: contact.firstName, lastName: contact.lastName };
}

describe('a Contact named from the network through the relay', () => {
  it('a Messenger person and an Instagram person, each writing with a name the webhook does not carry, are named from the network through the relay, as Messenger and Instagram give names', async () => {
    const names = await connected();
    const at = h.fakes.relay.calls.length;
    const messenger = await writes('facebook', names.page, 'Ada Lovelace');
    const instagram = await writes('instagram', names.gram, 'grace.hopper');
    expect({ messenger, instagram, asked: [...channelCalls(at, 'facebook'), ...channelCalls(at, 'instagram')].map((c) => c.call).sort() }).toEqual({
      messenger: { firstName: 'Ada', lastName: 'Lovelace' },
      instagram: { firstName: 'grace.hopper', lastName: null },
      asked: ['profile:200', 'profile:200'],
    });
  }, 300_000);

  it("regression: a Channel's calls through the relay named no Sub-account: the name and the picture of someone who wrote, and a comment hidden on its post, are each asked naming the Sub-account the account is in", async () => {
    const names = await connected();
    const at = h.fakes.relay.calls.length;
    const body = fresh('hello with a picture');
    const picture = { contentType: 'image/jpeg', contentBase64: Buffer.from('a picture of Mary').toString('base64') };
    expect((await h.fakes.facebook.receive({ account: names.page, from: `person-${fresh('p').slice(-8)}`, body, name: 'Mary Somerville', picture })).status).toBe(200);
    await settle();
    await later(h, MINUTE);
    await settle();
    const comment = fresh('a comment to hide');
    expect((await h.fakes.facebook.receive({ account: names.page, from: `fan-${fresh('f').slice(-8)}`, name: 'Fan', body: comment, kind: 'comment', postId: `post-${fresh('post').slice(-8)}` })).status).toBe(200);
    const [kept] = await stored(h, comment);
    ok(await rest(h, ADMIN).call('social-comments.hide', { messageId: kept?.id }), 'hiding the comment');
    const asked = channelCalls(at, 'facebook');
    expect({ methods: [...new Set(asked.map((c) => c.call))].sort(), named: [...new Set(asked.map((c) => c.subAccount))] }).toEqual({ methods: ['hideComment:200', 'media:200', 'profile:200'], named: ['Acme'] });
  }, 300_000);

  it('the relay refusing the ask, or something else answering in its place, names nobody and changes nothing; their next message asks again and names them', async () => {
    const names = await connected();
    const person = `person-${fresh('p').slice(-8)}`;
    const said = async (body: string) => {
      expect((await h.fakes.facebook.receive({ account: names.page, from: person, body, name: 'Emmy Noether' })).status).toBe(200);
      const [row] = await stored(h, body);
      await settle();
      await later(h, MINUTE);
      await settle();
      return ok<{ firstName: string | null; lastName: string | null }>(await rest(h, ADMIN).call('contacts.get', { id: row?.contact_id }), 'reading the Contact');
    };
    h.fakes.relay.refuseNext(403, 'Profiles need an Approved install.', 1, 'level');
    const refused = await said(fresh('first hello'));
    h.fakes.relay.garbleNext(1);
    let silent: { firstName: string | null; lastName: string | null };
    try {
      silent = await said(fresh('second hello'));
    } finally {
      h.fakes.relay.garbleNext(0);
    }
    const named = await said(fresh('third hello'));
    const nameless = (c: { firstName: string | null; lastName: string | null }) => (c.firstName === null || c.firstName === '' || c.firstName === person) && c.lastName === null;
    expect({ refused: nameless(refused), silent: nameless(silent), named: [named.firstName, named.lastName] }).toEqual({ refused: true, silent: true, named: ['Emmy', 'Noether'] });
  }, 300_000);
});
