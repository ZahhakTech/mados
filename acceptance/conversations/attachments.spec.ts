// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake, type Media } from '../_support/fakes.ts';
import { KIM, TEXTED_TOOLS, USER, V, channelAccount, fresh, numberOf, waitFor, without, type Message } from '../_support/messaging.ts';
import { BIRCH_ADMIN, PDF, R, call, done, mentions, poll, refused, rest, withRole, forbidden } from '../_support/steps.ts';
import { person, talker } from './people.ts';

function jpeg(kb: number): string {
  const bytes = Buffer.alloc(kb * 1024);
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  bytes.set([0xff, 0xd9], bytes.length - 2);
  return bytes.toString('base64');
}

async function mmsIn(h: Harness, expect: Expect, contact: { id: string; phone: string | null }, media: Media[], who = USER): Promise<Message> {
  if (!contact.phone) throw new Error('the Contact has no phone');
  await channelAccount(h, expect, 'Acme main number');
  const body = fresh('see attached');
  const result = await fake(h, 'sms').receive({ from: contact.phone, to: numberOf('Acme main number'), body, media });
  expect.ok(result.status >= 200 && result.status < 300, `the API accepted the MMS webhook (status ${result.status})`);
  return (await waitFor(h, expect, contact.id, (m) => m.direction === 'inbound' && m.body === body, `the MMS '${body}'`, 10_000, who)).message;
}

async function filed(h: Harness, expect: Expect, id: string, who = USER): Promise<Message> {
  return poll(async () => {
    const message = await done(expect, rest(h, who), V.MessageGet, { id }, 'reading the message');
    const first = message.attachments[0];
    return first && (first.fileId !== null || first.blocked) ? message : null;
  }, 'the file to be scanned and filed');
}

async function files(h: Harness, expect: Expect, contactId: string, who = USER) {
  return (await done(expect, rest(h, who), R.FileList, { recordId: contactId }, "listing the Contact's files")).files;
}

const INBOUND = [...TEXTED_TOOLS, 'conversations.messages.get'];

export const uses: BindingFile['uses'] = {
  'conversations.attachments.ac1': [...TEXTED_TOOLS, 'records.files.list'],
  'conversations.attachments.ac2': [...INBOUND, 'records.files.list'],
  'conversations.attachments.ac3': [...TEXTED_TOOLS],
  'conversations.attachments.ac4': [...INBOUND, 'records.files.list'],
  'conversations.attachments.ac5': [...INBOUND],
  'conversations.attachments.ac6': [...TEXTED_TOOLS, 'records.files.list'],
  'conversations.attachments.ac7': [...INBOUND],
};

