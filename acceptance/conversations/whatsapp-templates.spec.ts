// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_CHANNEL_TOOLS, castAccount, type Template } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V } from '../_support/messaging.ts';
import { ADMIN, call, done, entries, forbidden, mentions, poll, refused, rest, userId } from '../_support/steps.ts';

const WA = 'Acme WhatsApp';

async function listed(h: Harness, expect: Expect, name: string, until: (t: Template) => boolean, what: string): Promise<Template> {
  return poll(async () => {
    const all = (await done(expect, rest(h, ADMIN), V.TemplateList, {}, 'listing templates')).templates;
    const found = all.find((t) => t.name === name);
    return found && until(found) ? found : null;
  }, what);
}

const BUTTONS_A = [{ kind: 'url' as const, text: 'Shop', value: 'https://acme.example/shop' }];
const BUTTONS_B = [{ kind: 'reply' as const, text: 'Not now' }];

export const uses: BindingFile['uses'] = {
  'conversations.whatsapp.template.ac1': [...CAST_CHANNEL_TOOLS],
  'conversations.whatsapp.template.ac2': [...CAST_CHANNEL_TOOLS],
  'conversations.whatsapp.template.ac3': [...CAST_CHANNEL_TOOLS],
  'conversations.whatsapp.template.ac4': [...CAST_CHANNEL_TOOLS],
  'conversations.whatsapp.template.ac5': [...CAST_CHANNEL_TOOLS],
  'conversations.whatsapp.template.ac6': [...CAST_CHANNEL_TOOLS],
};

export default {
  'conversations.whatsapp.template.ac1': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WA);
    const made = await done(
      expect,
      rest(h, ADMIN),
      V.TemplateCreate,
      { channelAccountId: account.id, name: 'order_ready', category: 'utility', body: 'Hi {{1}}, your order is ready', variables: [{ name: '1', sample: 'Ada' }] },
      'creating order_ready',
    );
    expect.equal(made.status, 'pending', 'it is submitted and shows as pending');
    await fake(h, 'whatsapp').review('order_ready', { approve: true });
    await listed(h, expect, 'order_ready', (t) => t.status === 'approved', 'order_ready to turn approved');
  },
  'conversations.whatsapp.template.ac2': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WA);
    const outcome = await call(rest(h, ADMIN), V.TemplateCreate, { channelAccountId: account.id, name: 'no_sample', category: 'utility', body: 'Hi {{name}}', variables: [{ name: 'name' }] });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'a variable with no sample value', 'variables.0.sample'), ['name'], 'the error names the variable');
    const all = (await done(expect, rest(h, ADMIN), V.TemplateList, {}, 'listing templates')).templates;
    expect.ok(!all.some((t) => t.name === 'no_sample'), 'nothing is submitted');
  },
  'conversations.whatsapp.template.ac3': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WA);
    await done(expect, rest(h, ADMIN), V.TemplateCreate, { channelAccountId: account.id, name: 'promo_june', category: 'marketing', body: 'June sale: 50% off everything' }, 'creating promo_june');
    const reason = 'The template promises a discount without terms';
    await fake(h, 'whatsapp').review('promo_june', { reject: reason });
    const rejected = await listed(h, expect, 'promo_june', (t) => t.status === 'rejected', 'promo_june to show as rejected');
    mentions(expect, rejected.rejectionReason ?? '', ['discount'], 'it shows the reason in plain words');
    const again = await done(expect, rest(h, ADMIN), V.TemplateUpdate, { id: rejected.id, body: 'June sale: 50% off, terms at acme.example/terms', submit: true }, 'editing and resubmitting it');
    expect.equal(again.status, 'pending', 'they can edit and resubmit it');
  },
  'conversations.whatsapp.template.ac4': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WA);
    const card = (buttons: typeof BUTTONS_A | typeof BUTTONS_B) => ({ header: { kind: 'image' as const }, body: 'A product', buttons });
    const outcome = await call(rest(h, ADMIN), V.TemplateCreate, {
      channelAccountId: account.id,
      name: 'spring_carousel',
      category: 'marketing',
      body: 'Our spring range',
      cards: [card(BUTTONS_A), card(BUTTONS_B)],
    });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'cards with different buttons', 'cards'), ['same buttons'], 'the error says every card needs the same buttons');
    const all = (await done(expect, rest(h, ADMIN), V.TemplateList, {}, 'listing templates')).templates;
    expect.ok(!all.some((t) => t.name === 'spring_carousel'), 'nothing is submitted');
  },
  'conversations.whatsapp.template.ac5': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WA);
    forbidden(expect, await call(rest(h, USER), V.TemplateCreate, { channelAccountId: account.id, name: 'sam_template', category: 'utility', body: 'Hello' }), 'a User without manage settings creates a template');
    const all = (await done(expect, rest(h, ADMIN), V.TemplateList, {}, 'listing templates')).templates;
    expect.ok(!all.some((t) => t.name === 'sam_template'), 'nothing is submitted');
  },
  'conversations.whatsapp.template.ac6': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WA);
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const made = await done(
      expect,
      assistant.driver('mcp'),
      V.TemplateCreate,
      { channelAccountId: account.id, name: 'delivery_window', category: 'utility', body: 'Your delivery arrives between {{1}}', variables: [{ name: '1', sample: '9am and 11am' }] },
      'the assistant drafts and submits a template',
    );
    expect.equal(made.status, 'pending', 'the template is submitted as pending');
    const first = (await entries(h, made.id))[0];
    expect.equal([first?.principalKind, first?.principalId, first?.onBehalfOf], ['connected-assistant', assistant.grant.id, userId(h, ADMIN)], 'the Activity log names the assistant');
  },
} satisfies Bindings;
