// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { asRole, field, ok, OWNER, rest as restIn, STAFF_ACTIONS } from './attack-records.ts';
import { connectNumber, connectPage, externalIdOf, messengerBody, metaHeaders, postEvent, secretOf, textIn } from './attack-conversations.ts';
import { SAM_MAILBOX, adaAt, arrives, bootMailSync, connected, fake, stamp } from './attack-mail-sync.ts';

let h: Harness;
const rest = (who: string, place: string | null = 'Acme'): Driver => restIn(h, who, place);

interface Hit {
  kind: string;
  id: string;
  name: string;
  snippet: string | null;
}
interface MessageHit {
  messageId: string;
  conversationId: string;
  contactId: string;
  channel: string;
  snippet: string;
  at: string;
}
interface MessageHits {
  hits: MessageHit[];
  count: number;
}

const word = (stem: string) => `${stem}${stamp().replace(/[^a-z]/g, '')}`;

const searchFor = async (d: Driver, q: string): Promise<{ hits: Hit[] } & Record<string, unknown>> => ok(await d.call('search.query', { q }), `searching '${q}'`);
const messages = async (d: Driver, input: Record<string, unknown>): Promise<MessageHits> => ok(await d.call('conversations.search', input), `searching messages ${JSON.stringify(input)}`);

beforeAll(async () => {
  h = await bootMailSync();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('the search box follows the first rule', () => {
  let secret: { key: string };
  let ada: string;
  let bob: string;
  const VAULT = word('quasar');
  const ADA = word('lovelace');
  const BOB = word('bobbington');

  beforeAll(async () => {
    secret = await field(h, { name: `Vault code ${newId().slice(-6)}`, type: 'text' });
    ada = ok<{ id: string }>(await rest(OWNER).call('contacts.create', { firstName: 'Ada', lastName: ADA, email: `${ADA}@example.com`, fields: { [secret.key]: VAULT } }), 'Ada, whose Vault code is hidden from some').id;
    bob = ok<{ id: string }>(await rest(OWNER).call('contacts.create', { firstName: 'Bob', lastName: BOB, email: `${BOB}@example.com`, ownerId: h.world.user('Sam').id }), "Bob, Sam's").id;
  });

  it("matches no hidden field's value, typed exactly or with a typo, and shows no snippet of it, while an Admin finds it", async () => {
    expect((await searchFor(rest('Acme Admin'), VAULT)).hits.map((x) => x.id), 'the Admin').toContain(ada);
    const seen = await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS }, hiddenFields: [secret.key] }, async () => ({
      exact: (await searchFor(rest('Kim'), VAULT)).hits.map((x) => x.id),
      typo: (await searchFor(rest('Kim'), VAULT.slice(0, 3) + VAULT.slice(4))).hits.map((x) => x.id),
      byName: JSON.stringify(await searchFor(rest('Kim'), ADA)),
    }));
    expect({ exact: seen.exact, typo: seen.typo }).toEqual({ exact: [], typo: [] });
    expect(seen.byName.includes(VAULT), 'the hidden value in any part of the answer for Ada').toBe(false);
  });

  it('shows a User with "assigned to me only" no Contact they neither own nor follow, and no count of them', async () => {
    const answer = await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS }, onlyAssigned: true }, () => searchFor(rest('Kim'), `${BOB}@example.com`));
    expect(answer).toEqual({ hits: [] });
    expect((await searchFor(rest('Sam'), BOB)).hits.map((x) => x.id), 'Sam, who owns Bob').toContain(bob);
  });

  it("shows no Sub-account another's Contacts", async () => {
    expect((await searchFor(rest('Lee', 'Birch'), ADA)).hits, 'Lee in Birch').toEqual([]);
    expect((await searchFor(rest('Birch Admin', 'Birch'), `${ADA}@example.com`)).hits, "Birch's Admin").toEqual([]);
  });

  it(
    'regression: the search box at Account scope finds Records across the Sub-accounts the caller reaches, and only those: Lee (Birch and Cedar) finds Birch\'s and Cedar\'s, not Acme\'s',
    async () => {
      const shared = word('cartographer');
      const made: Record<string, string> = {};
      for (const place of ['Acme', 'Birch', 'Cedar']) {
        made[place] = ok<{ id: string }>(await restIn(h, OWNER, place).call('contacts.create', { firstName: 'Map', lastName: shared, email: `${shared}.${place.toLowerCase()}@example.com` }), `one in ${place}`).id;
      }
      const owner = (await searchFor(rest(OWNER, null), shared)).hits.map((x) => x.id).sort();
      const lee = (await searchFor(rest('Lee', null), shared)).hits.map((x) => x.id).sort();
      expect({ owner, lee }).toEqual({ owner: [made['Acme'], made['Birch'], made['Cedar']].sort(), lee: [made['Birch'], made['Cedar']].sort() });
    },
  );
});