export default {
  'conversations.attachments.ac1': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    const sam = rest(h, USER);
    const image = await done(expect, sam, V.Upload, { conversationId: conversation.id, fileName: 'order.jpg', contentType: 'image/jpeg', contentBase64: jpeg(200), channel: 'sms' }, 'uploading a 200 KB JPG');
    expect.equal(image.blocked, false, 'the scan passes the image');
    const mark = h.fakes.sms.sent.length;
    await done(expect, sam, V.Send, { conversationId: conversation.id, channel: 'sms', attachmentIds: [image.id] }, 'sending Ada the image');
    const sent = await poll(async () => {
      const found = fake(h, 'sms').sent.slice(mark).filter((m) => m.to === contact.phone);
      return found.length ? found : null;
    }, 'the MMS at the fake provider');
    expect.equal(sent.length, 1, 'the fake SMS provider receives one message');
    expect.equal(sent[0]?.media?.map((m) => m.contentType), ['image/jpeg'], 'an MMS carrying the image');
    await poll(async () => ((await files(h, expect, contact.id)).some((f) => f.name === 'order.jpg') ? true : null), "the image in Ada's files");
  },
  'conversations.attachments.ac2': async ({ h, expect }) => {
    const contact = await person(h, expect);
    const message = await filed(h, expect, (await mmsIn(h, expect, contact, [{ fileName: 'receipt.pdf', contentType: 'application/pdf', contentBase64: PDF }])).id);
    const pdf = message.attachments[0];
    expect.ok(pdf && !pdf.blocked && pdf.contentType === 'application/pdf' && pdf.fileName === 'receipt.pdf', 'the PDF shows inline in the conversation');
    const kept = (await files(h, expect, contact.id)).find((f) => f.id === pdf?.fileId);
    expect.ok(kept, "the PDF is filed in Ada's files");
    expect.equal(kept?.name, 'receipt.pdf', 'under its own name');
  },
  'conversations.attachments.ac3': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const sam = rest(h, USER);
    const mark = h.fakes.sms.sent.length;
    const video = Buffer.alloc(30 * 1024 * 1024).toString('base64');
    const upload = await call(sam, V.Upload, { conversationId: conversation.id, fileName: 'tour.mp4', contentType: 'video/mp4', contentBase64: video, channel: 'sms' });
    let message: string;
    if (!upload.ok) {
      message = refused(expect, upload, 'invalid_input', 'uploading a 30 MB video for SMS', 'contentBase64');
    } else {
      const attachment = V.Upload.output.parse(upload.data);
      message = refused(expect, await call(sam, V.Send, { conversationId: conversation.id, channel: 'sms', attachmentIds: [attachment.id] }), 'invalid_input', 'sending a 30 MB video by SMS', 'attachmentIds');
    }
    mentions(expect, message, ['MMS'], 'the error names the size limit for MMS');
    expect.ok(/\d/.test(message), `the error gives the limit: ${message}`);
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing is sent');
  },
  'conversations.attachments.ac4': async ({ h, expect }) => {
    const contact = await person(h, expect);
    const message = await filed(h, expect, (await mmsIn(h, expect, contact, [{ fileName: 'invoice.pdf', contentType: 'application/pdf', contentBase64: PDF, infected: true }])).id);
    expect.equal(message.attachments.map((a) => [a.blocked, a.fileId]), [[true, null]], 'the message shows that a file was blocked, and it is not filed');
    expect.ok(!(await files(h, expect, contact.id)).some((f) => f.name === 'invoice.pdf'), "the file is not in Ada's files");
  },
  'conversations.attachments.ac5': async ({ h, expect }) => {
    const bob = await person(h, expect, 'Bob');
    const message = await filed(h, expect, (await mmsIn(h, expect, bob, [{ fileName: 'bob.pdf', contentType: 'application/pdf', contentBase64: PDF }])).id);
    const fileId = message.attachments[0]?.fileId;
    if (!fileId) throw new Error('the PDF was not filed');
    expect.done(await call(rest(h, USER), R.FileLink, { fileId }), 'Sam can link to the PDF');
    await withRole(h, KIM, 'assigned', async () => {
      refused(expect, await call(rest(h, KIM), R.FileLink, { fileId }), 'not_found', 'Kim, who does not own Bob, asks for a link to his PDF');
    });
  },
  'conversations.attachments.ac6': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    const before = (await files(h, expect, contact.id)).length;
    await withRole(h, USER, without('conversations', ['send']), async () => {
      forbidden(expect, await call(rest(h, USER), V.Upload, { conversationId: conversation.id, fileName: 'note.pdf', contentType: 'application/pdf', contentBase64: PDF }), 'uploading without send in Conversations');
    });
    expect.equal((await files(h, expect, contact.id)).length, before, 'nothing is stored');
  },
  'conversations.attachments.ac7': async ({ h, expect }) => {
    const contact = await person(h, expect);
    const message = await filed(h, expect, (await mmsIn(h, expect, contact, [{ fileName: 'acme-only.pdf', contentType: 'application/pdf', contentBase64: PDF }])).id);
    const fileId = message.attachments[0]?.fileId;
    if (!fileId) throw new Error('the PDF was not filed');
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), R.FileLink, { fileId }), 'not_found', "the Admin of Birch asks for a link to Ada's PDF");
  },
} satisfies Bindings;
