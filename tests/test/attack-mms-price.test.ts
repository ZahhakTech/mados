// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes, randomUUID } from 'node:crypto';
import { textSegments } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { HARNESS_PRICES } from '../src/modules/wallet.ts';
import { ACME_MAIN, MINUTE, OWNER, later, ok, poll, readyToText, rest } from './attack-bulk-send.ts';
import { established } from './attack-phone.ts';

const SAM = 'Sam';

function priced(item: string, units: number): number {
  const line = HARNESS_PRICES[item];
  if (!line) throw new Error(`the harness's price book has no ${item}`);
  const per = BigInt(line.per ?? 1);
  return Number((BigInt(units) * line.price + per - 1n) / per);
}
const SMS = priced('sms.out', 1);
const MMS = priced('mms.out', 1);

const words = (length: number): string => 'Your order is ready to collect at the front desk today. '.repeat(10).slice(0, length);
const ONE_SEGMENT = 'Your order is ready.';
const TWO_SEGMENTS = words(200);
const THREE_SEGMENTS = words(400);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(20_000), Buffer.from([0xff, 0xd9])]);
const FILTERED = { code: '30007', message: 'Message filtered by the carrier as likely spam.' };

interface Message {
  id: string;
  conversationId: string;
  channel: string;
  status: string;
  statusDetail: string | null;
}
interface Usage {
  id: string;
  subAccountId: string | null;
  item: string;
  units: number;
  outcome: string;
  charge: { amountMicros: number; currency: string } | null;
}
interface WalletNow {
  balance: number;
  reserved: number;
}
interface Talker {
  contactId: string;
  phone: string;
  conversationId: string;
}

interface Line {
  item: string;
  units: number;
  outcome: string;
  charge: number;
}
interface Seen {
  channel: string;
  status: string;
  carrier: { files: number; characters: number; segments: number }[];
  lines: Line[];
  spent: number;
  held: number;
  relay: string[];
}

interface Scenario {
  input(h: Harness, to: Talker): Promise<Record<string, unknown>>;
  refused?: true;
  scheduled?: true;
  abroad?: true;
}

const sam = (h: Harness): Driver => rest(h, SAM);

async function picture(h: Harness, to: Talker, channel?: 'sms' | 'mms'): Promise<string> {
  const file = ok<{ id: string; blocked: boolean }>(
    await sam(h).call('conversations.attachments.upload', { conversationId: to.conversationId, fileName: `order-${randomBytes(3).toString('hex')}.jpg`, contentType: 'image/jpeg', contentBase64: JPEG.toString('base64'), ...(channel ? { channel } : {}) }),
    'uploading the picture',
  );
  if (file.blocked) throw new Error('the scan blocked the picture');
  return file.id;
}

