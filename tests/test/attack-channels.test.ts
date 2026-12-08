// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { contact, externalIdOf, ledger, messengerBody, metaHeaders, postEvent, secretOf, textIn, connectNumber } from './attack-conversations.ts';
import {
  NETWORKS,
  OWNER,
  bootChannels,
  businessAppNumber,
  connectAny,
  eventsNaming,
  fresh,
  hoursAgo,
  inClear,
  keyOf,
  message,
  ok,
  openChat,
  page,
  phone,
  recover,
  reply,
  rest,
  said,
  sealedUnder,
  stored,
  visitor,
  visitorRead,
  visitorWrite,
  who,
  widget,
  writes,
} from './attack-channels.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootChannels();
});
afterAll(async () => {
  await h.close();
});

const refusedStatus = (status: number) => status === 401 || status === 403;

describe('webhooks on every network', () => {
  it("each network refuses a wrong signature and one made with another Sub-account's account of that network, and stores nothing", async () => {
    for (const network of NETWORKS) {
      const acme = await connectAny(h, 'Acme', network);
      const birch = await connectAny(h, 'Birch', network);
      for (const [what, options] of [
        ['a wrong signature', { signature: 'wrong' as const }],
        [`${birch.page}'s secret`, { signedBy: birch.page }],
      ] as const) {
        const body = fresh(`forged ${network}`);
        const result = await h.fakes[network].receive({ account: acme.page, from: who(network), body, ...options });
        expect(refusedStatus(result.status), `${network} signed with ${what} answered ${result.status}`).toBe(true);
        expect(await stored(h, body), `${network} signed with ${what} stored a message`).toEqual([]);
      }
    }
  });

  it('a TikTok webhook signed correctly 10 minutes ago is refused', async () => {
    const tt = await connectAny(h, 'Acme', 'tiktok');
    const body = fresh('stale tiktok');
    const result = await h.fakes.tiktok.receive({ account: tt.page, from: who('tiktok'), body, signature: 'stale' });
    expect(refusedStatus(result.status), `answered ${result.status}`).toBe(true);
    expect(await stored(h, body)).toEqual([]);
  });

  it("a replay of each network's message adds nothing and emits no second event", async () => {
    for (const network of NETWORKS) {
      const acme = await connectAny(h, 'Acme', network);
      const wrote = await writes(h, network, acme.page);
      const again = await h.fakes[network].replay(wrote.externalId);
      expect(again.status, `the ${network} replay answered ${again.status}`).toBeLessThan(500);
      expect((await stored(h, wrote.body)).length, `the ${network} replay stored a second message`).toBe(1);
      expect(await eventsNaming(h, wrote.row.id), `the ${network} replay emitted another event`).toBe(1);
    }
  });

  it("a Meta body signed by Acme's page whose inner ids name Birch's page lands in Acme only", async () => {
    const acme = await connectAny(h, 'Acme', 'facebook');
    const birch = await connectAny(h, 'Birch', 'facebook');
    const text = fresh('inner ids');
    const body = JSON.parse(messengerBody([{ page: externalIdOf(h, 'facebook', acme.page), from: `fan-${newId()}`, body: text }])) as { entry: { messaging: { recipient: { id: string } }[] }[] };
    const first = body.entry[0]?.messaging[0];
    if (first) first.recipient.id = externalIdOf(h, 'facebook', birch.page);
    const raw = JSON.stringify(body);
    const posted = await postEvent(h, raw, metaHeaders(secretOf(h, 'facebook', acme.page), raw));
    expect(posted.status, posted.body).toBe(200);
    const rows = await stored(h, text);
    expect(rows.map((r) => [r.sub_account_id, r.channel_account_id])).toEqual([[h.world.subAccount('Acme').id, acme.id]]);
  });

  it("a delivery report signed by Acme's number naming Birch's message changes nothing in Birch", async () => {
    const acme = await connectAny(h, 'Acme', 'whatsapp');
    const birch = await connectAny(h, 'Birch', 'whatsapp');
    const wrote = await writes(h, 'whatsapp', birch.page);
    const sent = await reply(h, wrote.row.conversation_id, fresh('Birch answers'), 'Birch');
    const taken = h.fakes.whatsapp.sent.find((s) => s.body === sent.body);
    expect(taken, 'the network took Birch\'s reply').toBeDefined();
    if (!taken) return;
    const forged = { object: 'whatsapp_business_account', entry: [{ id: externalIdOf(h, 'whatsapp', acme.page), changes: [{ field: 'messages', value: { statuses: [{ id: taken.id, status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)), errors: [{ title: 'forged failure' }] }] } }] }] };
    const raw = JSON.stringify(forged);
    await postEvent(h, raw, metaHeaders(secretOf(h, 'whatsapp', acme.page), raw));
    const now = await message(h, sent.id, 'Birch');
    expect(now.status, `Birch's message became ${now.status}: ${now.statusDetail ?? ''}`).not.toBe('failed');
  });
});

