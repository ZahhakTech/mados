// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CHANNEL_TOOLS, TEMPLATE_TOOLS, ago, castAccount, entries, handle, template, unique, writeIn } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { bob, key, live, manual, run, skipped, stepLog, type Step } from '../_support/workflows.ts';
import { CORE, REFUSED, addRefused, consent, withdraw } from './helpers-actions-a.ts';
import { ident } from '../_support/steps.ts';

const WA = 'Acme WhatsApp';

async function adaOnWhatsApp(h: Harness, expect: Expect, hours: number) {
  const wrote = await writeIn(h, expect, 'whatsapp', { account: WA, from: ident(h, '+12025550143'), name: 'Ada Lovelace', body: unique('hello'), at: ago(hours) });
  await consent(h, expect, wrote.conversation.contactId, { phone: ident(h, '+12025550143') }, 'whatsapp');
  return wrote;
}

const free = (channelAccountId: string, body: string): Step => ({ id: key('wa'), kind: 'send', channel: 'whatsapp', channelAccountId, body });

const TOOLS = [...CORE, ...CHANNEL_TOOLS, 'consent.record'];

export const uses: BindingFile['uses'] = {
  'workflows.action.send-channel.ac1': TOOLS,
  'workflows.action.send-channel.ac2': [...REFUSED, 'channel-accounts.list', 'channel-accounts.connect'],
  'workflows.action.send-channel.ac3': TOOLS,
  'workflows.action.send-channel.ac4': [...TOOLS, ...TEMPLATE_TOOLS],
  'workflows.action.send-channel.ac5': TOOLS,
  'workflows.action.send-channel.ac6': TOOLS,
  'workflows.action.send-channel.ac7': [...TOOLS, 'consent.withdraw'],
};

export default {
  'workflows.action.send-channel.ac1': async ({ h, expect }) => {
    const { account, conversation } = await adaOnWhatsApp(h, expect, 2);
    const body = unique('Your consultation notes are ready');
    const step = free(account.id, body);
    const w = await live(h, expect, 'Welcome series', manual([step]));
    const mark = fake(h, 'whatsapp').sent.length;
    const e = await run(h, expect, w.id, conversation.contactId);
    expect.equal(stepLog(expect, e, step.id, 'the WhatsApp step').outcome, 'done', 'the WhatsApp step is done');
    const sent = fake(h, 'whatsapp').sent.slice(mark).filter((m) => m.to === ident(h, '+12025550143'));
    expect.equal(sent.map((m) => m.body), [body], 'the message goes to Ada on WhatsApp');
    const shown = await entries(h, expect, conversation.id);
    expect.ok(shown.some((m) => m.direction === 'outbound' && m.body === body), 'it shows in her conversation');
  },

  'workflows.action.send-channel.ac2': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WA);
    await addRefused(h, expect, 'Welcome series', free(account.id, 'Hello'));
  },

  'workflows.action.send-channel.ac3': async ({ h, expect }) => {
    const { account, conversation } = await adaOnWhatsApp(h, expect, 72);
    const step = free(account.id, unique('Free text after the window'));
    const w = await live(h, expect, 'Welcome series', manual([step]));
    const mark = fake(h, 'whatsapp').sent.length;
    const e = await run(h, expect, w.id, conversation.contactId);
    skipped(expect, e, step.id, ['window', 'template'], 'a free-text WhatsApp message three days after Ada last wrote');
    expect.equal(fake(h, 'whatsapp').sent.slice(mark).filter((m) => m.to === ident(h, '+12025550143')).length, 0, 'nothing goes to WhatsApp');
  },

  'workflows.action.send-channel.ac4': async ({ h, expect }) => {
    const { account, conversation } = await adaOnWhatsApp(h, expect, 72);
    const approved = await template(h, expect, 'order_ready');
    const freeText = free(account.id, unique('Free text'));
    const templated: Step = { id: key('tpl'), kind: 'send', channel: 'whatsapp', channelAccountId: account.id, templateId: approved.id, variables: { '1': '{{record.firstName}}' }, next: null };
    const check: Step = {
      id: key('window'),
      kind: 'channel-window',
      channel: 'whatsapp',
      channelAccountId: account.id,
      branches: [
        { id: 'open', next: freeText.id },
        { id: 'closed', next: templated.id },
      ],
    };
    const w = await live(h, expect, 'Welcome series', manual([check, { ...freeText, next: null }, templated]));
    const mark = fake(h, 'whatsapp').sent.length;
    const e = await run(h, expect, w.id, conversation.contactId);
    expect.equal(stepLog(expect, e, check.id, 'the window check').branch, 'closed', "Ada takes the 'closed' branch");
    const sent = fake(h, 'whatsapp').sent.slice(mark).filter((m) => m.to === ident(h, '+12025550143'));
    expect.equal(sent.map((m) => m.template?.name ?? null), ['order_ready'], 'she gets the approved template, and no free text');
  },

  'workflows.action.send-channel.ac5': async ({ h, expect }) => {
    const who = handle('ada');
    const { account, conversation } = await writeIn(h, expect, 'instagram', { account: 'Acme Instagram', from: who, name: 'Ada Lovelace', body: unique('hi there'), at: ago(20) });
    const body = unique('Thanks for writing');
    const step: Step = { id: key('ig'), kind: 'send', channel: 'instagram', channelAccountId: account.id, body };
    const w = await live(h, expect, 'Welcome series', manual([step]));
    const mark = fake(h, 'instagram').sent.length;
    await run(h, expect, w.id, conversation.contactId);
    expect.equal(fake(h, 'instagram').sent.slice(mark).filter((m) => m.to === who).map((m) => m.body), [body], 'the message goes to Ada on Instagram');
  },

  'workflows.action.send-channel.ac6': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const page = await castAccount(h, expect, 'Acme Facebook page');
    const step: Step = { id: key('fb'), kind: 'send', channel: 'facebook', channelAccountId: page.id, body: 'Hello Bob' };
    const w = await live(h, expect, 'Welcome series', manual([step]));
    const mark = fake(h, 'facebook').sent.length;
    const e = await run(h, expect, w.id, b.id);
    skipped(expect, e, step.id, ['have not written since the page was connected', 'Messenger app'], 'a Messenger step for Bob, who never wrote to the page');
    expect.equal(fake(h, 'facebook').sent.length, mark, 'nothing goes to Messenger');
  },

  'workflows.action.send-channel.ac7': async ({ h, expect }) => {
    const { account, conversation } = await adaOnWhatsApp(h, expect, 2);
    await withdraw(h, expect, conversation.contactId, { phone: ident(h, '+12025550143') }, 'whatsapp');
    const step = free(account.id, unique('After the opt-out'));
    const w = await live(h, expect, 'Welcome series', manual([step]));
    const mark = fake(h, 'whatsapp').sent.length;
    const e = await run(h, expect, w.id, conversation.contactId);
    skipped(expect, e, step.id, ['opt'], 'a WhatsApp step for Ada, who opted out');
    expect.equal(fake(h, 'whatsapp').sent.slice(mark).filter((m) => m.to === ident(h, '+12025550143')).length, 0, 'nothing goes to WhatsApp');
  },
} satisfies Bindings;
