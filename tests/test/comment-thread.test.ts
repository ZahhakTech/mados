// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, connectPage, fresh, ok, rest, stored } from './attack-conversations.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Message {
  id: string;
  conversationId: string;
  contactId: string;
  direction: string;
  body: string;
  comment: { postId: string; hidden: boolean; privateReplyId: string | null } | null;
  commentReply: 'public' | 'private' | null;
  inReplyTo: { kind: string; externalId: string } | null;
}

const owner = () => rest(h, OWNER, 'Acme');
const digits = (n: number): string => String(10 ** (n - 1) + Math.floor(Math.random() * 9 * 10 ** (n - 1)));
const person = (): string => digits(16);

async function writes(network: 'facebook' | 'instagram' | 'tiktok', account: string, from: string, postId?: string): Promise<{ id: string; conversationId: string; contactId: string; externalId: string; body: string }> {
  const body = fresh(postId === undefined ? 'Do you deliver?' : 'How much is it?');
  expect((await h.fakes[network].receive({ account, from, body, ...(postId === undefined ? {} : { kind: 'comment' as const, postId }) })).status).toBe(200);
  const [row] = await stored(h, body);
  if (!row) throw new Error(`"${body}" was not kept`);
  return { id: row.id, conversationId: row.conversation_id, contactId: row.contact_id, externalId: row.external_id ?? '', body };
}
const read = async (id: string): Promise<Message> => ok<Message>(await owner().call('conversations.messages.get', { id }), 'reading the entry');
const send = async (input: Record<string, unknown>): Promise<Message> => {
  const sent = ok<Message>(await owner().call('conversations.send', input), 'sending');
  await h.engine?.settle();
  return sent;
};

describe("a person's comments, direct messages and every reply are one conversation", () => {
  for (const network of ['facebook', 'instagram'] as const) {
    it(`on ${network === 'facebook' ? 'a Facebook Page' : 'an Instagram account'}: a direct message, comments on two posts, a public reply to the older comment and a private reply to the newer, and the person's answer, each in one conversation, each comment keeping its post`, async () => {
      const account = (await connectPage(h, 'Acme', network)).page;
      const from = person();
      const [postA, postB] = network === 'facebook' ? [`${digits(15)}_${digits(16)}`, `${digits(15)}_${digits(16)}`] : [digits(17), digits(17)];
      const dm = await writes(network, account, from);
      const older = await writes(network, account, from, postA);
      const newer = await writes(network, account, from, postB);
      expect({ older: older.conversationId === dm.conversationId, newer: newer.conversationId === dm.conversationId, contact: older.contactId === dm.contactId && newer.contactId === dm.contactId }).toEqual({ older: true, newer: true, contact: true });
      expect([(await read(older.id)).comment?.postId, (await read(newer.id)).comment?.postId]).toEqual([postA, postB]);

      const before = h.fakes[network].sent.length;
      const publicly = await send({ conversationId: dm.conversationId, body: fresh('It is 20 USD'), reply: 'public', commentId: older.id });
      const privately = await send({ conversationId: dm.conversationId, body: fresh('Sent you the details'), reply: 'private', commentId: newer.id });
      expect(h.fakes[network].sent.slice(before).map((s) => [s.reply, s.to])).toEqual([
        ['public', older.externalId],
        ['private', from],
      ]);
      expect({
        conversations: [publicly.conversationId, privately.conversationId].every((c) => c === dm.conversationId),
        public: [publicly.commentReply, publicly.inReplyTo?.externalId],
        private: [privately.commentReply, privately.inReplyTo?.externalId],
        olderPrivate: (await read(older.id)).comment?.privateReplyId ?? null,
        newerPrivate: (await read(newer.id)).comment?.privateReplyId,
      }).toEqual({ conversations: true, public: ['public', older.externalId], private: ['private', newer.externalId], olderPrivate: null, newerPrivate: privately.id });

      const answer = await writes(network, account, h.fakes[network].directId(from));
      expect({ conversation: answer.conversationId === dm.conversationId, contact: answer.contactId === dm.contactId }).toEqual({ conversation: true, contact: true });
      const listed = ok<{ conversations: { id: string }[] }>(await owner().call('conversations.list', { filter: { contactId: dm.contactId } }), 'listing their conversations');
      expect(listed.conversations.map((c) => c.id)).toEqual([dm.conversationId]);
    }, 180_000);
  }

  it('a comment from someone who never wrote before starts their conversation, which their next comment and direct message join; hiding one comment leaves the other as it was', async () => {
    const account = (await connectPage(h, 'Acme', 'facebook')).page;
    const from = person();
    const first = await writes('facebook', account, from, `${digits(15)}_${digits(16)}`);
    const second = await writes('facebook', account, from, `${digits(15)}_${digits(16)}`);
    const dm = await writes('facebook', account, from);
    expect([second.conversationId, dm.conversationId]).toEqual([first.conversationId, first.conversationId]);
    ok(await owner().call('social-comments.hide', { messageId: first.id }), 'hiding the first comment');
    expect([(await read(first.id)).comment?.hidden, (await read(second.id)).comment?.hidden, h.fakes.facebook.hidden(first.externalId), h.fakes.facebook.hidden(second.externalId)]).toEqual([true, false, true, false]);
  }, 180_000);

  it("a TikTok account's comments keep a conversation per post, apart from each other", async () => {
    const account = (await connectPage(h, 'Acme', 'tiktok')).page;
    const from = person();
    const a = await writes('tiktok', account, from, digits(19));
    const b = await writes('tiktok', account, from, digits(19));
    expect(a.contactId).toBe(b.contactId);
    expect(a.conversationId).not.toBe(b.conversationId);
  }, 180_000);
});