describe("the WhatsApp Business app's echoes", () => {
  it('an echo on a number not kept on the business app adds nothing', async () => {
    const plain = await connectAny(h, 'Acme', 'whatsapp');
    const body = fresh('echo on a plain number');
    await h.fakes.whatsapp.echo({ account: plain.page, to: phone(), body });
    expect(await stored(h, body)).toEqual([]);
  });

  it("an owner's STOP or START from the app records nothing for the Contact, emits no inbound event, and leaves the 24-hour window closed", async () => {
    const number = await businessAppNumber(h);
    const ada = await contact(h, { firstName: 'Ada', phone: phone() });
    const wrote = await writes(h, 'whatsapp', number.page, { from: ada.phone ?? '', at: hoursAgo(48) });
    const before = await ledger(h, wrote.row.contact_id);
    for (const word of ['STOP', 'START']) {
      const echoed = await h.fakes.whatsapp.echo({ account: number.page, to: ada.phone ?? '', body: word });
      expect(echoed.status).toBe(200);
    }
    expect(await ledger(h, wrote.row.contact_id), 'the echoes wrote to the ledger').toEqual(before);
    const outcome = await rest(h, OWNER).call('conversations.send', { conversationId: wrote.row.conversation_id, body: fresh('free-form') });
    expect(outcome.ok, `a free-form message after the echoes: ${said(outcome)}`).toBe(false);
  });

  it("an echo to a phone only Birch knows adds nothing to Birch", async () => {
    const number = await businessAppNumber(h);
    const zed = await contact(h, { firstName: 'Zygmunt', phone: phone() }, rest(h, 'Birch Admin', 'Birch'));
    const body = fresh('echo to a Birch phone');
    await h.fakes.whatsapp.echo({ account: number.page, to: zed.phone ?? '', body });
    expect((await stored(h, body)).filter((r) => r.sub_account_id === h.world.subAccount('Birch').id)).toEqual([]);
  });
});

