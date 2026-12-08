// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { fund, marketingReady } from './attack-email.ts';
import { arrives, connected } from './attack-mail-sync.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';

const ADMIN = 'Acme Admin';
const MINUTE = 60_000;
const LONG = 10 * MINUTE;
const TAG = newId().slice(-5).toLowerCase();

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h);
  await marketingReady(h);
  const org = await h.tenant(OWNER, null);
  const rights = { contacts: ['view'], conversations: ['view'], email: ['view'] };
  for (const [who, field] of [
    ['Sam', 'email'],
    ['Kim', 'phone'],
  ] as const) {
    const roleId = (await h.roles.create(org, { name: `Front desk ${field} ${TAG}`, rights, hiddenFields: [field] })).id;
    if (!roleId) throw new Error('the Role has no id');
    await h.roles.assign(org, h.world.user(who).id, { roleId });
  }
}, 10 * MINUTE);
afterAll(async () => {
  if (h) for (const who of ['Sam', 'Kim']) await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, { builtIn: 'user' }).catch(() => undefined);
  await h?.close();
});

const admin = (): Driver => rest(h, ADMIN);
const READERS = { owner: () => rest(h, OWNER, 'Acme'), sam: () => rest(h, 'Sam', 'Acme'), kim: () => rest(h, 'Kim', 'Acme') } as const;
type Reader = keyof typeof READERS;

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Dan', 'Okafor'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Grace', 'Whitfield'],
];
let met = 0;

async function patient(withPhone = false): Promise<{ id: string; email: string; phone: string }> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const number = withPhone ? phone() : '';
  const id = ok<{ id: string }>(await admin().call('contacts.create', { firstName, lastName, email, ...(withPhone ? { phone: number } : {}) }), `adding ${firstName} ${lastName}`).id;
  return { id, email, phone: number };
}

interface Message {
  id: string;
  conversationId: string;
  status: string;
  statusDetail: string | null;
  from: string | null;
  to: string[];
}

const messageOf = async (id: string): Promise<Message> => ok<Message>(await READERS.owner().call('conversations.messages.get', { id }), 'reading the message');

const ENDED = new Set(['blocked', 'failed', 'undelivered', 'cancelled', 'sent', 'delivered', 'read']);

async function ended(id: string): Promise<Message> {
  let message = await messageOf(id);
  for (let i = 0; i < 30 && !ENDED.has(message.status); i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    message = await messageOf(id);
    if (!ENDED.has(message.status)) await h.dispatch?.move(MINUTE);
  }
  return message;
}

async function leaves(input: Record<string, unknown>, meanwhile: (waiting: Message) => Promise<void>): Promise<{ waiting: Message; message: Message }> {
  const answered = ok<Message>(
    await admin().call('conversations.send', {
      channel: 'email',
      body: 'Your treatment plan is ready to review.',
      purpose: 'informational:treatment',
      ...input,
      scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString(),
    }),
    `scheduling ${String(input['subject'])}`,
  );
  const waiting = await messageOf(answered.id);
  await meanwhile(waiting);
  await h.dispatch?.move(61 * MINUTE);
  return { waiting, message: await ended(answered.id) };
}

interface Line {
  recordKind: string;
  recordId: string;
  before: unknown;
  after: unknown;
}

interface MessageLines {
  text: string;
  details: (string | null)[];
  ended: string | null;
}

async function linesOf(who: Reader, message: Message): Promise<MessageLines> {
  const out: Outcome = await READERS[who]().call('activity-log.list', { recordId: message.id, limit: 200 });
  if (!out.ok) return { text: `refused: ${out.error.code}`, details: [], ended: null };
  const lines = (out.data as { entries: { lines: Line[] }[] }).entries.flatMap((e) => e.lines).filter((l) => l.recordKind === 'message' && l.recordId === message.id);
  const after = (l: Line) => (l.after ?? {}) as { status?: string; statusDetail?: string | null };
  return {
    text: JSON.stringify(out.data),
    details: lines.map((l) => after(l).statusDetail ?? null),
    ended: lines.map(after).find((a) => a.status === message.status)?.statusDetail ?? null,
  };
}

const naming = (text: string, values: readonly string[]): string[] => values.filter((v) => text.toLowerCase().includes(v.toLowerCase()));

const numbersIn = (text: string | null): string[] => text?.match(/\+[1-9]\d{6,14}/g) ?? [];

describe("an email held as it leaves by a Cc who turned on Do Not Disturb while it waited, the address typed in capitals: the message's Activity log line", () => {
  it('reads "a copy" and no address for a Role that hides email; the Owner and a Role that hides only the phone read the Cc\'s address', async () => {
    const rosa = await patient();
    const dan = await patient();
    const { waiting, message } = await leaves({ contactId: rosa.id, subject: `Your treatment plan ${key('s')}`, cc: [dan.email.toUpperCase()] }, async () => {
      ok(await admin().call('contacts.dnd.set', { id: dan.id, channels: ['email'], on: true }), 'he turns on email Do Not Disturb while it waits');
    });
    const owner = await linesOf('owner', message);
    const sam = await linesOf('sam', message);
    const kim = await linesOf('kim', message);
    expect(
      {
        status: [waiting.status, message.status],
        owner: owner.ended?.toLowerCase() ?? null,
        kim: kim.ended?.toLowerCase() ?? null,
        sam: sam.ended,
        samNames: naming(sam.text, [dan.email, rosa.email]),
        samEveryLine: sam.details.filter((d) => d !== null && naming(d, [dan.email]).length > 0),
      },
      `sam: ${sam.text.slice(0, 1500)}`,
    ).toEqual({
      status: ['scheduled', 'blocked'],
      owner: `Not sent: ${dan.email} can't receive email (Do Not Disturb). Remove them from Cc to send it.`.toLowerCase(),
      kim: `Not sent: ${dan.email} can't receive email (Do Not Disturb). Remove them from Cc to send it.`.toLowerCase(),
      sam: "Not sent: a copy can't receive email (Do Not Disturb). Remove it from Cc to send it.",
      samNames: [],
      samEveryLine: [],
    });
  }, LONG);
});

