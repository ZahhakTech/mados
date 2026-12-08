// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import {
  KIM, M, MISSING, USER, asKim, asMissing, call, community, done, forbidden, loggedBy, mailsTo, member, rest, settle, without, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.communities.create', 'memberships.communities.join', 'memberships.live.start', 'memberships.live.join',
];

export const uses: BindingFile['uses'] = {
  'memberships.live.host.ac1': BASE,
  'memberships.live.host.ac2': BASE,
  'memberships.live.host.ac3': BASE,
  'memberships.live.host.ac4': [...BASE, 'memberships.live.end', 'memberships.live.get', 'memberships.videos.get'],
  'memberships.live.host.ac5': BASE,
  'memberships.live.host.ac7': BASE,
};

export const pending: BindingFile['pending'] = {
  'memberships.live.host.ac6': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
};

async function studio(h: Harness, expect: Expect, names: readonly string[]) {
  const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
  const members: SignedIn[] = [];
  for (const [i, name] of names.entries()) {
    const m = await member(h, expect, name, i === 0 ? {} : { open: false });
    await done(expect, m.d, M.CommunitiesJoin, { id: group.id }, `${name} joining 'Studio'`);
    members.push(m);
  }
  return { group, members };
}

const live = (h: Harness, expect: Expect, communityId: string, record = false) =>
  done(expect, rest(h, KIM), M.LiveStart, { title: 'Sunday stretch', communityId, record }, "Kim going live for 'Studio'");

export default {
  'memberships.live.host.ac1': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const session = await live(h, expect, group.id);
    const joined = await done(expect, ada.d, M.LiveJoin, { id: session.id }, 'Ada joining from the portal');
    const kimIn = await h.fakes.rooms.join(session.joinToken);
    const adaIn = await h.fakes.rooms.join(joined.joinToken);
    expect.equal(adaIn.room, kimIn.room, 'both are in the same room');
    const room = h.fakes.rooms.get(kimIn.room);
    expect.ok([kimIn.identity, adaIn.identity].every((id) => room.participants.some((p) => p.identity === id)), 'both see and hear each other');
    await h.fakes.rooms.speak(kimIn.room, 'Welcome, Ada!', kimIn.identity);
    await h.fakes.rooms.speak(kimIn.room, 'Hi Kim!', adaIn.identity);
    expect.ok(['Welcome, Ada!', 'Hi Kim!'].every((w) => room.transcript.some((u) => u.words === w)), 'and the chat works');
    await loggedBy(h, expect, session.id, KIM, 'the session');
  },
  'memberships.live.host.ac2': async ({ h, expect }) => {
    const { group } = await studio(h, expect, ['Ada Lovelace']);
    const session = await live(h, expect, group.id);
    const bob = await member(h, expect, 'Bob', { open: false });
    const tried = await call(bob.d, M.LiveJoin, { id: session.id });
    expect.ok(!tried.ok && !JSON.stringify(tried).includes('joinToken'), `Bob, not in 'Studio', opening the forwarded room link is refused (${JSON.stringify(tried).slice(0, 160)})`);
  },
  'memberships.live.host.ac3': async ({ h, expect }) => {
    const { group } = await studio(h, expect, ['Ada Lovelace']);
    const rooms = h.fakes.rooms.rooms.length;
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.LiveStart, { title: 'Sunday stretch', communityId: group.id }), "starting a live session for 'Studio'"));
    expect.equal(h.fakes.rooms.rooms.length, rooms, 'no room opens');
  },
  'memberships.live.host.ac4': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const session = await live(h, expect, group.id, true);
    const kimIn = await h.fakes.rooms.join(session.joinToken);
    expect.equal(h.fakes.rooms.get(kimIn.room).recording, true, 'everyone sees the recording notice while it runs');
    await h.clock.advance(10 * 60_000);
    const joined = await done(expect, ada.d, M.LiveJoin, { id: session.id }, 'Ada joining 10 minutes after the recording starts');
    expect.equal(joined.recordingNotice, true, 'Ada sees it as she joins');
    await done(expect, rest(h, KIM), M.LiveEnd, { id: session.id }, 'Kim ending the session');
    await settle(h);
    const ended = await done(expect, rest(h, USER), M.LiveGet, { id: session.id }, 'reading the session');
    const videoId = ended.recordingVideoId ?? MISSING;
    const video = await done(expect, rest(h, USER), M.VideosGet, { id: videoId }, 'reading its recording');
    expect.equal(video.status, 'ready', 'the recording becomes a ready video');
  },
  'memberships.live.host.ac5': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const rooms = h.fakes.rooms.rooms.length;
    const mails = h.fakes.email.sent.length;
    const texts = h.fakes.sms.sent.length;
    h.fakes.rooms.unreachable(true);
    try {
      const tried = await call(rest(h, KIM), M.LiveStart, { title: 'Sunday stretch', communityId: group.id });
      expect.ok(!tried.ok, `the start fails (${JSON.stringify(tried).slice(0, 200)})`);
      const message = tried.ok ? '' : tried.error.message;
      expect.ok(!tried.ok && tried.error.code !== 'internal' && message.length > 0 && !/ECONNREFUSED|stack|undefined|\bat \S+\(/i.test(message), `with a plain error (${message})`);
      expect.ok(!JSON.stringify(tried).includes('joinToken'), 'and no room to join');
    } finally {
      h.fakes.rooms.unreachable(false);
    }
    await settle(h);
    expect.equal(h.fakes.rooms.rooms.length, rooms, 'no room opened');
    const email = ada.contact.email ?? '';
    expect.equal(mailsTo(h, email, mails).length, 0, 'no Member is emailed that the session began');
    expect.equal(h.fakes.sms.sent.slice(texts).length, 0, 'or texted');
  },
  'memberships.live.host.ac7': async ({ h, expect }) => {
    const { group } = await studio(h, expect, ['Ada Lovelace']);
    const session = await live(h, expect, group.id);
    const zygmunt = await member(h, expect, 'Zygmunt');
    asMissing(expect, await call(zygmunt.d, M.LiveJoin, { id: session.id }), await call(zygmunt.d, M.LiveJoin, { id: MISSING }), "Zygmunt opening the room's link");
  },
} satisfies Bindings;
