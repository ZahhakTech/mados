// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import * as CH from '../contracts/channels.ts';
import { contactRights, entries, undoLast, withRole } from '../_support/steps.ts';

const SAM = 'Sam';
import { ADMIN, BIRCH_ADMIN, asKim, done, forbiddenEach, poll, refused, rest, visitor, without } from './helpers.ts';

const MAKE = ['sites.chat-widgets.create', 'sites.chat-widgets.get'];
const VISIT = ['live-chat.visitor.open', 'live-chat.visitor.details', 'live-chat.visitor.write', 'contacts.list', 'contacts.get', 'conversations.list'];

export const uses: BindingFile['uses'] = {
  'sites.chat-widget.kinds.ac2': [...MAKE, 'sites.chat-widgets.delete', 'sites.chat-widgets.list'],
  'sites.chat-widget.kinds.ac6': MAKE,
  'sites.chat-widget.spam.ac1': [...MAKE, ...VISIT],
  'sites.chat-widget.spam.ac2': [...MAKE, ...VISIT, 'contacts.create'],
  'sites.chat-widget.spam.ac3': [...MAKE, ...VISIT, 'conversations.get'],
  'sites.chat-widget.spam.ac4': [...MAKE, ...VISIT],
  'sites.chat-widget.spam.ac5': [...MAKE, ...VISIT, 'activity-log.undo', 'conversations.get'],
  'sites.chat-widget.spam.ac6': [...MAKE, ...VISIT, 'conversations.get'],
  'sites.chat-widget.spam.ac7': MAKE,
  'sites.chat-widget.spam.ac8': [...MAKE, ...VISIT, 'conversations.get'],
};

interface Made {
  id: string;
  name: string;
  type?: string;
  widgetKey: string;
  channelAccountId: string;
}

type SpamAction = 'tag' | 'tag-dnd-sms' | 'tag-dnd-email' | 'tag-dnd-both';

async function make(h: Harness, expect: Expect, input: Record<string, unknown>, who = ADMIN, place = 'Acme'): Promise<Made> {
  const out = await rest(h, who, place).call('sites.chat-widgets.create', { allowedHosts: [], ...input });
  expect.ok(out.ok, `making a Chat widget (${JSON.stringify(out).slice(0, 300)})`);
  return (out.ok ? out.data : {}) as Made;
}

let phones = 0;
const newPhone = () => `+1202555${String(1000 + ((Date.now() / 7 + ++phones * 37) % 8999)).slice(0, 4)}`;

async function chats(h: Harness, expect: Expect, w: Made, details: { phone?: string; email?: string; name?: string }, body: string, bot = false, d: Driver = visitor(h)): Promise<string> {
  const opened = await done(expect, d, CH.VisitorOpen, { widgetKey: w.widgetKey, pageUrl: 'https://www.acmehome.example/' }, `opening '${w.name}'`);
  const sent = await d.call('live-chat.visitor.details', { widgetKey: w.widgetKey, visitorToken: opened.visitorToken, ...details, ...(bot ? { website: 'https://cheap-pills.example' } : {}) });
  expect.ok(sent.ok, `giving the form's details (${JSON.stringify(sent).slice(0, 200)})`);
  await done(expect, d, CH.VisitorWrite, { widgetKey: w.widgetKey, visitorToken: opened.visitorToken, body }, `writing '${body.slice(0, 40)}'`);
  await h.engine?.settle();
  return opened.visitorToken;
}

interface Person {
  id: string;
  tags: string[];
  dnd: string[];
}

async function person(h: Harness, _expect: Expect, by: { phone?: string; email?: string }): Promise<Person> {
  const field = by.phone !== undefined ? 'phone' : 'email';
  const value = by.phone ?? by.email ?? '';
  return poll(async () => {
    const found = await rest(h, ADMIN).call('records.search', { kind: 'contact', equals: { [field]: value } });
    const id = found.ok ? ((found.data as { records?: { id: string }[] }).records?.[0]?.id ?? null) : null;
    if (id === null) return null;
    const read = await rest(h, ADMIN).call('contacts.get', { id });
    if (!read.ok) return null;
    const c = read.data as { tags?: ({ name: string } | string)[]; dnd?: string[] };
    return { id, tags: (c.tags ?? []).map((t) => (typeof t === 'string' ? t : t.name)), dnd: [...(c.dnd ?? [])].sort() };
  }, `the Contact with ${field} ${value}`, 30_000);
}

