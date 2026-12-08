// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, USER, V, channelAccount, smsTo, texted, without } from '../_support/messaging.ts';
import { READ_MONEY, charged, wallet } from '../_support/phone.ts';
import { C, OWNER, ada, call, done, forbidden, mentions, refused, rest, withRole, ident } from '../_support/steps.ts';

function jpg(bytes: number): string {
  const b = Buffer.alloc(bytes, 0x20);
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = 0xff;
  return b.toString('base64');
}

async function upload(h: Harness, conversationId: string, fileName: string, contentType: string, contentBase64: string) {
  return call(rest(h, USER), V.Upload, { conversationId, fileName, contentType, contentBase64, channel: 'mms' });
}

const MMS = [...ACCOUNT_TOOLS, ...READ_TOOLS, 'contacts.create', 'conversations.attachments.upload'];

export const uses: BindingFile['uses'] = {
  'phone.mms.ac1': [...MMS, ...READ_MONEY],
  'phone.mms.ac2': [...MMS, 'conversations.messages.get'],
  'phone.mms.ac3': MMS,
  'phone.mms.ac4': MMS,
};

export default {
  'phone.mms.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    const { conversation } = await texted(h, expect, a, 'send me the photo');
    const file = expect.done<{ id: string }>(await upload(h, conversation.id, 'photo.jpg', 'image/jpeg', jpg(400 * 1024)), 'uploading a 400 KB JPG');
    const before = await wallet(h, expect);
    const mark = h.fakes.sms.sent.length;
    await done(expect, rest(h, USER), V.Send, { contactId: a.id, channel: 'mms', channelAccountId: main.id, attachmentIds: [file.id], body: '' }, 'sending Ada the JPG');
    const got = smsTo(h, mark, ident(h, '+12025550143'));
    expect.equal(got.length, 1, 'the fake SMS provider receives one message');
    expect.equal((got[0] as { media?: unknown[] } | undefined)?.media?.length, 1, 'an MMS with the image');
    await charged(h, expect, before, 'the MMS to be charged');
  },
  'phone.mms.ac2': async ({ h, expect }) => {
    const uk = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Robin', phone: '+4915112345678' }, 'adding a Contact with a German mobile');
    const main = await channelAccount(h, expect, 'Acme main number');
    const { conversation } = await texted(h, expect, { id: uk.id, phone: '+4915112345678' }, 'a photo please');
    const file = expect.done<{ id: string }>(await upload(h, conversation.id, 'photo.jpg', 'image/jpeg', jpg(200 * 1024)), 'uploading a JPG');
    const mark = h.fakes.sms.sent.length;
    const sent = await done(expect, rest(h, USER), V.Send, { contactId: uk.id, channel: 'mms', channelAccountId: main.id, attachmentIds: [file.id], body: '' }, 'sending the German mobile a JPG');
    const got = smsTo(h, mark, '+4915112345678');
    expect.equal(got.length, 1, 'one text reaches the fake SMS provider');
    expect.ok(!(got[0] as { media?: unknown[] } | undefined)?.media?.length && /https:\/\/\S+/.test(got[0]?.body ?? ''), 'an SMS with a short-lived link to the image');
    mentions(expect, sent.statusDetail ?? '', ['link'], 'the conversation says it went as a link');
  },
  'phone.mms.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    const { conversation } = await texted(h, expect, a, 'can you send the video');
    const mark = h.fakes.sms.sent.length;
    const up = await upload(h, conversation.id, 'clip.mp4', 'video/mp4', Buffer.alloc(8 * 1024 * 1024, 0x20).toString('base64'));
    let message: string;
    if (!up.ok) message = refused(expect, up, 'invalid_input', 'attaching an 8 MB video for MMS', 'contentBase64');
    else {
      const id = (up.data as { id: string }).id;
      message = refused(expect, await call(rest(h, USER), V.Send, { contactId: a.id, channel: 'mms', channelAccountId: main.id, attachmentIds: [id] }), 'invalid_input', 'sending an 8 MB video', 'attachmentIds');
    }
    mentions(expect, message, ['5 MB'], 'the error names the 5 MB limit');
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing is sent');
  },
  'phone.mms.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    const { conversation } = await texted(h, expect, a, 'photo?');
    const mark = h.fakes.sms.sent.length;
    await withRole(h, USER, without('conversations', ['send']), async () => {
      const up = await upload(h, conversation.id, 'photo.jpg', 'image/jpeg', jpg(10 * 1024));
      if (!up.ok) forbidden(expect, up, 'uploading without send in Conversations');
      else forbidden(expect, await call(rest(h, USER), V.Send, { contactId: a.id, channel: 'mms', channelAccountId: main.id, attachmentIds: [(up.data as { id: string }).id] }), 'sending a JPG without send');
    });
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing is sent');
  },
} satisfies Bindings;