describe('message search: typos, Channel and date, and Roles', () => {
  let ada: { id: string; phone: string };
  let sms: string;
  let facebook: string;
  const INVOICE = word('invoicex');
  let before: string;

  beforeAll(async () => {
    const number = await connectNumber(h, 'Acme');
    const phoneNumber = `+1312${String(5_000_000 + Math.floor(Math.random() * 999_999)).padStart(7, '0')}`;
    ada = { id: ok<{ id: string }>(await rest(OWNER).call('contacts.create', { firstName: 'Ada', lastName: 'Texter', phone: phoneNumber }), 'Ada').id, phone: phoneNumber };
    before = new Date(h.clock.now() - 1000).toISOString();
    expect(await textIn(h, ada.phone, number.number, `is the ${INVOICE} ready`), 'Ada texts Acme').toBe(200);
    const page = await connectPage(h, 'Acme');
    const body = messengerBody([{ page: externalIdOf(h, 'facebook', page.page), from: `fan-${stamp()}`, body: `a question about the ${INVOICE}` }]);
    expect((await postEvent(h, body, metaHeaders(secretOf(h, 'facebook', page.page), body))).status, 'a fan writes on Facebook').toBe(200);
    await h.clock.advance(1_000);
    const found = await messages(rest(OWNER), { q: INVOICE });
    sms = found.hits.find((x) => x.channel === 'sms')?.messageId ?? '';
    facebook = found.hits.find((x) => x.channel === 'facebook')?.messageId ?? '';
  });

  it('finds a message with a typo, and narrows by Channel and by date', async () => {
    const typo = INVOICE.slice(0, 4) + INVOICE.slice(5);
    expect(sms !== '' && facebook !== '', 'both messages were filed').toBe(true);
    const all = await messages(rest('Sam'), { q: typo });
    expect(all.hits.map((x) => x.messageId).sort(), `'${typo}'`).toEqual([sms, facebook].sort());
    expect((await messages(rest('Sam'), { q: typo, channel: 'sms' })).hits.map((x) => x.messageId), 'on SMS only').toEqual([sms]);
    expect(await messages(rest('Sam'), { q: INVOICE, to: before }), 'before either was sent').toEqual({ hits: [], count: 0, cursor: null });
    expect((await messages(rest('Sam'), { q: INVOICE, from: before })).count, 'since').toBe(2);
  });

  it('follows Roles: no hit or count of a message a User may not see, nor of another Sub-account\'s, nor of a private mailbox\'s mail', async () => {
    const assigned = await asRole(h, 'Kim', { rights: { conversations: STAFF_ACTIONS, contacts: STAFF_ACTIONS }, onlyAssigned: true }, () => messages(rest('Kim'), { q: INVOICE }));
    expect(assigned, 'Kim, assigned to her only').toEqual({ hits: [], count: 0, cursor: null });
    expect(await messages(rest('Birch Admin', 'Birch'), { q: INVOICE }), "Birch's Admin").toEqual({ hits: [], count: 0, cursor: null });
    const mailbox = await connected(h, 'Sam', 'gmail', SAM_MAILBOX);
    expect(mailbox.visibility, "Sam's mailbox is private").toBe('private');
    const sender = await adaAt(h);
    const renewal = word('renewal');
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: sender.address, subject: `contract ${renewal}`, text: `about the ${renewal}` });
    await arrives(h, sender.id, 'Sam', renewal);
    expect((await messages(rest('Sam'), { q: renewal })).count, 'Sam finds his own mail').toBeGreaterThan(0);
    expect(await messages(rest('Kim'), { q: renewal }), 'Kim').toEqual({ hits: [], count: 0, cursor: null });
    expect(await messages(rest('Acme Admin'), { q: renewal }), "Acme's Admin").toEqual({ hits: [], count: 0, cursor: null });
  });
});