const SCENARIOS = {
  smsPicture: { input: async (h, to) => ({ conversationId: to.conversationId, channel: 'sms', attachmentIds: [await picture(h, to, 'sms')] }) },
  smsPictureLong: { input: async (h, to) => ({ conversationId: to.conversationId, channel: 'sms', body: THREE_SEGMENTS, attachmentIds: [await picture(h, to, 'sms')] }) },
  unnamedPicture: { input: async (h, to) => ({ conversationId: to.conversationId, attachmentIds: [await picture(h, to)] }) },
  scheduledPicture: {
    scheduled: true,
    input: async (h, to) => ({ conversationId: to.conversationId, channel: 'sms', attachmentIds: [await picture(h, to, 'sms')], scheduledAt: new Date(h.clock.now() + 5 * MINUTE).toISOString() }),
  },
  smsPictureRefused: { refused: true, input: async (h, to) => ({ conversationId: to.conversationId, channel: 'sms', attachmentIds: [await picture(h, to, 'sms')] }) },
  text: { input: (_h, to) => Promise.resolve({ conversationId: to.conversationId, channel: 'sms', body: ONE_SEGMENT }) },
  textLong: { input: (_h, to) => Promise.resolve({ conversationId: to.conversationId, channel: 'sms', body: TWO_SEGMENTS }) },
  mmsPicture: { input: async (h, to) => ({ conversationId: to.conversationId, channel: 'mms', body: ONE_SEGMENT, attachmentIds: [await picture(h, to, 'mms')] }) },
  mmsPictureLong: { input: async (h, to) => ({ conversationId: to.conversationId, channel: 'mms', body: THREE_SEGMENTS, attachmentIds: [await picture(h, to, 'mms')] }) },
  mmsTwoPictures: { input: async (h, to) => ({ conversationId: to.conversationId, channel: 'mms', attachmentIds: [await picture(h, to, 'mms'), await picture(h, to, 'mms')] }) },
  mmsNoFile: { input: (_h, to) => Promise.resolve({ conversationId: to.conversationId, channel: 'mms', body: ONE_SEGMENT }) },
  mmsPictureRefused: { refused: true, input: async (h, to) => ({ conversationId: to.conversationId, channel: 'mms', attachmentIds: [await picture(h, to, 'mms')] }) },
  mmsAbroad: { abroad: true, input: async (h, to) => ({ conversationId: to.conversationId, channel: 'mms', body: ONE_SEGMENT, attachmentIds: [await picture(h, to, 'mms')] }) },
} satisfies Record<string, Scenario>;
type Name = keyof typeof SCENARIOS;
const NAMES = Object.keys(SCENARIOS) as Name[];

const HOWS = ['directly', 'through the relay'] as const;
type How = (typeof HOWS)[number];

