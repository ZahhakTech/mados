// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { MAILBOX_TOOLS, mailToSam, mailbox } from '../_support/email.ts';
import { KIM, TEXTED_TOOLS, USER, V, channelAccount, conversationsOf, fresh, textIn, texted, without } from '../_support/messaging.ts';
import { P } from '../_support/phone.ts';
import { ADMIN, R, call, done, forbidden, ident, mentions, open, poll, refused, rest, withRole } from '../_support/steps.ts';
import { developerApp, install, listedForApproval, waits } from '../_support/platform.ts';
import { person, talker } from './people.ts';

export const uses: BindingFile['uses'] = {
  'conversations.export.ac1': [...TEXTED_TOOLS, 'conversations.send', 'calls.log'],
  'conversations.export.ac2': [...TEXTED_TOOLS],
  'conversations.export.ac3': [...TEXTED_TOOLS],
  'conversations.export.ac4': [...TEXTED_TOOLS, 'approvals.list'],
  'conversations.export.ac5': [...TEXTED_TOOLS, 'developer-apps.create', 'apps.install'],
  'conversations.export.ac6': [...TEXTED_TOOLS, ...MAILBOX_TOOLS],
};

export default {
  'conversations.export.ac5': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const dev = await developerApp(h, expect, 'archiver', ['contacts.view', 'conversations.view', 'conversations.export']);
    const { driver } = await install(h, expect, rest(h, ADMIN), dev.developerApp.id, { scopes: ['contacts.view', 'conversations.view'] });
    const outcome = await call(driver, V.Export, { conversationIds: [conversation.id], format: 'csv' });
    forbidden(expect, outcome, "the App exporting Ada's conversation through REST without the export scope");
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['export'], 'the refusal names the missing scope');
  },
  'conversations.export.ac1': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    const sam = rest(h, USER);
    for (let i = 1; i < 30; i++) await done(expect, sam, V.Send, { conversationId: conversation.id, channel: 'sms', body: `Update ${i} on your order` }, `sending SMS ${i + 1} of 30`);
    for (const [i, direction] of (['outbound', 'inbound'] as const).entries()) {
      await done(expect, sam, P.CallLog, { contactId: contact.id, direction, at: new Date(Date.now() - (i + 1) * 60_000).toISOString(), durationSeconds: 90 }, `logging call ${i + 1} of 2`);
    }
    const ids = (await conversationsOf(h, expect, contact.id)).map((c) => c.id);
    const file = await done(expect, sam, V.Export, { conversationIds: ids, format: 'pdf' }, "exporting Ada's conversation as a PDF");
    expect.equal(file.entryCount, 32, 'the PDF lists all 32 entries');
    const life = (Date.parse(file.expiresAt) - Date.now()) / 1000;
    expect.ok(life > 0 && life <= R.FILE_LINK_MAX_SECONDS, `it is shared through a short-lived link (${life}s)`);
    const response = await open(h, file.url);
    expect.equal(response.status, 200, 'the link opens');
    expect.ok((response.headers.get('content-type') ?? '').includes('pdf'), 'as a PDF');
  },
  'conversations.export.ac2': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    await withRole(h, USER, without('conversations', ['export']), async () => {
      forbidden(expect, await call(rest(h, USER), V.Export, { conversationIds: [conversation.id], format: 'pdf' }), 'exporting without export in Conversations');
    });
  },
  'conversations.export.ac3': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    refused(expect, await call(rest(h, USER), V.Export, { conversationIds: [conversation.id], format: 'csv', from: '2026-10-31', to: '2026-10-01' }), 'invalid_input', 'a date range that ends before it starts', 'to');
  },
  'conversations.export.ac4': async ({ h, expect }) => {
    await channelAccount(h, expect, 'Acme main number');
    const from = Array.from({ length: 300 }, (_, i) => ident(h, `+1202555${String(3000 + i)}`));
    for (let i = 0; i < from.length; i += 10) {
      await Promise.all(from.slice(i, i + 10).map((phone) => textIn(h, expect, { from: phone, body: fresh('Is the shop open today?') }, `${phone} texts Acme`)));
    }
    const ids = await poll(async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await done(expect, rest(h, ADMIN), V.ConversationList, { limit: 100, ...(cursor === undefined ? {} : { cursor }) }, "Acme's conversations");
        seen.push(...page.conversations.map((c) => c.id));
        cursor = page.cursor ?? undefined;
      } while (cursor !== undefined && seen.length < 1000);
      return seen.length >= 300 ? seen : null;
    }, 'Acme having 300 conversations', 60_000);
    const exports = async () =>
      Number((await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM owned_files WHERE sub_account_id = $1 AND owner_kind = 'conversation-export'", [h.world.subAccount('Acme').id])).rows[0]?.n ?? 0);
    const before = await exports();
    const assistant = h.assistant(USER, { subAccount: 'Acme', tools: ['conversations.list', 'conversations.export'] }).driver('mcp');
    const id = waits(expect, await call(assistant, V.Export, { conversationIds: ids.slice(0, 1000), format: 'csv' }), `the assistant exporting all ${ids.length} of Acme's conversations`);
    await listedForApproval(h, expect, id);
    expect.equal(await exports(), before, 'no export file exists until someone approves');
  },
  'conversations.export.ac6': async ({ h, expect }) => {
    await mailbox(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const text = fresh('Order question by text');
    await texted(h, expect, ada, text);
    const subject = fresh('Private renewal terms');
    await mailToSam(h, expect, ada.id, ada.email ?? '', subject);
    const ids = (await conversationsOf(h, expect, ada.id, KIM)).map((c) => c.id);
    const file = await done(expect, rest(h, KIM), V.Export, { conversationIds: ids, format: 'csv' }, "Kim exports Ada's conversation");
    const csv = await (await open(h, file.url)).text();
    expect.ok(csv.includes(text), 'the export holds the text Kim may see');
    expect.ok(!csv.includes(subject), "the export leaves out Sam's private email");
  },
} satisfies Bindings;