async function settled(h: Harness, expect: Expect, by: { phone?: string; email?: string }): Promise<Person> {
  await h.engine?.settle();
  return person(h, expect, by);
}

const TAG = 'Chat spam review';
const isSms = (c: string) => /sms|text/i.test(c);
const isEmail = (c: string) => /email/i.test(c);

async function conversationOf(h: Harness, _expect: Expect, w: Made): Promise<string> {
  return poll(async () => {
    const out = await rest(h, ADMIN).call('conversations.list', { filter: { channelAccountId: w.channelAccountId }, limit: 10 });
    return out.ok ? ((out.data as { conversations?: { id: string }[] }).conversations?.[0]?.id ?? null) : null;
  }, `the chat on '${w.name}'`, 30_000);
}

const statusOf = async (h: Harness, id: string): Promise<string | null> => {
  const out = await rest(h, ADMIN).call('conversations.get', { id, markRead: false });
  return out.ok ? String((out.data as { status?: string }).status ?? '') : null;
};

async function plainChat(h: Harness, expect: Expect) {
  const w = await make(h, expect, { name: 'Front desk chat', spam: true, spamAction: 'tag-dnd-both' satisfies SpamAction, preChat: ['name', 'phone'] });
  const phone = newPhone();
  await chats(h, expect, w, { name: 'Dana', phone }, 'Do you service boilers on weekends?');
  const conversation = await conversationOf(h, expect, w);
  return { w, phone, conversation };
}

