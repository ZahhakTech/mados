// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM, BIRCH_ADMIN, R, ada, bob, call, company, done, forbidden, properties, property, rest, undoLast, userId, withRole, without } from '../_support/crm.ts';
import { TEXTED_TOOLS, V, fresh, freshPhone, texted } from '../_support/messaging.ts';

async function messagesOn(h: Harness, expect: Expect, recordId: string, who = 'Sam', subAccount = 'Acme'): Promise<(string | null)[]> {
  const timeline = await done(expect, rest(h, who, subAccount), R.TimelineList, { recordId, types: ['message'] }, 'reading the timeline');
  return timeline.entries.map((e) => e.refId);
}

async function adaWrote(h: Harness, expect: Expect, about: string) {
  const a = await ada(h, expect, { phone: freshPhone() });
  const { conversation, message } = await texted(h, expect, a, fresh(about));
  return { a, conversation, message };
}

async function thread(h: Harness, conversationId: string) {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
  await page.goto(browser.path('Acme', `conversations/${conversationId}`));
  const pick = async (name: string) => {
    const dialog = page.getByTestId('link-record-dialog');
    await dialog.locator('#link-record').click();
    await page.locator('input[role="combobox"]').fill(name);
    const option = page.getByRole('option').filter({ hasText: name }).first();
    if (!(await option.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false))) {
      const offered = await page.getByRole('listbox').first().innerText().catch(() => '(no list)');
      throw new Error(`the link dialog offers no ${name}: ${offered.slice(0, 300)}`);
    }
    await option.click();
    await dialog.getByTestId('link-record-save').click();
  };
  const toast = (text: string) => page.getByTestId('toast').filter({ hasText: text }).first().waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false);
  return { page, pick, toast };
}

const LINKS = ['records.conversation-links.add', 'records.timeline.list', ...TEXTED_TOOLS];

export const uses: BindingFile['uses'] = {
  'records.conversation.link.ac1': [...LINKS, 'companies.create'],
  'records.conversation.link.ac2': [...LINKS, 'custom-objects.create', 'custom-objects.records.create'],
  'records.conversation.link.ac3': [...LINKS, 'companies.create'],
  'records.conversation.link.ac4': [...LINKS, 'companies.create'],
  'records.conversation.link.ac5': [...LINKS, 'companies.create', 'conversations.delete'],
  'records.conversation.link.ac6': [...LINKS, 'companies.create'],
  'records.conversation.link.ac7': [...LINKS, 'companies.create', 'activity-log.undo'],
};

