// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { ADMIN, M, MISSING, USER, asMissing, call, community, done, member, mentions, refused, rest, type SignedIn } from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.communities.create', 'memberships.communities.join',
];

export const uses: BindingFile['uses'] = {
  'memberships.community.chat.ac2': [...BASE, 'memberships.blocks.create'],
  'memberships.community.chat.ac3': [...BASE],
  'memberships.community.chat.ac4': [...BASE, 'memberships.communities.update'],
  'memberships.community.chat.ac5': [...BASE],
  'memberships.community.chat.ac6': [...BASE, 'memberships.reports.create', 'memberships.reports.list'],
  'memberships.community.chat.ac7': [...BASE],
};

export const pending: BindingFile['pending'] = {
  'memberships.community.chat.ac1': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
};

async function studio(h: Harness, expect: Expect, names: readonly string[], allowDms = true) {
  const group = await community(h, expect, 'Studio', { joinPolicy: 'open', allowDms });
  const members: SignedIn[] = [];
  for (const [i, name] of names.entries()) {
    const m = await member(h, expect, name, i === 0 ? {} : { open: false });
    await done(expect, m.d, M.CommunitiesJoin, { id: group.id }, `${name} joining 'Studio'`);
    members.push(m);
  }
  return { group, members };
}

const between = async (expect: Expect, m: SignedIn, other: string, what: string) => (await done(expect, m.d, M.DmsList, { withContactId: other }, what)).messages;

export default {
  'memberships.community.chat.ac2': async ({ h, expect }) => {
    const { members } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    await done(expect, ada.d, M.BlocksCreate, { contactId: bob.contact.id }, 'Ada blocking Bob');
    await call(bob.d, M.DmsSend, { toContactId: ada.contact.id, body: 'Why did you block me?' });
    expect.equal((await between(expect, ada, bob.contact.id, "Ada's messages with Bob")).length, 0, 'the message is not delivered, and Ada sees nothing');
  },
  'memberships.community.chat.ac3': async ({ h, expect }) => {
    const { members } = await studio(h, expect, ['Bob']);
    const [bob] = members as [SignedIn];
    const cy = await member(h, expect, 'Cy', { open: false });
    const message = refused(expect, await call(cy.d, M.DmsSend, { toContactId: bob.contact.id, body: 'Hi Bob' }), 'forbidden', 'Cy messaging Bob, with no group in common');
    mentions(expect, message, ['share'], 'she can message only Members of a group they share');
    expect.equal((await between(expect, bob, cy.contact.id, "Bob's messages with Cy")).length, 0, 'nothing is sent');
  },
  'memberships.community.chat.ac4': async ({ h, expect }) => {
    const { members } = await studio(h, expect, ['Ada Lovelace', 'Bob'], false);
    const [ada, bob] = members as [SignedIn, SignedIn];
    const message = refused(expect, await call(ada.d, M.DmsSend, { toContactId: bob.contact.id, body: 'Hi Bob' }), 'forbidden', 'Ada messaging Bob while messages are off');
    mentions(expect, message, ['off'], 'saying messages are off in this group');
    expect.equal((await between(expect, bob, ada.contact.id, "Bob's messages with Ada")).length, 0, 'nothing is sent');
  },
  'memberships.community.chat.ac5': async ({ h, expect }) => {
    const { members } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    await done(expect, ada.d, M.DmsSend, { toContactId: bob.contact.id, body: 'Coffee after class?' }, 'Ada messaging Bob');
    await done(expect, bob.d, M.DmsSend, { toContactId: ada.contact.id, body: 'Sure, at 10' }, 'Bob answering');
    for (const who of [ADMIN, USER]) {
      const tried = await call(rest(h, who), M.DmsList, { withContactId: ada.contact.id });
      expect.ok(!tried.ok, `${who} opening Ada and Bob's messages is refused`);
      expect.ok(!JSON.stringify(tried).includes('Coffee after class'), 'and shows none of them');
    }
  },
  'memberships.community.chat.ac6': async ({ h, expect }) => {
    const { members } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    const thread = ['one: hello', 'two: are you there', 'three: answer me', 'four: you will regret this', 'five: after the report'];
    const sent = [];
    for (const body of thread.slice(0, 4)) sent.push(await done(expect, bob.d, M.DmsSend, { toContactId: ada.contact.id, body }, `Bob writing '${body}'`));
    const reported = sent[3];
    if (!reported) throw new Error('the thread is short');
    await done(expect, ada.d, M.ReportsCreate, { dmId: reported.id, reason: 'harassment' }, "Ada reporting Bob's fourth message");
    await done(expect, bob.d, M.DmsSend, { toContactId: ada.contact.id, body: thread[4] ?? '' }, 'Bob writing again');
    const report = (await done(expect, rest(h, USER), M.ReportsList, {}, 'opening the reports')).reports.find((r) => r.target.kind === 'dm' && r.target.id === reported.id);
    expect.equal(report?.context.map((c) => c.body), thread.slice(1, 4), 'they see the reported message and the two before it');
    const seen = JSON.stringify(report ?? null);
    expect.ok(!seen.includes(thread[0] ?? '?') && !seen.includes(thread[4] ?? '?'), 'and nothing else of the thread');
  },
  'memberships.community.chat.ac7': async ({ h, expect }) => {
    const ada = await member(h, expect, 'Ada Lovelace');
    const zygmunt = await member(h, expect, 'Zygmunt');
    asMissing(expect, await call(zygmunt.d, M.DmsSend, { toContactId: ada.contact.id, body: 'Hello Ada' }), await call(zygmunt.d, M.DmsSend, { toContactId: MISSING, body: 'Hello Ada' }), 'Zygmunt messaging Ada by her Member id');
    expect.equal((await done(expect, ada.d, M.DmsList, {}, "Ada's messages")).messages.length, 0, 'nothing reaches her');
  },
} satisfies Bindings;
