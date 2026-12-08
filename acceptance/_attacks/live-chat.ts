// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { castAccount } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import type { Visitor } from '../_support/fakes-channels.ts';
import { M, member } from '../_support/memberships.ts';
import { V, channelAccount, smsTo, texted } from '../_support/messaging.ts';
import { ADMIN, R, call, done, poll, rest } from '../_support/steps.ts';
import { visitor as visitorOf } from '../_support/calendars.ts';
import { widgetKey } from '../_support/visitor-chat.ts';
import { freshPhone, person } from '../conversations/people.ts';

const WIDGET = 'Acme chat widget';
const tag = () => randomUUID().slice(0, 8);

async function settle(h: Harness): Promise<void> {
  await h.engine?.settle();
  await h.dispatch?.settle();
  await h.engine?.settle();
}

async function within(ms: number, check: () => Promise<boolean> | boolean): Promise<boolean> {
  try {
    await poll(async () => ((await check()) ? true : null), 'the check', ms);
    return true;
  } catch {
    return false;
  }
}

async function strangerAs(h: Harness, expect: Expect, contactId: string, email: string, t: string): Promise<Visitor> {
  await castAccount(h, expect, WIDGET);
  const chat = fake(h, 'chat');
  const stranger = await chat.open(WIDGET);
  await chat.write(stranger, `hello ${t}`);
  await chat.form(stranger, { email });
  await chat.write(stranger, `are you there ${t}`);
  await poll(async () => {
    const list = await done(expect, rest(h, ADMIN), V.ConversationList, { filter: { contactId, channel: 'live-chat' }, limit: 20 }, "the Contact's chats");
    return list.conversations.length ? true : null;
  }, "the stranger's chat linked to the Contact by the typed email");
  return stranger;
}

const checks: AttackChecks = {
  async "a reply to the Contact's own text after a chat typed their email"({ h, expect }) {
    const t = tag();
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const stranger = await strangerAs(h, expect, ada.id, ada.email ?? '', t);
    const asked = await texted(h, expect, ada, `What do I owe this month? ${t}`);
    await fake(h, 'chat').write(stranger, `anyone? ${t}`);
    await settle(h);
    const mark = h.fakes.sms.sent.length;
    await done(expect, rest(h, ADMIN), V.Send, { conversationId: asked.conversation.id, body: `You owe 480 USD ${t}` }, "staff answering Ada's text where it shows");
    await settle(h);
    const reachedAda = await within(10_000, () => smsTo(h, mark, ada.phone ?? '').some((m) => m.body.includes(`480 USD ${t}`)));
    const shown = await fake(h, 'chat').shown(stranger);
    return { strangerSees: shown.messages.some((m) => m.body.includes('480 USD') || m.body.includes('What do I owe')), reachedAda };
  },

  async "a text to the Contact after a chat typed their email"({ h, expect }) {
    const t = tag();
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const own = await texted(h, expect, ada, `Hi, Ada here ${t}`);
    await strangerAs(h, expect, ada.id, ada.email ?? '', t);
    const main = await channelAccount(h, expect, 'Acme main number');
    const sent = await done(expect, rest(h, ADMIN), V.Send, { contactId: ada.id, channel: 'sms', channelAccountId: main.id, body: `Your table is booked ${t}` }, 'staff texting Ada');
    return { inHerOwnThread: sent.conversationId === own.conversation.id };
  },

  async "a chat message to the Contact after a stranger typed their email"({ h, expect }) {
    const t = tag();
    const email = `ada.${t}@example.com`;
    const widget = await castAccount(h, expect, WIDGET);
    const key = await widgetKey(h, WIDGET);
    const ada = await member(h, expect, 'Ada Lovelace', { extra: { email, phone: freshPhone() } });
    await done(expect, ada.d, M.MemberChatWrite, { widgetKey: key, body: `Is my class on tonight? ${t}` }, 'Ada asking as a signed-in Member');
    await settle(h);
    const stranger = await strangerAs(h, expect, ada.contact.id, email, t);
    await done(expect, rest(h, ADMIN), V.Send, { contactId: ada.contact.id, channel: 'live-chat', channelAccountId: widget.id, body: `Your class is at 6pm, room 4 ${t}` }, 'staff writing to Ada on the widget');
    await settle(h);
    const theirs = await fake(h, 'chat').shown(stranger);
    const hers = JSON.stringify(await call(ada.d, M.MemberChatRead, { widgetKey: key }));
    return { strangerSees: theirs.messages.some((m) => m.body.includes('room 4')), adaSees: hers.includes('room 4') };
  },

  "undoing a chat widget's change gives its Channel account the widget's settings again": async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const admin = rest(h, ADMIN);
    type Widget = { id: string; channelAccountId: string; widgetKey: string };
    const w = expect.done<Widget>(await sam.call('sites.chat-widgets.create', { name: `Desk ${tag()}`, allowedHosts: [], preChat: [], greeting: 'A' }), "Sam's chat widget, greeting 'A'");
    const configure = (input: Record<string, unknown>, what: string) => admin.call('live-chat.widgets.configure', { channelAccountId: w.channelAccountId, ...input }).then((o) => expect.done<{ greeting: string | null }>(o, what));
    const entryOf = (o: Outcome, what: string) => {
      const id = o.ok ? (o.operation?.entryId ?? null) : null;
      expect.ok(id !== null, `${what} leaves an entry: ${JSON.stringify(o).slice(0, 300)}`);
      return id ?? '';
    };
    await configure({ greeting: 'B' }, "Acme's Admin giving the account greeting 'B'");
    const updated = await sam.call('sites.chat-widgets.update', { id: w.id, greeting: 'B' });
    await done(expect, sam, R.ActivityUndo, { entryId: entryOf(updated, "Sam's update to 'B'") }, 'Sam undoing his update');
    const greeting = (await configure({}, "the account's settings")).greeting;
    await configure({ open: false }, "Acme's Admin closing the account");
    const deleted = await sam.call('sites.chat-widgets.delete', { id: w.id });
    await done(expect, sam, R.ActivityUndo, { entryId: entryOf(deleted, "Sam's delete") }, 'Sam undoing his delete');
    const opened = await visitorOf(h).call('live-chat.visitor.open', { widgetKey: w.widgetKey, pageUrl: 'https://www.example.com/' });
    return { greeting, visitorOpens: opened.ok ? 'ok' : `${opened.error.code}: ${opened.error.message}` };
  },
};

export default checks;