export default {
  'records.conversation.link.ac1': async ({ h, expect }) => {
    const { a, conversation, message } = await adaWrote(h, expect, 'Where is my Northwind order?');
    const north = await company(h, expect, 'Northwind');
    const { page, pick, toast } = await thread(h, conversation.id);
    await page.getByTestId('conversation-actions').click({ timeout: 20_000 });
    await page.getByTestId('link-conversation').click();
    await pick('Northwind');
    expect.ok(await toast('Conversation linked'), 'linking the conversation to Northwind on the web');
    expect.ok((await messagesOn(h, expect, north.id)).includes(message.id), "the messages show on Northwind's timeline");
    expect.ok((await messagesOn(h, expect, a.id)).includes(message.id), "and still on Ada's");
  },
  'records.conversation.link.ac2': async ({ h, expect }) => {
    const { a, conversation, message } = await adaWrote(h, expect, 'Is 12 Rue Royale still for sale?');
    const props = await properties(h, expect);
    const rue = await property(h, expect, props, '12 Rue Royale');
    const { page, pick, toast } = await thread(h, conversation.id);
    await page.getByTestId('link-message').first().click({ timeout: 20_000 });
    await page.getByTestId('link-kind').click();
    await page.getByTestId(`link-kind-${props.kind}`).click();
    await pick('12 Rue Royale');
    expect.ok(await toast('Message linked'), 'linking her message to 12 Rue Royale on the web');
    expect.ok((await messagesOn(h, expect, rue.id)).includes(message.id), "that message shows on the property's timeline");
    expect.ok((await messagesOn(h, expect, a.id)).includes(message.id), "and still on Ada's");
  },
  'records.conversation.link.ac3': async ({ h, expect }) => {
    const b = await bob(h, expect, { phone: freshPhone() });
    const { conversation, message } = await texted(h, expect, b, fresh('About the Northwind invoice'));
    const north = await company(h, expect, 'Northwind', { ownerId: userId(h, 'Kim') });
    await done(expect, rest(h, 'Sam'), R.ConversationLinkAdd, { conversationId: conversation.id, recordId: north.id }, "linking Bob's conversation to Northwind");
    expect.ok((await messagesOn(h, expect, north.id)).includes(message.id), "Northwind's timeline shows the linked messages to Sam, who may see Bob");
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      expect.ok(!(await messagesOn(h, expect, north.id, 'Kim')).includes(message.id), "Kim, who cannot see Bob, is not shown the linked messages on Northwind");
    });
  },
  'records.conversation.link.ac4': async ({ h, expect }) => {
    const { conversation } = await adaWrote(h, expect, 'Where is my Northwind order?');
    const north = await company(h, expect, 'Northwind');
    await withRole(h, 'Kim', without('companies', ['edit']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.ConversationLinkAdd, { conversationId: conversation.id, recordId: north.id }), `linking it over ${d.surface}`);
    });
    expect.equal(await messagesOn(h, expect, north.id), [], 'nothing is linked');
  },
  'records.conversation.link.ac5': async ({ h, expect }) => {
    const { conversation } = await adaWrote(h, expect, 'Where is my Northwind order?');
    const north = await company(h, expect, 'Northwind');
    await done(expect, rest(h, 'Acme Admin'), V.ConversationDelete, { ids: [conversation.id] }, "deleting Ada's conversation");
    const outcome = await call(rest(h, 'Sam'), R.ConversationLinkAdd, { conversationId: conversation.id, recordId: north.id });
    expect.refused(outcome, 'not_found', 'linking the deleted conversation');
    expect.ok(!outcome.ok && /conversation/i.test(outcome.error.message), `the error says the conversation is not found, got ${JSON.stringify(outcome)}`);
    expect.equal(await messagesOn(h, expect, north.id), [], 'nothing is linked');
  },
  'records.conversation.link.ac6': async ({ h, expect }) => {
    const { conversation } = await adaWrote(h, expect, 'Where is my Northwind order?');
    const birchCo = await company(h, expect, 'Northwind', {}, { subAccount: 'Birch', who: BIRCH_ADMIN });
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), R.ConversationLinkAdd, { conversationId: conversation.id, recordId: birchCo.id }), 'not_found', "the Admin of Birch links Acme's conversation to a Birch Company");
    expect.equal(await messagesOn(h, expect, birchCo.id, BIRCH_ADMIN, 'Birch'), [], 'nothing is linked');
  },
  'records.conversation.link.ac7': async ({ h, expect }) => {
    const { a, conversation, message } = await adaWrote(h, expect, 'Where is my Northwind order?');
    const north = await company(h, expect, 'Northwind');
    const sam = rest(h, 'Sam');
    const link = await done(expect, sam, R.ConversationLinkAdd, { conversationId: conversation.id, recordId: north.id }, 'linking it to Northwind');
    expect.ok((await messagesOn(h, expect, north.id)).includes(message.id), "the messages show on Northwind's timeline first");
    await undoLast(h, expect, sam, link.id, 'undoing the link');
    expect.ok(!(await messagesOn(h, expect, north.id)).includes(message.id), "the messages leave Northwind's timeline");
    expect.ok((await messagesOn(h, expect, a.id)).includes(message.id), "and stay on Ada's");
  },
} satisfies Bindings;