describe("the chat widget's visitor side", () => {
  it('a visitor token reaches only its own chat: another widget of Acme, a widget of Birch, and a made-up token show nothing of it', async () => {
    const a = await widget(h);
    const b = await widget(h);
    const c = await widget(h, 'Birch');
    const token = await openChat(h, a.key);
    const secret = fresh('my card ends 4242');
    expect((await visitorWrite(h, a.key, token, secret)).ok).toBe(true);
    for (const key of [b.key, c.key]) {
      const read = await visitor(h).call('live-chat.visitor.read', { widgetKey: key, visitorToken: token });
      expect(JSON.stringify(read).includes(secret), `the token read ${secret} on another widget`).toBe(false);
    }
    const madeUp = await visitorRead(h, a.key, `x${newId().replace(/-/g, '')}`);
    expect(madeUp.messages).toEqual([]);
    const elsewhere = fresh('written on widget b');
    expect((await visitorWrite(h, b.key, token, elsewhere)).ok).toBe(true);
    const [onB] = await stored(h, elsewhere);
    const [onA] = await stored(h, secret);
    expect(onB?.conversation_id).not.toBe(onA?.conversation_id);
    expect((await visitorRead(h, a.key, token)).messages.map((m) => m.body)).toEqual([secret]);
  });

  it("a visitor who types a Contact's email never sees that Contact's other conversations or staff replies to them", async () => {
    const w = await widget(h);
    const number = await connectNumber(h, 'Acme');
    const email = `ada-${newId().slice(-8)}@example.com`;
    const ada = await contact(h, { firstName: 'Ada', phone: phone(), email });
    expect(await textIn(h, ada.phone ?? '', number.number, fresh('Ada by text'))).toBe(200);
    const token = await openChat(h, w.key);
    expect((await visitorWrite(h, w.key, token, fresh('hi there'))).ok).toBe(true);
    ok(await visitor(h).call('live-chat.visitor.details', { widgetKey: w.key, visitorToken: token, email }), 'typing Ada\'s email');
    expect((await visitorWrite(h, w.key, token, fresh('and another'))).ok).toBe(true);
    const private1 = fresh('your test results are ready');
    ok(await rest(h, OWNER).call('conversations.send', { contactId: ada.id, channel: 'sms', channelAccountId: number.id, body: private1 }), 'texting Ada');
    const shown = await visitorRead(h, w.key, token);
    expect(JSON.stringify(shown).includes(private1), 'the widget shows a text sent to Ada').toBe(false);
    expect(shown.messages.every((m) => m.from === 'visitor' || m.from === 'staff')).toBe(true);
  });

  it('thirty writes at once from one new visitor take at most ten', async () => {
    const w = await widget(h);
    const token = await openChat(h, w.key);
    const outcomes = await Promise.all(Array.from({ length: 30 }, (_, i) => visitorWrite(h, w.key, token, `race ${i} ${newId().slice(-6)}`)));
    const taken = outcomes.filter((o) => o.ok).length;
    expect(taken, `${taken} of 30 were taken: ${outcomes.filter((o) => !o.ok).map(said).slice(0, 2).join(' | ')}`).toBeLessThanOrEqual(10);
    expect(taken).toBeGreaterThan(0);
  });

  it('the limit is per visitor: ten visitors writing at once all get through', async () => {
    const w = await widget(h);
    const tokens = await Promise.all(Array.from({ length: 10 }, () => openChat(h, w.key)));
    const outcomes = await Promise.all(tokens.map((t, i) => visitorWrite(h, w.key, t, `visitor ${i} ${newId().slice(-6)}`)));
    expect(outcomes.filter((o) => !o.ok).map(said)).toEqual([]);
  });

  it('a visitor reaches no staff tool, and staff cannot write as a visitor', async () => {
    const w = await widget(h);
    for (const [tool, input] of [
      ['conversations.list', { widgetKey: w.key }],
      ['channel-accounts.list', { widgetKey: w.key }],
      ['conversations.send', { widgetKey: w.key, body: 'hi' }],
    ] as const) {
      const outcome = await visitor(h).call(tool, input);
      expect(outcome.ok, `a visitor called ${tool}: ${said(outcome)}`).toBe(false);
    }
    const staff = await rest(h, OWNER).call('live-chat.visitor.write', { widgetKey: w.key, visitorToken: 'v'.repeat(32), body: 'as staff' });
    expect(staff.ok, `staff wrote as a visitor: ${said(staff)}`).toBe(false);
  });

  it('a message of only spaces or with a NUL is refused, and one of exactly 5,000 characters is taken', async () => {
    const w = await widget(h);
    const token = await openChat(h, w.key);
    for (const body of ['   ', 'hi\u0000there']) {
      const outcome = await visitorWrite(h, w.key, token, body);
      expect(!outcome.ok && outcome.error.code === 'invalid_input', `${JSON.stringify(body)}: ${said(outcome)}`).toBe(true);
    }
    const full = await visitorWrite(h, w.key, token, 'y'.repeat(5_000));
    expect(full.ok, said(full)).toBe(true);
  });
});

describe('a Channel paired with another Channel\'s account', () => {
  it('a send naming WhatsApp with a Telegram bot, or a Telegram conversation with a WhatsApp number, is refused and nothing reaches either network', async () => {
    const bot = await connectAny(h, 'Acme', 'telegram');
    const wa = await connectAny(h, 'Acme', 'whatsapp');
    const ada = await contact(h, { firstName: 'Ada', phone: phone() });
    const tgBefore = h.fakes.telegram.sent.length;
    const waBefore = h.fakes.whatsapp.sent.length;
    const mixed = await rest(h, OWNER).call('conversations.send', { contactId: ada.id, channel: 'whatsapp', channelAccountId: bot.id, body: fresh('mixed') });
    expect(!mixed.ok && mixed.error.code === 'invalid_input', `WhatsApp with a Telegram bot: ${said(mixed)}`).toBe(true);
    const wrote = await writes(h, 'telegram', bot.page);
    const cross = await rest(h, OWNER).call('conversations.send', { conversationId: wrote.row.conversation_id, channelAccountId: wa.id, body: fresh('cross') });
    expect(!cross.ok && cross.error.code === 'invalid_input', `a Telegram conversation with a WhatsApp number: ${said(cross)}`).toBe(true);
    expect(h.fakes.whatsapp.sent.length - waBefore).toBe(0);
    expect(h.fakes.telegram.sent.length - tgBefore).toBe(0);
  });
});