export default {
  'sites.chat-widget.kinds.ac1': async ({ h, expect }) => {
    const first = await make(h, expect, { type: 'live' });
    const second = await make(h, expect, { type: 'live' });
    expect.equal([first.name, second.name], ['Website chat', 'Website chat 2'], "the first is 'Website chat' and the second 'Website chat 2'");
  },

  'sites.chat-widget.kinds.ac2': async ({ h, expect }) => {
    const listed = await rest(h, ADMIN).call('sites.chat-widgets.list', {});
    const named = (n: string) => (listed.ok ? ((listed.data as { widgets?: Made[] }).widgets ?? []).find((w) => w.name === n) : undefined);
    const first = named('Website chat') ?? (await make(h, expect, { type: 'live' }));
    const second = named('Website chat 2') ?? (await make(h, expect, { type: 'live' }));
    expect.equal([first.name, second.name], ['Website chat', 'Website chat 2'], 'two plainly named widgets to start from');
    const trashed = await rest(h, ADMIN).call('sites.chat-widgets.delete', { id: second.id });
    expect.ok(trashed.ok, `putting 'Website chat 2' in the trash (${JSON.stringify(trashed).slice(0, 200)})`);
    const renamed = await rest(h, ADMIN).call('sites.chat-widgets.update', { id: first.id, name: 'Front desk chat' });
    expect.ok(renamed.ok, `renaming the first (${JSON.stringify(renamed).slice(0, 200)})`);
    const third = await make(h, expect, { type: 'live' });
    expect.equal(third.name, 'Website chat', "the new one is 'Website chat': renaming freed it, and the trashed one keeps 'Website chat 2'");
  },

  'sites.chat-widget.kinds.ac3': async ({ h, expect }) => {
    const both = await make(h, expect, { name: 'Texts and email', type: 'sms-email' });
    const plain = await make(h, expect, { name: 'No kind given' });
    const read = async (id: string) => {
      const out = await rest(h, ADMIN).call('sites.chat-widgets.get', { id });
      return (out.ok ? out.data : {}) as { type?: string; design?: Record<string, unknown> };
    };
    const a = await read(both.id);
    const b = await read(plain.id);
    expect.equal([a.type, b.type], ['sms-email', 'live'], 'the first is of its kind, the second a live chat');
    expect.ok(JSON.stringify(a.design) !== JSON.stringify(b.design), 'the texts and email widget starts from its own design');
  },

  'sites.chat-widget.kinds.ac4': async ({ h, expect }) => {
    refused(expect, await rest(h, ADMIN).call('sites.chat-widgets.create', { allowedHosts: [], type: 'carrier-pigeon' }), 'invalid_input', 'a widget of a kind that does not exist', 'type');
  },

  'sites.chat-widget.kinds.ac5': async ({ h, expect }) => {
    await asKim(h, without('create'), async (kim) => forbiddenEach(expect, await kim.call('sites.chat-widgets.create', { allowedHosts: [], type: 'live' }), 'making a live chat widget'));
  },

  'sites.chat-widget.kinds.ac6': async ({ h, expect }) => {
    const w = await make(h, expect, { type: 'live' });
    refused(expect, await rest(h, BIRCH_ADMIN, 'Birch').call('sites.chat-widgets.get', { id: w.id }), 'not_found', "Birch's Admin reading Acme's widget by id");
  },

  'sites.chat-widget.spam.ac1': async ({ h, expect }) => {
    const w = await make(h, expect, { name: 'Spam check, texts', spam: true, spamAction: 'tag-dnd-sms' satisfies SpamAction, preChat: ['name', 'phone'] });
    const phone = newPhone();
    await chats(h, expect, w, { name: 'Rob', phone }, 'Hello', true);
    const c = await poll(async () => {
      const now = await settled(h, expect, { phone });
      return now.tags.includes(TAG) && now.dnd.some(isSms) ? now : null;
    }, 'the new Contact tagged and on do not disturb for texts', 30_000);
    expect.ok(!c.dnd.some(isEmail), `email stays reachable (${c.dnd.join(', ')})`);
    const logged = await entries(h, c.id);
    expect.ok(logged.some((e) => e.action === 'live-chat.spam.apply' && e.principalKind === 'system'), `the Activity log names the platform's job (${logged.map((e) => `${e.action} by ${e.principalKind}`).join('; ')})`);
  },

  'sites.chat-widget.spam.ac2': async ({ h, expect }) => {
    const w = await make(h, expect, { name: 'Spam check, Ada', spam: true, spamAction: 'tag-dnd-sms' satisfies SpamAction, preChat: ['name', 'email'] });
    const email = `ada.lovelace.${Date.now().toString(36)}@example.com`;
    const made = await rest(h, ADMIN).call('contacts.create', { firstName: 'Ada', lastName: 'Lovelace', email });
    expect.ok(made.ok, `Ada is a Contact (${JSON.stringify(made).slice(0, 200)})`);
    const before = await person(h, expect, { email });
    await chats(h, expect, w, { name: 'Ada', email }, 'Hello', true);
    const after = await settled(h, expect, { email });
    expect.equal({ tags: after.tags, dnd: after.dnd }, { tags: before.tags, dnd: before.dnd }, "Ada's Contact gets no tag and no do not disturb");
  },

  'sites.chat-widget.spam.ac3': async ({ h, expect }) => {
    const w = await make(h, expect, { name: 'Spam check, links', spam: true, spamAction: 'tag-dnd-email' satisfies SpamAction, preChat: [] });
    const d = visitor(h);
    const opened = await done(expect, d, CH.VisitorOpen, { widgetKey: w.widgetKey, pageUrl: 'https://www.acmehome.example/' }, `opening '${w.name}'`);
    await done(expect, d, CH.VisitorWrite, { widgetKey: w.widgetKey, visitorToken: opened.visitorToken, body: 'Deals at https://a.example https://b.example and https://c.example today' }, 'a first message with three links');
    await h.engine?.settle();
    const conversation = await conversationOf(h, expect, w);
    const c = await poll(async () => {
      await h.engine?.settle();
      const conv = await rest(h, ADMIN).call('conversations.get', { id: conversation, markRead: false });
      const contactId = conv.ok ? String((conv.data as { contactId?: string }).contactId ?? '') : '';
      if (contactId === '') return null;
      const read = await rest(h, ADMIN).call('contacts.get', { id: contactId });
      const data = (read.ok ? read.data : {}) as { tags?: ({ name: string } | string)[]; dnd?: string[] };
      const tags = (data.tags ?? []).map((t) => (typeof t === 'string' ? t : t.name));
      return tags.includes(TAG) && (data.dnd ?? []).some(isEmail) ? { tags, dnd: data.dnd ?? [] } : null;
    }, "the chat's new Contact tagged and on do not disturb for email", 30_000);
    expect.ok(c.tags.includes(TAG), 'it is tagged for review');
  },

  'sites.chat-widget.spam.ac4': async ({ h, expect }) => {
    const tagging = await make(h, expect, { name: 'Spam check, tag only', spam: true, spamAction: 'tag' satisfies SpamAction, preChat: ['name', 'phone'] });
    const off = await make(h, expect, { name: 'Spam check, off', spam: false, preChat: ['name', 'phone'] });
    const tagged = newPhone();
    const untouched = newPhone();
    await chats(h, expect, tagging, { name: 'Sid', phone: tagged }, 'Hello', true);
    await chats(h, expect, off, { name: 'Ida', phone: untouched }, 'Hello', true);
    const a = await poll(async () => {
      const now = await settled(h, expect, { phone: tagged });
      return now.tags.includes(TAG) ? now : null;
    }, 'the tag-only widget tags its new Contact', 30_000);
    expect.equal(a.dnd, [], 'with no do not disturb');
    const b = await settled(h, expect, { phone: untouched });
    expect.ok(!b.tags.includes(TAG), 'the widget with spam protection off tags nothing');
  },

  'sites.chat-widget.spam.ac5': async ({ h, expect }) => {
    const { phone, conversation } = await plainChat(h, expect);
    const before = await settled(h, expect, { phone });
    expect.equal(before.dnd, [], 'the Contact starts reachable');
    const marked = await rest(h, ADMIN).call('conversations.mark-spam', { id: conversation });
    expect.ok(marked.ok, `marking the chat as spam (${JSON.stringify(marked).slice(0, 200)})`);
    const after = await settled(h, expect, { phone });
    expect.equal(await statusOf(h, conversation), 'spam', 'the chat goes to spam');
    expect.ok(after.dnd.some(isSms) && after.dnd.some(isEmail), `its Contact is on do not disturb for texts and email (${after.dnd.join(', ')})`);
    await undoLast(h, expect, rest(h, ADMIN), conversation, 'undoing the mark');
    const undone = await settled(h, expect, { phone });
    expect.ok((await statusOf(h, conversation)) !== 'spam', 'the undo takes the chat out of spam');
    expect.equal(undone.dnd, before.dnd, "and puts the Contact's do not disturb back");
  },

  'sites.chat-widget.spam.ac6': async ({ h, expect }) => {
    const { phone, conversation } = await plainChat(h, expect);
    const before = await settled(h, expect, { phone });
    await withRole(h, SAM, { rights: contactRights(['edit', 'delete']) }, async () => {
      const marked = await rest(h, SAM).call('conversations.mark-spam', { id: conversation });
      expect.ok(marked.ok, `Sam marks the chat as spam (${JSON.stringify(marked).slice(0, 200)})`);
    });
    expect.equal(await statusOf(h, conversation), 'spam', 'the chat goes to spam');
    expect.equal((await settled(h, expect, { phone })).dnd, before.dnd, "its Contact's do not disturb is unchanged");
  },

  'sites.chat-widget.spam.ac7': async ({ h, expect }) => {
    const w = await make(h, expect, { name: 'Spam check, settings', spam: true, spamAction: 'tag' satisfies SpamAction });
    refused(expect, await rest(h, ADMIN).call('sites.chat-widgets.update', { id: w.id, spamAction: 'tag-and-shout' }), 'invalid_input', 'a spam action that does not exist', 'spamAction');
    const now = await rest(h, ADMIN).call('sites.chat-widgets.get', { id: w.id });
    expect.equal(now.ok ? (now.data as { spamAction?: string }).spamAction ?? 'tag' : null, 'tag', 'the widget is unchanged');
  },

  'sites.chat-widget.spam.ac8': async ({ h, expect }) => {
    const { conversation } = await plainChat(h, expect);
    refused(expect, await rest(h, BIRCH_ADMIN, 'Birch').call('conversations.mark-spam', { id: conversation }), 'not_found', "Birch's Admin marking Acme's chat as spam by id");
    expect.ok((await statusOf(h, conversation)) !== 'spam', 'the chat is unchanged');
  },
} satisfies Bindings;