describe('what the Wallet charges for a text with a file, directly and through the relay', () => {
  const harnesses = new Map<How, Harness>();
  const numbers = new Map<Harness, string>();
  const facts = {} as Record<How, Record<Name, Seen>>;
  const idle = new Map<Harness, number>();

  async function wallet(h: Harness): Promise<WalletNow> {
    const { account } = ok<{ account: { balance: { amountMicros: number }; reserved: { amountMicros: number } } | null }>(await rest(h, OWNER, null).call('wallet.get', {}), "reading Harbor's Wallet");
    if (account === null) throw new Error("Harbor's Owner reads no Account Wallet");
    return { balance: account.balance.amountMicros, reserved: account.reserved.amountMicros };
  }
  async function usage(h: Harness): Promise<Usage[]> {
    return ok<{ usage: Usage[] }>(await rest(h, OWNER, null).call('wallet.usage.list', { subAccountId: h.world.subAccount('Acme').id, limit: 200 }), "reading Acme's usage").usage;
  }
  async function quiet(h: Harness, what: string): Promise<void> {
    await poll(
      async () => {
        await h.engine?.settle();
        return (await wallet(h)).reserved === idle.get(h) ? true : null;
      },
      `${what}: the Wallet holding nothing more`,
      60_000,
    ).catch(() => undefined);
  }
  const message = async (h: Harness, id: string) => ok<Message>(await sam(h).call('conversations.messages.get', { id }), 'reading the message');

  let phones = 0;
  async function talkingTo(h: Harness, name: string, abroad = false): Promise<Talker> {
    const phone = abroad ? `+49151${String(10_000_000 + ++phones).padStart(8, '0')}` : `+1312555${String(1000 + ++phones).padStart(4, '0')}`;
    const contact = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName: `Ada ${name}`, phone }), `adding a Contact for ${name}`);
    const lines = (await usage(h)).length;
    const first = ok<Message>(await sam(h).call('conversations.send', { contactId: contact.id, channel: 'sms', channelAccountId: numbers.get(h) ?? '', body: 'Hello from Acme.' }), `${name}: a first text`);
    await poll(async () => {
      await h.engine?.settle();
      return h.fakes.sms.sent.some((m) => m.to === phone) ? true : null;
    }, `${name}: the first text at the carrier`);
    await poll(async () => ((await usage(h)).length > lines ? true : null), `${name}: the first text charged`, 60_000);
    await quiet(h, `${name}: the first text`);
    return { contactId: contact.id, phone, conversationId: first.conversationId };
  }

  async function run(h: Harness, name: Name): Promise<Seen> {
    const scenario: Scenario = SCENARIOS[name];
    const to = await talkingTo(h, name, scenario.abroad === true);
    const input = await scenario.input(h, to);
    const before = new Set((await usage(h)).map((line) => line.id));
    const walletBefore = await wallet(h);
    const mark = h.fakes.sms.sent.length;
    const relayAt = h.fakes.relay.calls.length;
    const ended = new Set(scenario.refused ? ['failed', 'undelivered', 'blocked', 'cancelled'] : ['sent', 'delivered', 'read']);
    let last: Message;
    if (scenario.refused) h.fakes.sms.failNext(FILTERED);
    try {
      const sent = ok<Message>(await sam(h).call('conversations.send', input), `${name}: sending`);
      last = await poll(async () => {
        if (scenario.scheduled) await later(h, MINUTE);
        else await h.engine?.settle();
        const now = await message(h, sent.id);
        return ended.has(now.status) ? now : null;
      }, `${name}: the message ${scenario.refused ? 'failing' : 'going'}`).catch(async (error: unknown) => {
        throw new Error(`${String(error)}: the message is ${JSON.stringify(await message(h, sent.id)).slice(0, 600)}`);
      });
    } finally {
      if (scenario.refused) h.fakes.sms.failNext(FILTERED, 0);
    }
    if (!scenario.refused) await poll(async () => ((await usage(h)).some((line) => !before.has(line.id)) ? true : null), `${name}: a line in the Wallet`, 60_000).catch(() => undefined);
    await quiet(h, name);
    await later(h, 10 * MINUTE);
    const walletAfter = await wallet(h);
    const lines = (await usage(h))
      .filter((line) => !before.has(line.id))
      .map((line) => ({ item: line.item, units: line.units, outcome: line.outcome, charge: line.charge?.amountMicros ?? Number.NaN }))
      .sort((a, b) => a.item.localeCompare(b.item) || a.units - b.units);
    return {
      channel: last.channel,
      status: (await message(h, last.id)).status,
      carrier: h.fakes.sms.sent
        .slice(mark)
        .filter((m) => m.to === to.phone)
        .map((m) => ({ files: m.media?.length ?? 0, characters: m.body.length, segments: textSegments(m.body).segments })),
      lines,
      spent: walletBefore.balance - walletAfter.balance,
      held: walletAfter.reserved - walletBefore.reserved,
      relay: h.fakes.relay.calls
        .slice(relayAt)
        .filter((call) => (call.seam === 'send.sms' || call.seam === 'send.mms') && call.method === 'send')
        .map((call) => `${call.seam ?? ''}:${call.status ?? 'none'}`),
    };
  }

  beforeAll(async () => {
    harnesses.set('directly', await established(await boot({ template: await acceptanceTemplate(), engine: true })));
    harnesses.set('through the relay', await established(await boot({ template: await acceptanceTemplate(), engine: true, relay: { texts: true } })));
    for (const how of HOWS) {
      const h = harnesses.get(how);
      if (!h) throw new Error(`no install ${how}`);
      await readyToText(h);
      const accounts = ok<{ channelAccounts: { id: string; address: string | null }[] }>(await rest(h, OWNER).call('channel-accounts.list', {}), 'listing Channel accounts');
      numbers.set(h, accounts.channelAccounts.find((a) => a.address === ACME_MAIN)?.id ?? '');
      await h.engine?.settle();
      idle.set(h, (await wallet(h)).reserved);
      const seen = {} as Record<Name, Seen>;
      for (const name of NAMES) seen[name] = await run(h, name);
      facts[how] = seen;
      for (const name of NAMES) {
        const scenario: Scenario = SCENARIOS[name];
        const one = seen[name];
        const files = name === 'mmsTwoPictures' ? 2 : name === 'text' || name === 'textLong' || name === 'mmsNoFile' || name === 'mmsAbroad' ? 0 : 1;
        const went = scenario.refused ? [] : [files];
        if (JSON.stringify(one.carrier.map((m) => m.files)) !== JSON.stringify(went)) throw new Error(`${how}, ${name}: the carrier took ${JSON.stringify(one.carrier)}, where a message with ${JSON.stringify(went)} files was sent`);
        const asked = one.relay.some((call) => call.endsWith(':200'));
        if (how === 'through the relay' && !asked) throw new Error(`${name}: the relay was asked for no send (${JSON.stringify(one.relay)})`);
        if (how === 'directly' && one.relay.length > 0) throw new Error(`${name}: sent directly, and the relay was asked ${JSON.stringify(one.relay)}`);
      }
    }
  }, 20 * MINUTE);
  afterAll(async () => {
    for (const h of harnesses.values()) await h.close();
  });

  const oneMms = { lines: [{ item: 'mms.out', units: 1, outcome: 'settled', charge: MMS }], spent: MMS };
  const charged = (seen: Seen) => ({ lines: seen.lines, spent: seen.spent });
  const sum = (seen: Seen): number => seen.lines.reduce((total, line) => total + line.charge, 0);

  it('regression: a picture sent on the sms Channel directly is charged the MMS price once, as one mms.out line, and nothing at the SMS price', () => {
    const seen = facts['directly'].smsPicture;
    expect(charged(seen)).toEqual(oneMms);
    expect(seen.lines.filter((line) => line.item === 'sms.out')).toEqual([]);
    expect(sum(seen)).toBe(MMS);
  });

  it('regression: a picture sent on the sms Channel through the relay is charged the MMS price once, as one mms.out line, and nothing at the SMS price', () => {
    const seen = facts['through the relay'].smsPicture;
    expect(charged(seen)).toEqual(oneMms);
    expect(seen.lines.filter((line) => line.item === 'sms.out')).toEqual([]);
    expect(sum(seen)).toBe(MMS);
  });

  it('regression: a picture sent on the sms Channel with three segments of words is charged the MMS price once, as one mms.out line, not its segments', () => {
    for (const how of HOWS) expect(charged(facts[how].smsPictureLong), how).toEqual(oneMms);
  });

  it('regression: a reply with a picture that names no Channel is charged the MMS price once, as one mms.out line', () => {
    for (const how of HOWS) expect(charged(facts[how].unnamedPicture), how).toEqual(oneMms);
  });

  it('regression: a picture scheduled on the sms Channel is charged the MMS price once when it goes, as one mms.out line', () => {
    for (const how of HOWS) expect(charged(facts[how].scheduledPicture), how).toEqual(oneMms);
  });

  it('a text with no file is charged by its segments at the SMS price, as one sms.out line, and writes no mms.out line: one segment and two', () => {
    for (const how of HOWS) {
      expect(charged(facts[how].text), how).toEqual({ lines: [{ item: 'sms.out', units: 1, outcome: 'settled', charge: SMS }], spent: SMS });
      expect(charged(facts[how].textLong), how).toEqual({ lines: [{ item: 'sms.out', units: 2, outcome: 'settled', charge: 2 * SMS }], spent: 2 * SMS });
    }
  });

  it('a picture sent on the mms Channel is charged the MMS price once, as one mms.out line, however long its words, and writes no sms.out line', () => {
    for (const how of HOWS) {
      expect(charged(facts[how].mmsPicture), how).toEqual(oneMms);
      expect(charged(facts[how].mmsPictureLong), how).toEqual(oneMms);
    }
  });

  it('no send is charged both an SMS and an MMS price: each writes lines of one item only, what leaves the Wallet is what its lines charge, and nothing stays held', () => {
    for (const how of HOWS) {
      for (const name of NAMES) {
        const seen = facts[how][name];
        expect(new Set(seen.lines.map((line) => line.item)).size, `${how}, ${name}: ${JSON.stringify(seen.lines)}`).toBeLessThanOrEqual(1);
        expect([sum(seen), seen.held], `${how}, ${name}: ${JSON.stringify(seen.lines)}`).toEqual([seen.spent, 0]);
      }
    }
  });

  it('two pictures in one message on the mms Channel are charged the MMS price once', () => {
    for (const how of HOWS) expect(charged(facts[how].mmsTwoPictures), how).toEqual(oneMms);
  });

  it('regression: words alone sent on the mms Channel, with no file, are charged as an SMS of one segment, 8,300, and no mms.out', () => {
    for (const how of HOWS) {
      const seen = facts[how].mmsNoFile;
      expect(seen.carrier.map((m) => m.files), how).toEqual([0]);
      expect(charged(seen), how).toEqual({ lines: [{ item: 'sms.out', units: 1, outcome: 'settled', charge: SMS }], spent: SMS });
      expect(seen.lines.filter((line) => line.item === 'mms.out'), how).toEqual([]);
    }
  });

  it('regression: a picture on the mms Channel to a phone abroad, which goes as a text with a link and no file, is charged as an SMS of the segments that went at its country\'s line (sms.out.de), and no mms.out', () => {
    for (const how of HOWS) {
      const seen = facts[how].mmsAbroad;
      expect([seen.channel, seen.carrier.map((m) => [m.files, m.characters > ONE_SEGMENT.length])], how).toEqual(['mms', [[0, true]]]);
      const segments = seen.carrier[0]?.segments ?? 0;
      expect(segments, how).toBeGreaterThan(1);
      expect(charged(seen), how).toEqual({ lines: [{ item: 'sms.out.de', units: segments, outcome: 'settled', charge: segments * priced('sms.out.de', 1) }], spent: segments * priced('sms.out.de', 1) });
      expect(seen.lines.filter((line) => line.item === 'mms.out'), how).toEqual([]);
    }
  });

  it('a picture the carrier refuses is charged nothing on either Channel: the message fails, what the Wallet held goes back, and its one line is of no units and no charge', () => {
    for (const how of HOWS) {
      for (const [name, item] of [['mmsPictureRefused', 'mms.out'], ['smsPictureRefused', 'mms.out']] as const) {
        const seen = facts[how][name];
        expect({ status: seen.status, spent: seen.spent, held: seen.held, lines: seen.lines.map((line) => ({ ...line, item: line.item === item ? 'its item' : line.item })) }, `${how}, ${name}`).toEqual({
          status: 'failed',
          spent: 0,
          held: 0,
          lines: [{ item: 'its item', units: 0, outcome: 'released', charge: 0 }],
        });
      }
    }
  });

  it('regression: the estimate of a text with a file states the MMS price, 21,000, as it is charged', () => {
    const h = harnesses.get('directly');
    if (!h) throw new Error('no install directly');
    const conversationId = randomUUID();
    const inAnHour = new Date(h.clock.now() + 60 * MINUTE).toISOString();
    const stated = (input: Record<string, unknown>): number | null => h.runtime.estimate('conversations.send', { conversationId, ...input })?.amountMicros ?? null;
    expect({
      text: stated({ channel: 'sms', body: ONE_SEGMENT }),
      textLong: stated({ channel: 'sms', body: TWO_SEGMENTS }),
    }).toEqual({ text: SMS, textLong: 2 * SMS });
    expect({
      smsPicture: stated({ channel: 'sms', attachmentIds: [randomUUID()] }),
      smsPictureLong: stated({ channel: 'sms', body: THREE_SEGMENTS, attachmentIds: [randomUUID()] }),
      unnamedPicture: stated({ attachmentIds: [randomUUID()] }),
      mmsPicture: stated({ channel: 'mms', body: ONE_SEGMENT, attachmentIds: [randomUUID()] }),
      scheduledPicture: stated({ channel: 'sms', attachmentIds: [randomUUID()], scheduledAt: inAnHour }),
    }).toEqual({ smsPicture: MMS, smsPictureLong: MMS, unnamedPicture: MMS, mmsPicture: MMS, scheduledPicture: MMS });
  });
});