describe("a text the carrier refused in words that name the patient's number and the practice's: the message's Activity log line", () => {
  it('shows no number in international form in its status words to a Role that hides the phone; the Owner and a Role that hides only email read both numbers', async () => {
    const number = await connectNumber(h, 'Acme');
    const rosa = await patient(true);
    const words = `The carrier could not deliver to ${rosa.phone} from ${number.number}: the number is a landline.`;
    h.fakes.sms.failNext({ code: '30006', message: words });
    let message: Message;
    try {
      const sent = ok<Message>(await admin().call('conversations.send', { contactId: rosa.id, channel: 'sms', channelAccountId: number.id, body: 'Reply YES to confirm your check-up on Tuesday.' }), 'texting her');
      message = await ended(sent.id);
    } finally {
      h.fakes.sms.failNext({ code: '30006', message: words }, 0);
    }
    const owner = await linesOf('owner', message);
    const sam = await linesOf('sam', message);
    const kim = await linesOf('kim', message);
    expect(
      {
        status: message.status,
        owner: { words: owner.ended?.includes(words) ?? false, numbers: numbersIn(owner.ended) },
        sam: numbersIn(sam.ended),
        kim: { numbers: numbersIn(kim.ended), everyLine: kim.details.flatMap(numbersIn), names: naming(kim.text, [rosa.phone, number.number]), hidden: kim.ended?.includes('hidden') ?? false },
      },
      `owner: ${owner.ended ?? 'none'} ## kim: ${kim.text.slice(0, 1500)}`,
    ).toEqual({
      status: 'failed',
      owner: { words: true, numbers: [rosa.phone, number.number] },
      sam: [rosa.phone, number.number],
      kim: { numbers: [], everyLine: [], names: [], hidden: true },
    });
  }, LONG);
});

describe("an email the provider refused in words that name the practice's own sending address and the patient's: the message's Activity log line", () => {
  it("hides the sending address with the patient's only for a Role that hides email; the Owner and a Role that hides only the phone read both", async () => {
    const rosa = await patient();
    let from = '';
    let words = '';
    let message: Message;
    try {
      ({ message } = await leaves({ contactId: rosa.id, subject: `Your check-up reminder ${key('s')}` }, (waiting) => {
        from = waiting.from ?? '';
        words = `The sending address ${from} may not yet send to ${rosa.email}.`;
        h.fakes.email.failNext({ code: 'MessageRejected', message: words });
        return Promise.resolve();
      }));
    } finally {
      h.fakes.email.failNext({ code: 'MessageRejected', message: words }, 0);
    }
    const owner = await linesOf('owner', message);
    const sam = await linesOf('sam', message);
    const kim = await linesOf('kim', message);
    const both = [from, rosa.email];
    expect(
      {
        from: from.includes('@'),
        status: message.status,
        owner: { words: owner.ended?.includes(words) ?? false, names: naming(owner.ended ?? '', both) },
        kim: naming(kim.ended ?? '', both),
        sam: { names: naming(sam.text, both), hidden: (sam.ended?.match(/hidden/g) ?? []).length },
      },
      `owner: ${owner.ended ?? 'none'} ## sam: ${sam.ended ?? 'none'}`,
    ).toEqual({
      from: true,
      status: 'failed',
      owner: { words: true, names: both },
      kim: both,
      sam: { names: [], hidden: 2 },
    });
  }, LONG);
});

describe("mail a User's private mailbox took from a patient, with Conversations' own hook on the message kind beside Email's rule", () => {
  it('shows to that User alone: the Admin, the Owner and another User find the message neither in the conversation nor by its id', async () => {
    const box = await connected(h, 'Acme User', 'gmail', `frontdesk.${TAG}.${key('m')}@acme.example`.toLowerCase());
    const rosa = await patient();
    const subject = `Question about my crown ${key('s')}`;
    await h.fakes.gmail.deliver(box.address, { from: rosa.email, subject, text: 'Is it normal for the new crown to feel high?' });
    const mine = await arrives(h, rosa.id, 'Acme User', subject);
    const others = { admin: admin(), owner: READERS.owner(), sam: READERS.sam() };
    const byId: Record<string, string> = {};
    const inThread: Record<string, number> = {};
    for (const [who, d] of Object.entries(others)) {
      const got = await d.call('conversations.messages.get', { id: mine.id });
      byId[who] = got.ok ? 'ok' : got.error.code;
      const thread = await d.call('conversations.messages.list', { conversationId: mine.conversationId, limit: 200 });
      inThread[who] = thread.ok ? (thread.data as { messages: { id: string }[] }).messages.filter((m) => m.id === mine.id).length : 0;
    }
    const own = await rest(h, 'Acme User').call('conversations.messages.get', { id: mine.id });
    expect({ visibility: box.visibility, own: own.ok ? 'ok' : own.error.code, byId, inThread }).toEqual({
      visibility: 'private',
      own: 'ok',
      byId: { admin: 'not_found', owner: 'not_found', sam: 'not_found' },
      inThread: { admin: 0, owner: 0, sam: 0 },
    });
  }, LONG);
});