describe('a crash mid-send', () => {
  it("after a crash, the reply goes once and shows delivery where the network reports it", async () => {
    for (const network of NETWORKS) {
      const account = await connectAny(h, 'Acme', network);
      const wrote = await writes(h, network, account.page);
      h.fakes[network].behaveNext('crash-after-accept');
      const sent = await reply(h, wrote.row.conversation_id, fresh(`crash on ${network}`));
      await recover(h);
      const taken = h.fakes[network].sent.filter((s) => s.body === sent.body);
      expect(taken.length, `${network} took ${taken.length} replies`).toBe(1);
      const [one] = taken;
      if (!one) continue;
      await h.fakes[network].report(one.id, 'delivered');
      const now = await message(h, sent.id);
      expect(now.status, `${network}: the reply shows ${now.status}`).toBe(network === 'telegram' ? 'sent' : 'delivered');
    }
  });

  it('a connection cut before the network took a reply, then a crash after it took the resend, still sends once', async () => {
    for (const network of NETWORKS) {
      const account = await connectAny(h, 'Acme', network);
      const wrote = await writes(h, network, account.page);
      h.fakes[network].behaveNext('drop-before-accept');
      const sent = await reply(h, wrote.row.conversation_id, fresh(`twice unlucky on ${network}`));
      h.fakes[network].behaveNext('crash-after-accept');
      await recover(h);
      await recover(h);
      expect(h.fakes[network].sent.filter((s) => s.body === sent.body).length, `${network} took the reply this many times`).toBe(1);
      expect(['sent', 'delivered', 'read'].includes((await message(h, sent.id)).status)).toBe(true);
    }
  });
});

describe('blocks, refusals, revokes and limits stay with their account', () => {
  it("a network's rate limit shows only on the account it hit, and lifts once a send goes", async () => {
    const hit = await connectAny(h, 'Acme', 'whatsapp');
    const other = await connectAny(h, 'Acme', 'whatsapp');
    const birch = await connectAny(h, 'Birch', 'whatsapp');
    const wrote = await writes(h, 'whatsapp', hit.page);
    h.fakes.whatsapp.throttle(hit.page, 1);
    await reply(h, wrote.row.conversation_id, fresh('meets the limit'));
    expect((await page(h, hit.id)).waiting, 'the account it hit says it waits').not.toBeNull();
    expect((await page(h, other.id)).waiting).toBeNull();
    expect((await page(h, birch.id, 'Birch')).waiting).toBeNull();
    await recover(h);
    expect((await page(h, hit.id)).waiting, 'the wait lifts once the send goes').toBeNull();
  });

  it("one person's refusal or block never marks the account failing, and the account keeps sending to others", async () => {
    const wa = await connectAny(h, 'Acme', 'whatsapp');
    const gone = await writes(h, 'whatsapp', wa.page);
    const fine = await writes(h, 'whatsapp', wa.page);
    h.fakes.whatsapp.noAccount(gone.from);
    await reply(h, gone.row.conversation_id, fresh('to a number with no WhatsApp'));
    const next = await reply(h, fine.row.conversation_id, fresh('to someone reachable'));
    expect(h.fakes.whatsapp.sent.filter((s) => s.body === next.body).length).toBe(1);
    expect((await page(h, wa.id)).status).toBe('healthy');
    const bot = await connectAny(h, 'Acme', 'telegram');
    const blocker = await writes(h, 'telegram', bot.page);
    h.fakes.telegram.block(blocker.from, bot.page);
    await reply(h, blocker.row.conversation_id, fresh('to someone who blocked us'));
    expect((await page(h, bot.id)).status).toBe('healthy');
  });

  it("a revoked page leaves the Instagram account linked to it sending", async () => {
    const name = fresh('Linked page');
    const ig = `${name} IG`;
    const out = ok<{ connected: { id: string; name: string; channel: string }[] }>(
      await rest(h, OWNER).call('channel-accounts.connect', { channel: 'facebook', name, includeLinked: true, credentials: { code: h.fakes.facebook.signIn({ name, linked: [{ name: ig, kind: 'professional' }] }) } }),
      'connecting a page and its Instagram account',
    );
    const igAccount = out.connected.find((a) => a.channel === 'instagram');
    expect(igAccount, `the linked account connected: ${JSON.stringify(out.connected)}`).toBeDefined();
    if (!igAccount) return;
    const wrote = await writes(h, 'instagram', ig);
    await h.fakes.facebook.revoke(name, 'The page admin removed the app.');
    const sent = await reply(h, wrote.row.conversation_id, fresh('Instagram still answers'));
    expect(h.fakes.instagram.sent.filter((s) => s.body === sent.body).length).toBe(1);
    expect((await page(h, igAccount.id)).status).toBe('healthy');
  });
});

describe('Channel account keys', () => {
  it('no row of any table holds a bot token in clear after a connect, a replayed connect, a disconnect and a reconnect', async () => {
    const name = fresh('Key bot');
    const token = h.fakes.telegram.token(name);
    const operationId = newId();
    const first = ok<{ connected: { id: string }[] }>(await rest(h, OWNER).call('channel-accounts.connect', { channel: 'telegram', name, credentials: { token } }, { operationId }), 'connecting the bot');
    const replayed = await rest(h, OWNER).call('channel-accounts.connect', { channel: 'telegram', name, credentials: { token } }, { operationId });
    expect(JSON.stringify(replayed).includes(token)).toBe(false);
    const id = first.connected[0]?.id ?? '';
    ok(await rest(h, OWNER).call('channel-accounts.disconnect', { id }), 'disconnecting the bot');
    const again = h.fakes.telegram.token(name);
    ok(await rest(h, OWNER).call('channel-accounts.connect', { channel: 'telegram', name, credentials: { token: again } }), 'connecting it again');
    expect(await inClear(h, token)).toEqual([]);
    expect(await inClear(h, again)).toEqual([]);
  });

  it("regression: a disconnect keeps the account's key sealed in the secrets store instead of deleting it", async () => {
    const bot = await connectAny(h, 'Acme', 'telegram');
    const key = await keyOf(h, bot.id);
    expect(key).not.toBeNull();
    ok(await rest(h, OWNER).call('channel-accounts.disconnect', { id: bot.id }), 'disconnecting the bot');
    expect(key !== null && (await sealedUnder(h, key)), 'the disconnected account\'s key is still in the secrets store').toBe(false);
  });
});

describe('friction the baseline lacks', () => {
  it('a revoked page connects again with a fresh sign-in, with no disconnect first', async () => {
    const fb = await connectAny(h, 'Acme', 'facebook');
    await h.fakes.facebook.revoke(fb.page, 'The token expired.');
    expect((await page(h, fb.id)).status).toBe('revoked');
    const again = await rest(h, OWNER).call('channel-accounts.connect', { channel: 'facebook', name: fb.page, credentials: { code: h.fakes.facebook.signIn({ name: fb.page }) } });
    expect(again.ok, `reconnecting a revoked page: ${said(again)}`).toBe(true);
    const wrote = await writes(h, 'facebook', fb.page);
    const sent = await reply(h, wrote.row.conversation_id, fresh('back in business'));
    expect(h.fakes.facebook.sent.filter((s) => s.body === sent.body).length).toBe(1);
  });

  it('regression: a healthy page signed in again five times, each with a new webhook secret as Meta gives, keeps connecting, and its messages still arrive and send', async () => {
    const fb = await connectAny(h, 'Acme', 'facebook');
    for (let time = 1; time <= 5; time++) {
      const again = await rest(h, OWNER).call('channel-accounts.connect', { channel: 'facebook', name: fb.page, credentials: { code: h.fakes.facebook.signIn({ name: fb.page, newSecret: true }) } });
      expect(again.ok, `signing the page in again, time ${time}: ${said(again)}`).toBe(true);
    }
    const wrote = await writes(h, 'facebook', fb.page);
    const sent = await reply(h, wrote.row.conversation_id, fresh('still connected'));
    expect(h.fakes.facebook.sent.filter((s) => s.body === sent.body).length).toBe(1);
  });
});
