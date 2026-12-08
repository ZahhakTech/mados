// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { readPdfPages } from '../../tests/src/pdf.ts';
import { writeIn, handle, unique } from '../_support/channels.ts';
import { CAST_SENDER, mailbox, mailToSam, sender } from '../_support/email.ts';
import { KIM, USER, V, channelAccount, conversationsOf, entriesOf, fresh, freshPhone, numberOf, sms, textIn, texted, waitFor, without, type Message } from '../_support/messaging.ts';
import { P } from '../_support/phone.ts';
import { developerApp, install } from '../_support/platform.ts';
import * as A from '../contracts/account.ts';
import { ADMIN, OWNER, R, call, cast, done, forbidden, mentions, open, poll, refused, rest, shaped, withRole } from '../_support/steps.ts';
import { person } from '../conversations/people.ts';

const BIRCH_ADMIN = 'Birch Admin';

const flat = (text: string): string => text.replace(/\s+/g, '');
const has = (text: string, needle: string): boolean => flat(text).includes(flat(needle));
const occurrences = (text: string, needle: string): number => flat(text).split(flat(needle)).length - 1;

interface Exported {
  file: { fileId: string; url: string; expiresAt: string; entryCount: number };
  bytes: Uint8Array;
  pages: string[];
  text: string;
  ms: number;
  type: string;
  disposition: string;
}

async function pdfOf(h: Harness, expect: Expect, d: Driver, ids: readonly string[], what: string): Promise<Exported> {
  const started = Date.now();
  const outcome = await call(d, V.Export, { conversationIds: [...ids], format: 'pdf' });
  const file = shaped(expect, V.Export, outcome, what);
  const response = await open(h, file.url);
  expect.equal(response.status, 200, `${what}: the link opens`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const ms = Date.now() - started;
  expect.equal(Buffer.from(bytes.subarray(0, 5)).toString('latin1'), '%PDF-', `${what}: the file is a PDF`);
  const read = await readPdfPages(bytes.slice());
  return {
    file,
    bytes,
    pages: read.text,
    text: read.text.join('\n'),
    ms,
    type: response.headers.get('content-type') ?? '',
    disposition: response.headers.get('content-disposition') ?? '',
  };
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function headed(text: string, who: string, channel: string, label: string, body: string): boolean {
  const pattern = `${escape(who)}\\s+${escape(channel)}\\s*·\\s*${label}\\s*·\\s*\\d{1,2}:\\d{2}\\s+${escape(body)}`;
  return new RegExp(pattern).test(text.replace(/\s+/g, ' '));
}

function dictionaries(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('latin1').replace(/stream\r?\n[\s\S]*?endstream/g, 'stream endstream');
}

const ACTIVE = [/\/URI\b/, /\/JavaScript\b/, /\/JS\b/, /\/Launch\b/, /\/OpenAction\b/, /\/AA\b/, /\/SubmitForm\b/, /\/GoToR\b/, /\/Annots\b/];

async function exportFiles(h: Harness, subAccount = 'Acme'): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM owned_files WHERE sub_account_id = $1 AND owner_kind = 'conversation-export'",
    [h.world.subAccount(subAccount).id],
  );
  return Number(rows[0]?.n ?? 0);
}

function jpeg(kb: number): string {
  const bytes = Buffer.alloc(kb * 1024);
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  bytes.set([0xff, 0xd9], bytes.length - 2);
  return bytes.toString('base64');
}

async function zoneOf(h: Harness, subAccount = 'Acme'): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ tz: string | null }>('SELECT time_zone AS tz FROM client_settings WHERE sub_account_id = $1', [h.world.subAccount(subAccount).id]);
  return rows[0]?.tz ?? 'UTC';
}

function log(label: string, value: unknown): void {
  console.log(`PDFX ${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}

interface Sink {
  ada: { id: string; name: string; email: string; phone: string };
  adaConversations: string[];
  smsConversation: string;
  telegram: { conversation: string; body: string };
  bob: { id: string; conversation: string; blockedBody: string; detail: string };
  marks: {
    inSms: string;
    outSms: string;
    photoBody: string;
    photoName: string;
    photoBytes: number;
    emailSubject: string;
    emailBody: string;
    emailCc: string;
    privateSubject: string;
    callNote: string;
    callOutcome: string;
    callAt: string;
    comment: string;
  };
  entries: Message[];
  sam: string;
}

const sinks = new WeakMap<Harness, Promise<Sink>>();

function sink(h: Harness, expect: Expect): Promise<Sink> {
  let made = sinks.get(h);
  if (!made) {
    made = makeSink(h, expect);
    sinks.set(h, made);
  }
  return made;
}

async function makeSink(h: Harness, expect: Expect): Promise<Sink> {
  const sam = rest(h, USER);
  const ada = await person(h, expect, 'Ada Lovelace', true);
  const marks = {
    inSms: fresh('Hello, can I book a cleaning on Tuesday'),
    outSms: fresh('Of course, Tuesday at ten works for us'),
    photoBody: fresh('Here is the quote photo'),
    photoName: 'kitchen-quote.jpg',
    photoBytes: 20 * 1024,
    emailSubject: fresh('Your cleaning quote'),
    emailBody: fresh('Please find the quote details below'),
    emailCc: 'office@acme.example',
    privateSubject: fresh('Private renewal terms'),
    callNote: fresh('Prefers mornings'),
    callOutcome: 'Booked',
    callAt: '2026-11-10T21:47:00.000Z',
    comment: fresh('Internal only VIP discount agreed'),
  };
  const { conversation } = await texted(h, expect, ada, marks.inSms);
  await done(expect, sam, V.Send, { conversationId: conversation.id, channel: 'sms', body: marks.outSms }, 'Sam answers Ada by SMS');
  const photo = await done(
    expect,
    sam,
    V.Upload,
    { conversationId: conversation.id, fileName: marks.photoName, contentType: 'image/jpeg', contentBase64: jpeg(20), channel: 'sms' },
    'Sam uploads a 20 KB photo',
  );
  await done(expect, sam, V.Send, { conversationId: conversation.id, channel: 'sms', body: marks.photoBody, attachmentIds: [photo.id] }, 'Sam sends Ada the photo');
  await sender(h, expect);
  await done(
    expect,
    sam,
    V.Send,
    { contactId: ada.id, channel: 'email', from: CAST_SENDER, subject: marks.emailSubject, body: marks.emailBody, cc: [marks.emailCc] },
    'Sam emails Ada from hello@acme.example',
  );
  await mailbox(h, expect);
  await mailToSam(h, expect, ada.id, ada.email ?? '', marks.privateSubject);
  await done(
    expect,
    sam,
    P.CallLog,
    { contactId: ada.id, direction: 'outbound', at: marks.callAt, durationSeconds: 252, outcome: marks.callOutcome, note: marks.callNote },
    'Sam logs a 4:12 call',
  );
  await done(expect, sam, V.CommentAdd, { conversationId: conversation.id, body: marks.comment }, 'Sam adds an internal comment');

  const tgBody = unique('Telegram hello, are you open on Saturday');
  const tg = await writeIn(h, expect, 'telegram', { account: 'Acme Telegram bot', from: handle('tg'), name: 'Grace Hopper', body: tgBody });

  const bob = await person(h, expect, 'Bob');
  const stop = await texted(h, expect, bob, 'STOP');
  const blockedBody = fresh('Our spring offer');
  const blocked = await sms(h, expect, bob.id, blockedBody);
  expect.equal(blocked.status, 'blocked', 'the SMS to Bob after his STOP is blocked');

  const adaConversations = (await conversationsOf(h, expect, ada.id)).map((c) => c.id);
  const entries: Message[] = [];
  for (const id of [...adaConversations, tg.conversation.id, stop.conversation.id]) entries.push(...(await entriesOf(h, expect, id)));
  return {
    ada: { id: ada.id, name: `${ada.firstName ?? ''} ${ada.lastName ?? ''}`.trim(), email: ada.email ?? '', phone: ada.phone ?? '' },
    adaConversations,
    smsConversation: conversation.id,
    telegram: { conversation: tg.conversation.id, body: tgBody },
    bob: { id: bob.id, conversation: stop.conversation.id, blockedBody, detail: blocked.statusDetail ?? '' },
    marks,
    entries,
    sam: h.world.user(USER).name,
  };
}

const exported = new WeakMap<Harness, Promise<Exported>>();

function sinkPdf(h: Harness, expect: Expect): Promise<Exported> {
  let made = exported.get(h);
  if (!made) {
    made = (async () => {
      const s = await sink(h, expect);
      const pdf = await pdfOf(h, expect, rest(h, USER), [...s.adaConversations, s.telegram.conversation, s.bob.conversation], 'Sam exports the kitchen sink as a PDF');
      log('sink entryCount', pdf.file.entryCount);
      log('sink entries', s.entries.map((m) => ({ kind: m.kind, direction: m.direction, channel: m.channel, status: m.status, subject: m.subject, call: m.call, body: m.body.slice(0, 60) })));
      log('sink disposition', pdf.disposition);
      log('sink sam', s.sam);
      pdf.pages.forEach((page, i) => log(`sink page ${i + 1}`, page.slice(0, 2500)));
      return pdf;
    })();
    exported.set(h, made);
  }
  return made;
}

const RTL = '\u202E';
const RLM = '\u200F';
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

const FILLER = 'lorem ipsum dolor sit amet ';
const BODIES = {
  script: '<script>alert(1)</script> SCRIPTMARK',
  anchor: '<a href="javascript:alert(2)">click me</a> ANCHORMARK',
  json: '{"text":"x","link":"http://evil.example/pwn"} JSONMARK',
  bidi: `BIDIBEFORE${RTL}reversed${RLM}BIDIAFTER`,
  token: `TOKENSTART${'Qx'.repeat(2490)}TOKENEND`,
  emoji: 'EMOJIA\u{1F600}\u{1F600}\u{1F600}EMOJIB مرحبا EMOJIC 你好 EMOJID',
  token10k: `RUNSTART${'Rz'.repeat(4993)}RUNEND`,
  prose: `PROSESTART ${FILLER.repeat(1200)}`.slice(0, 29_990) + ' PROSEEND!',
  long: `LONGSTART ${'0123456789'.repeat(1990)} MIDDLEMARK ${FILLER.repeat(400)}`.slice(0, 29_990) + ' LONGEND!!',
} as const;
type BodyKey = keyof typeof BODIES;

async function hostileTalker(h: Harness, expect: Expect, keys: readonly BodyKey[]): Promise<{ ids: string[]; stored: Partial<Record<BodyKey, string>> }> {
  const phone = freshPhone();
  const contact = await cast(h, expect, 'Cy', { phone, firstName: `Cy${RTL}gnp`, lastName: `Rtl${RLM}Moran` });
  await channelAccount(h, expect, 'Acme main number');
  const stored: Partial<Record<BodyKey, string>> = {};
  for (const key of keys) {
    const body = BODIES[key];
    await textIn(h, expect, { from: phone, to: numberOf('Acme main number'), body }, `Cy texts the ${key} body`);
    const { message } = await waitFor(h, expect, contact.id, (m) => m.direction === 'inbound' && m.body.startsWith(body.slice(0, 10)), `the ${key} text`, 20_000);
    stored[key] = message.body;
  }
  return { ids: (await conversationsOf(h, expect, contact.id)).map((c) => c.id), stored };
}

interface HostileExport {
  pdf: Exported | null;
  refusal: string | null;
  stored: Partial<Record<BodyKey, string>>;
}

const hostiles = new WeakMap<Harness, Map<string, Promise<HostileExport>>>();

function hostile(h: Harness, expect: Expect, keys: readonly BodyKey[]): Promise<HostileExport> {
  let byKeys = hostiles.get(h);
  if (!byKeys) {
    byKeys = new Map();
    hostiles.set(h, byKeys);
  }
  const name = keys.join('+');
  let made = byKeys.get(name);
  if (!made) {
    made = (async () => {
      const { ids, stored } = await hostileTalker(h, expect, keys);
      const outcome = await call(rest(h, USER), V.Export, { conversationIds: ids, format: 'pdf' });
      if (!outcome.ok) {
        log(`hostile ${name} refused`, outcome.error);
        return { pdf: null, refusal: `${outcome.error.code}: ${outcome.error.message}`, stored };
      }
      const pdf = await pdfOf(h, expect, rest(h, USER), ids, `Sam exports Cy's ${name} conversation`);
      log(`hostile ${name} entryCount`, pdf.file.entryCount);
      log(`hostile ${name} stored lengths`, Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, v.length])));
      log(`hostile ${name} page 1`, (pdf.pages[0] ?? '').slice(0, 600));
      return { pdf, refusal: null, stored };
    })();
    byKeys.set(name, made);
  }
  return made;
}

async function rendered(h: Harness, expect: Expect, keys: readonly BodyKey[]): Promise<Exported> {
  const x = await hostile(h, expect, keys);
  expect.ok(x.pdf, `a conversation holding the ${keys.join(', ')} text${keys.length > 1 ? 's' : ''} exports as a PDF (got ${x.refusal ?? ''})`);
  return x.pdf as Exported;
}

const birches = new WeakMap<Harness, Promise<{ conversation: string; body: string }>>();

function birch(h: Harness, expect: Expect): Promise<{ conversation: string; body: string }> {
  let made = birches.get(h);
  if (!made) {
    made = (async () => {
      const phone = freshPhone();
      const zygmunt = await cast(h, expect, 'Zygmunt', { phone });
      await channelAccount(h, expect, 'Birch main number');
      const body = fresh('Birchonly secret gate code 4417');
      await textIn(h, expect, { from: phone, to: numberOf('Birch main number'), body }, 'Zygmunt texts Birch main number');
      const conversation = await poll(async () => {
        const list = await conversationsOf(h, expect, zygmunt.id, BIRCH_ADMIN, 'Birch');
        for (const c of list) {
          const found = (await entriesOf(h, expect, c.id, BIRCH_ADMIN, 'Birch')).some((m) => m.body === body);
          if (found) return c.id;
        }
        return null;
      }, "Zygmunt's text in Birch");
      return { conversation, body };
    })();
    birches.set(h, made);
  }
  return made;
}


const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u;
const CONTROL_ALL = new RegExp(CONTROL.source, 'gu');

function hasRtl(text: string, word: string): boolean {
  const folded = flat(text).replace(CONTROL_ALL, '').normalize('NFKC');
  return folded.includes(word) || folded.includes([...word].reverse().join(''));
}

function fontNames(bytes: Uint8Array): string[] {
  return [...dictionaries(bytes).matchAll(/\/BaseFont\s*\/([^\s/<>\[\]()]+)/g)].map((m) => m[1] ?? '');
}

const SCRIPTS = {
  arabicFirst: 'ليلى',
  arabicLast: 'حداد',
  hebrewFirst: 'נועה',
  hebrewLast: 'כהן',
  emoji: ['\u{1F600}', '\u{1F44D}', '❤', '✅', '\u{1F389}'],
  letters: ['Ǆ', 'ẞ', 'Ѐ', 'Ἇ', 'ữ'],
};

const scriptsPdfs = new WeakMap<Harness, Promise<Exported>>();

function scriptsPdf(h: Harness, expect: Expect): Promise<Exported> {
  let made = scriptsPdfs.get(h);
  if (!made) {
    made = (async () => {
      await channelAccount(h, expect, 'Acme main number');
      const arabicPhone = freshPhone();
      const arabic = await cast(h, expect, 'Cy', { phone: arabicPhone, firstName: SCRIPTS.arabicFirst, lastName: SCRIPTS.arabicLast });
      const e = SCRIPTS.emoji;
      const body = `EMA${e[0]}EMB${e[1]}EMC${e[2]}️EMD${e[3]}EME${e[4]}EMF ARA مرحبا بكم ARB LAT ${SCRIPTS.letters.join(' ')} LATB CJK 你好 CJKB`;
      const one = await texted(h, expect, arabic, body);
      const hebrewPhone = freshPhone();
      const hebrew = await cast(h, expect, 'Bob', { phone: hebrewPhone, firstName: SCRIPTS.hebrewFirst, lastName: SCRIPTS.hebrewLast });
      const two = await texted(h, expect, hebrew, 'HEA שלום עולם HEB');
      const pdf = await pdfOf(h, expect, rest(h, USER), [one.conversation.id, two.conversation.id], "Sam exports Laila's and Noa's conversations");
      pdf.pages.forEach((page, i) => log(`scripts page ${i + 1}`, page.slice(0, 1500)));
      log('scripts fonts', fontNames(pdf.bytes));
      return pdf;
    })();
    scriptsPdfs.set(h, made);
  }
  return made;
}

interface Activity {
  contact: { id: string; phone: string; email: string };
  conversation: string;
  texts: { first: string; second: string; third: string };
  note: string;
  task: string;
  comment: string;
}

const activities = new WeakMap<Harness, Promise<Activity>>();

function activity(h: Harness, expect: Expect): Promise<Activity> {
  let made = activities.get(h);
  if (!made) {
    made = (async () => {
      const sam = rest(h, USER);
      const ada = await person(h, expect, 'Ada Lovelace', true);
      const texts = { first: fresh('Activity first text from Ada'), second: fresh('Activity answer from Sam'), third: fresh('Activity last text from Ada') };
      const note = fresh('Activity note the side gate code is 4417');
      const task = fresh('Activity task call Ada back about the quote');
      const comment = fresh('Activity internal comment not for Ada');
      const { conversation } = await texted(h, expect, ada, texts.first);
      await done(expect, sam, R.NoteCreate, { recordIds: [ada.id], body: note }, 'Sam adds a note to Ada');
      await done(expect, sam, V.Send, { conversationId: conversation.id, channel: 'sms', body: texts.second }, 'Sam answers Ada');
      await done(expect, sam, R.TaskCreate, { title: task, recordIds: [ada.id] }, 'Sam adds a Task on Ada');
      await done(expect, sam, V.CommentAdd, { conversationId: conversation.id, body: comment }, 'Sam adds an internal comment');
      await texted(h, expect, ada, texts.third);
      return { contact: { id: ada.id, phone: ada.phone ?? '', email: ada.email ?? '' }, conversation: conversation.id, texts, note, task, comment };
    })();
    activities.set(h, made);
  }
  return made;
}

const at = (text: string, needle: string): number => flat(text).indexOf(flat(needle));

export default {
  'a Role without export in Conversations is refused and makes no file': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const before = await exportFiles(h);
    await withRole(h, USER, without('conversations', ['export']), async () => {
      forbidden(expect, await call(rest(h, USER), V.Export, { conversationIds: [s.smsConversation], format: 'pdf' }), 'Sam exports as a PDF without export in Conversations');
    });
    expect.equal(await exportFiles(h), before, 'no export file is made');
  },

  'an assigned-only User gets not_found for a Contact she does not see, and makes no file': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const control = await pdfOf(h, expect, rest(h, KIM), [s.smsConversation], 'Kim exports Ada as a plain User');
    expect.ok(has(control.text, s.marks.inSms), "Kim's PDF holds Ada's text");
    const before = await exportFiles(h);
    await withRole(h, KIM, 'assigned', async () => {
      refused(expect, await call(rest(h, KIM), V.Export, { conversationIds: [s.smsConversation], format: 'pdf' }), 'not_found', 'Kim, assigned only, exports a Contact not assigned to her');
    });
    expect.equal(await exportFiles(h), before, 'no export file is made');
  },

  'an App without the export scope is refused': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const dev = await developerApp(h, expect, 'pdf-archiver', ['contacts.view', 'conversations.view', 'conversations.export']);
    const { driver } = await install(h, expect, rest(h, ADMIN), dev.developerApp.id, { scopes: ['contacts.view', 'conversations.view'] });
    const before = await exportFiles(h);
    const outcome = await call(driver, V.Export, { conversationIds: [s.smsConversation], format: 'pdf' });
    forbidden(expect, outcome, 'the App exports a PDF without the export scope');
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['export'], 'the refusal names the missing scope');
    expect.equal(await exportFiles(h), before, 'no export file is made');
  },

  "Sam's private mailbox mail is left out of Kim's PDF": async ({ h, expect }) => {
    const s = await sink(h, expect);
    const ids = (await conversationsOf(h, expect, s.ada.id, KIM)).map((c) => c.id);
    const pdf = await pdfOf(h, expect, rest(h, KIM), ids, "Kim exports Ada's conversations");
    expect.ok(has(pdf.text, s.marks.inSms), "Kim's PDF holds the text she may see");
    expect.ok(!has(pdf.text, s.marks.privateSubject), "Kim's PDF leaves out the subject of Sam's private email");
    const kims: Message[] = [];
    for (const id of ids) kims.push(...(await entriesOf(h, expect, id, KIM)));
    const kimCount = kims.filter((m) => m.kind !== 'comment').length;
    const samCount = s.entries.filter((m) => m.kind !== 'comment' && s.adaConversations.includes(m.conversationId)).length;
    expect.equal(pdf.file.entryCount, kimCount, "Kim's entryCount is the entries she sees");
    expect.equal(kimCount, samCount - 1, "one fewer than Sam's: his private email");
  },

  "an export from Acme never shows Birch's Contact or text": async ({ h, expect }) => {
    const z = await birch(h, expect);
    const pdf = await sinkPdf(h, expect);
    expect.ok(!has(pdf.text, 'Zygmunt'), "Acme's PDF never names Birch's Contact");
    expect.ok(!has(pdf.text, 'Birchonly'), "Acme's PDF never holds Birch's text");
    expect.ok(z.conversation.length > 0, "Birch's conversation exists");
  },

  "a Birch conversation's id answers not_found in Acme, alone or beside one of Acme's, and makes no file": async ({ h, expect }) => {
    const s = await sink(h, expect);
    const z = await birch(h, expect);
    const before = await exportFiles(h);
    const beforeBirch = await exportFiles(h, 'Birch');
    refused(expect, await call(rest(h, USER), V.Export, { conversationIds: [z.conversation], format: 'pdf' }), 'not_found', "Sam exports Birch's conversation from Acme");
    refused(expect, await call(rest(h, ADMIN), V.Export, { conversationIds: [s.smsConversation, z.conversation], format: 'pdf' }), 'not_found', "Acme's Admin exports Ada's and Birch's conversations together");
    expect.equal(await exportFiles(h), before, 'no export file is made in Acme');
    expect.equal(await exportFiles(h, 'Birch'), beforeBirch, 'no export file is made in Birch');
  },

  "texts in and out show the Contact's name as heading, who wrote each, SMS, Received and Sent": async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await sinkPdf(h, expect);
    expect.ok(has(pdf.text, s.ada.name), `the heading names ${s.ada.name}`);
    expect.ok(has(pdf.text, s.marks.inSms), 'the inbound text shows');
    expect.ok(has(pdf.text, s.marks.outSms), 'the outbound text shows');
    expect.ok(headed(pdf.text, s.ada.name, 'SMS', 'Received', s.marks.inSms), `the inbound text's heading reads "${s.ada.name} SMS · Received · <time>"`);
    expect.ok(headed(pdf.text, s.sam, 'SMS', 'Sent', s.marks.outSms), `the outbound text's heading reads "${s.sam} SMS · Sent · <time>"`);
  },

  'an email shows its subject, From, To and Cc': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await sinkPdf(h, expect);
    expect.ok(has(pdf.text, s.marks.emailSubject), 'the subject shows');
    expect.ok(has(pdf.text, s.marks.emailBody), 'the body shows');
    expect.ok(has(pdf.text, 'From') && has(pdf.text, CAST_SENDER), 'a From line with the sender');
    expect.ok(/\bto\b/i.test(pdf.text) && has(pdf.text, `to ${s.ada.email}`), `the line names who it went to (${s.ada.email})`);
    expect.ok(has(pdf.text, 'Cc') && has(pdf.text, s.marks.emailCc), 'a Cc line with the copy');
    expect.ok(headed(pdf.text, s.sam, 'Email', 'Sent', `From ${CAST_SENDER} to ${s.ada.email}`), `the email's heading reads "${s.sam} Email · Sent · <time>" above its From line`);
  },

  "a logged call shows its result, outcome and duration": async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await sinkPdf(h, expect);
    const entry = s.entries.find((m) => m.kind === 'call');
    expect.ok(entry?.call, 'the call is an entry of the conversation');
    const result = entry?.call?.result ?? '';
    expect.ok(new RegExp(`\\b${result}\\b`, 'i').test(pdf.text), `the call's result (${result}) shows`);
    expect.ok(has(pdf.text, s.marks.callOutcome), 'the outcome Booked shows');
    expect.ok(/\b4:12\b|\b4\s*min(ute)?s?\s*12\s*s|\b4m\s*12s\b|\b252\s*s/i.test(pdf.text), 'the duration (4:12) shows');
  },

  'a call shows at the time and on the day of the Sub-account time zone': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await sinkPdf(h, expect);
    const zone = await zoneOf(h);
    const at = new Date(s.marks.callAt);
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', day: 'numeric', month: 'long', year: 'numeric' }).formatToParts(at).map((p) => [p.type, p.value]));
    log('zone', { zone, parts });
    const h24 = `${parts['hour']}:${parts['minute']}`;
    const hour12 = Number(parts['hour']) % 12 === 0 ? 12 : Number(parts['hour']) % 12;
    const h12 = `${hour12}:${parts['minute']}`;
    expect.ok(has(pdf.text, h24) || has(pdf.text, h12), `the call shows at ${h24} in ${zone}`);
    expect.ok(has(pdf.text, String(parts['month'])) || has(pdf.text, String(parts['month']).slice(0, 3)), `the day line names ${parts['month']}`);
    expect.ok(new RegExp(`\\b${parts['day']}\\b`).test(pdf.text), `the day line names the ${parts['day']}th`);
  },

  'with the Sub-account on Tokyo time, the call shows at 06:47 on Wednesday 11 November': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const acme = h.world.subAccount('Acme').id;
    const owner = rest(h, OWNER, null);
    const was = await zoneOf(h);
    await done(expect, owner, A.ClientsUpdate, { id: acme, timeZone: 'Asia/Tokyo' }, "the Owner puts Acme on Tokyo time");
    try {
      const pdf = await pdfOf(h, expect, rest(h, USER), s.adaConversations, "Sam exports Ada's conversations on Tokyo time");
      log('tokyo page 1', pdf.pages[0] ?? '');
      expect.ok(/\b06:47\b|\b6:47\b/.test(pdf.text), 'the call shows at 06:47');
      expect.ok(!/\b21:47\b/.test(pdf.text), 'not at its UTC time 21:47');
      expect.ok(has(pdf.text, 'Wednesday, 11 November 2026') || has(pdf.text, '11 November 2026'), 'under the day line of 11 November');
      expect.ok(!has(pdf.text, 'Tuesday, 10 November 2026'), 'not under 10 November');
    } finally {
      await done(expect, owner, A.ClientsUpdate, { id: acme, timeZone: was }, "the Owner puts Acme's time zone back");
    }
  },

  'a Telegram message shows its channel, sender and text': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await sinkPdf(h, expect);
    expect.ok(has(pdf.text, s.telegram.body), 'the Telegram text shows');
    expect.ok(/Telegram/i.test(pdf.text), 'the entry says Telegram');
    expect.ok(headed(pdf.text, 'Grace Hopper', 'Telegram', 'Received', s.telegram.body), 'the heading reads "Grace Hopper Telegram · Received · <time>"');
  },

  "a file's name and size show": async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await sinkPdf(h, expect);
    expect.ok(has(pdf.text, s.marks.photoName), 'the file name shows');
    expect.ok(/\b20(\.0)?\s*KB\b/i.test(pdf.text) || /\b20\.\d\s*KB\b/i.test(pdf.text) || has(pdf.text, '20,480'), 'its size (20 KB) shows');
  },

  "a blocked send shows its reason line": async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await sinkPdf(h, expect);
    expect.ok(has(pdf.text, s.bob.blockedBody), 'the blocked text shows');
    expect.ok(s.bob.detail.length > 0, 'the send answered why it was blocked');
    expect.ok(has(pdf.text, s.bob.detail) || (/blocked|not sent/i.test(pdf.text) && has(pdf.text, 'START')), `the PDF says why: ${s.bob.detail}`);
  },

  'internal comments are left out': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await sinkPdf(h, expect);
    expect.ok(s.entries.some((m) => m.kind === 'comment' && m.body === s.marks.comment), 'the comment is in the conversation');
    expect.ok(!has(pdf.text, s.marks.comment), 'the PDF leaves the comment out');
  },

  'entryCount is the entries the PDF lists': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await sinkPdf(h, expect);
    const listed = s.entries.filter((m) => m.kind !== 'comment');
    expect.equal(pdf.file.entryCount, listed.length, 'entryCount counts every entry but the internal comment');
    const missing = listed.filter((m) => m.body.length > 0 && !has(pdf.text, m.body.split('\n')[0]?.slice(0, 40) ?? ''));
    expect.equal(missing.map((m) => m.body.slice(0, 40)), [], 'every counted entry with words shows them');
  },

  'one conversation is named conversation-<contact>-<date>.pdf and served as a PDF': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await pdfOf(h, expect, rest(h, USER), [s.smsConversation], "Sam exports Ada's texting conversation");
    log('one disposition', pdf.disposition);
    expect.ok(pdf.type.includes('application/pdf'), `served as a PDF (${pdf.type})`);
    const name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(pdf.disposition)?.[1] ?? '';
    const decoded = decodeURIComponent(name);
    expect.ok(/^conversation-ada-lovelace-\d{4}-\d{2}-\d{2}\.pdf$/i.test(decoded) || /^conversation-Ada[ _-]Lovelace-\d{4}-\d{2}-\d{2}\.pdf$/i.test(decoded), `named conversation-<contact>-<date>.pdf (${pdf.disposition})`);
  },

  'a 2,000-message thread exports within 30 s with a Page N of M footer on every page': async ({ h, expect }) => {
    const contact = await person(h, expect, 'Bob');
    const first = fresh('Opening question about the order');
    const { conversation, message } = await texted(h, expect, contact, first);
    const reply = await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, channel: 'sms', body: fresh('Thanks, we are on it') }, 'Sam answers');
    const { rowCount } = await h.pools.migrator.query(
      `INSERT INTO messages
         SELECT (jsonb_populate_record(m, jsonb_build_object(
           'id', gen_random_uuid(),
           'body', 'Message number ' || g || ' about the kitchen renovation schedule, the tiles, the paint colour and the delivery window for the cabinets. \u{1F389}\u2705 \u0634\u0643\u0631\u0627 \u05EA\u05D5\u05D3\u05D4',
           'send_body', NULL,
           'external_id', NULL,
           'provider_id', NULL,
           'at', now() - make_interval(mins => 2 * (2000 - g)),
           'created_at', now() - make_interval(mins => 2 * (2000 - g))
         ))).*
         FROM messages m, generate_series(1, 1998) g
         WHERE m.id = CASE WHEN g % 2 = 0 THEN $1::uuid ELSE $2::uuid END`,
      [message.id, reply.id],
    );
    expect.equal(rowCount, 1998, '1,998 messages cloned');
    const pdf = await pdfOf(h, expect, rest(h, USER), [conversation.id], 'Sam exports the 2,000-message thread');
    const pageCount = pdf.pages.length;
    console.log(`SCALE conversations.export pdf 2000 messages: ${pdf.ms} ms, ${pageCount} pages, ${pdf.bytes.length} bytes, entryCount ${pdf.file.entryCount}`);
    expect.equal(pdf.file.entryCount, 2000, 'all 2,000 entries are counted');
    expect.ok(pdf.ms < 30_000, `the export and download take under 30 s (${pdf.ms} ms)`);
    const bare = pdf.pages.map((page, i) => (has(page, `Page ${i + 1} of ${pageCount}`) ? null : i + 1)).filter((n) => n !== null);
    expect.equal(bare, [], `every page has its Page N of ${pageCount} footer`);
    expect.ok(has(pdf.text, 'Message number 1998 about'), 'the last cloned message shows');
    expect.ok(occurrences(pdf.text, '\u{1F389}') >= 1998, `the emoji in every cloned body print (${occurrences(pdf.text, '\u{1F389}')})`);
  },

  'hostile text: markup and JSON show as plain text': async ({ h, expect }) => {
    const pdf = await rendered(h, expect, ['script', 'anchor', 'json']);
    for (const key of ['script', 'anchor', 'json'] as const) expect.ok(has(pdf.text, BODIES[key]), `the ${key} body shows as written: ${BODIES[key]}`);
  },

  'hostile text: the file carries no link, annotation, action or script': async ({ h, expect }) => {
    for (const keys of [['script', 'anchor', 'json'], ['bidi'], ['emoji']] as const) {
      const pdf = await rendered(h, expect, keys);
      const found = ACTIVE.filter((re) => re.test(dictionaries(pdf.bytes))).map(String);
      expect.ok(pdf.bytes.length > 1000, `the ${keys.join(', ')} PDF has its bytes to scan (${pdf.bytes.length})`);
      expect.ok(/\/Type\s*\/Page\b/.test(dictionaries(pdf.bytes)) && !/\/ObjStm\b/.test(dictionaries(pdf.bytes)), 'its objects sit outside streams, where the scan reads them');
      expect.equal(found, [], `the ${keys.join(', ')} PDF has no /URI, /JavaScript, /JS, /Launch, /OpenAction, /AA, /SubmitForm, /GoToR or /Annots outside its streams`);
    }
  },

  'hostile text: bidi controls are dropped from the body and the name': async ({ h, expect }) => {
    const pdf = await rendered(h, expect, ['bidi']);
    expect.ok(!BIDI.test(pdf.text), 'no bidi control in the text');
    expect.ok(has(pdf.text, 'BIDIBEFOREreversedBIDIAFTER'), `the words around the marks join with nothing between: ${/BIDIBEFORE.{0,30}/u.exec(flat(pdf.text))?.[0] ?? 'missing'}`);
    expect.ok(has(pdf.text, 'Cygnp') && has(pdf.text, 'RtlMoran'), "the Contact's name shows without its marks");
  },

  'hostile text: an unbroken 5,000-character token exports': async ({ h, expect }) => {
    await rendered(h, expect, ['token']);
  },

  'hostile text: an unbroken 5,000-character token prints whole': async ({ h, expect }) => {
    const pdf = await rendered(h, expect, ['token']);
    const shown = flat(pdf.text).replace(/Page\d+of\d+/g, '').replace(/Conversationwith[^Q]*?·Acme/g, '');
    expect.ok(has(pdf.text, 'TOKENSTART') && has(pdf.text, 'TOKENEND'), 'both ends of the token show');
    expect.ok(shown.includes(BODIES.token), 'the token shows whole across its lines');
  },

  'hostile text: emoji and an Arabic word print as themselves, a Chinese word as one U+FFFD': async ({ h, expect }) => {
    const pdf = await rendered(h, expect, ['emoji']);
    const text = flat(pdf.text);
    expect.ok(text.includes('EMOJIA\u{1F600}\u{1F600}\u{1F600}EMOJIB'), `the three emoji print: ${/EMOJIA.{0,12}/u.exec(text)?.[0] ?? 'missing'}`);
    const arabic = /EMOJIB(.{0,12}?)EMOJIC/u.exec(text.replace(CONTROL_ALL, '').normalize('NFKC'))?.[1] ?? '';
    expect.ok(arabic === 'مرحبا' || arabic === [...'مرحبا'].reverse().join(''), `the Arabic word prints (in either glyph order): ${arabic}`);
    expect.ok(text.includes('EMOJIC\uFFFDEMOJID'), `the Chinese word prints as one U+FFFD: ${/EMOJIC.{0,12}/u.exec(text)?.[0] ?? 'missing'}`);
  },

  'hostile text: an unbroken 10,000-character token exports': async ({ h, expect }) => {
    expect.equal(BODIES.token10k.length, 10_000, 'the token is 10,000 characters with no break');
    await rendered(h, expect, ['token10k']);
  },

  'hostile text: a 30,000-character body of words is cut at 20,000 with its note': async ({ h, expect }) => {
    expect.equal(BODIES.prose.length, 30_000, 'the body is 30,000 characters');
    const x = await hostile(h, expect, ['prose']);
    expect.equal(x.stored.prose?.length, 30_000, 'the conversation keeps all 30,000 characters');
    const pdf = await rendered(h, expect, ['prose']);
    const note = /\[\s*([\d,\s]+)\s*more characters not shown here\s*\]/.exec(pdf.text);
    expect.ok(note, 'the PDF says how many characters it left out');
    expect.equal(Number((note?.[1] ?? '').replace(/[,\s]/g, '')), 10_000, 'it leaves out the 10,000 past 20,000');
    expect.ok(has(pdf.text, 'PROSESTART'), 'the start shows');
    expect.ok(!has(pdf.text, 'PROSEEND'), 'the end does not show');
  },

  'hostile text: a 30,000-character body whose first 20,000 are one unbroken run is kept whole': async ({ h, expect }) => {
    expect.equal(BODIES.long.length, 30_000, 'the body is 30,000 characters');
    const x = await hostile(h, expect, ['long']);
    expect.equal(x.stored.long?.length, 30_000, 'the conversation keeps all 30,000 characters');
  },

  'hostile text: a 30,000-character body whose first 20,000 are one unbroken run exports, cut with its note': async ({ h, expect }) => {
    const pdf = await rendered(h, expect, ['long']);
    expect.ok(/more characters not shown here/.test(pdf.text) && has(pdf.text, 'LONGSTART') && !has(pdf.text, 'LONGEND!!'), 'cut at 20,000 with its note');
  },

  'hostile text: an email whose HTML holds links and a script, and whose subject looks like markup, prints them as plain text with no link in the file': async ({ h, expect }) => {
    await sender(h, expect);
    const contact = await person(h, expect, 'Ada Lovelace', true);
    const subject = `<b>Quote</b> {"text":"s","link":"http://evil.example/subject"} SUBJMARK ${Date.now().toString(36)}`;
    const html = '<p>HTMLMARK see <a href="https://acme.example/offer">our offer</a> or <a href="javascript:alert(3)">this</a></p><script>alert(4)</script>';
    await done(expect, rest(h, USER), V.Send, { contactId: contact.id, channel: 'email', from: CAST_SENDER, subject, body: 'BODYMARK see https://acme.example/offer', html }, 'Sam emails Ada HTML with links and a script');
    const ids = (await conversationsOf(h, expect, contact.id)).map((c) => c.id);
    const pdf = await pdfOf(h, expect, rest(h, USER), ids, "Sam exports Ada's HTML email");
    log('html email page 1', (pdf.pages[0] ?? '').slice(0, 1200));
    expect.ok(has(pdf.text, subject), 'the subject shows as written');
    expect.ok(has(pdf.text, 'HTMLMARK') || has(pdf.text, 'BODYMARK'), 'the email\'s words show');
    const dicts = dictionaries(pdf.bytes);
    expect.ok(/\/Type\s*\/Page\b/.test(dicts) && !/\/ObjStm\b/.test(dicts), 'its objects sit outside streams, where the scan reads them');
    expect.equal(ACTIVE.filter((re) => re.test(dicts)).map(String), [], 'no /URI, /JavaScript, /JS, /Launch, /OpenAction, /AA, /SubmitForm, /GoToR or /Annots outside its streams');
  },

  'hostile text: one conversation holding every hostile body exports': async ({ h, expect }) => {
    expect.equal(BODIES.token.length, 4998, 'the token is about 5,000 characters with no break');
    await rendered(h, expect, ['script', 'anchor', 'json', 'bidi', 'token', 'emoji', 'prose']);
  },

  'a Role with view and export in Conversations but no view in Contacts reads the conversation': async ({ h, expect }) => {
    const s = await sink(h, expect);
    await withRole(h, USER, { rights: { conversations: ['view', 'export'] } }, async () => {
      await done(expect, rest(h, USER), V.ConversationGet, { id: s.smsConversation, markRead: false }, 'Sam, who may not view Contacts, opens Ada\'s conversation');
      const page = await done(expect, rest(h, USER), V.MessageList, { conversationId: s.smsConversation, limit: 50 }, 'and reads its messages');
      expect.ok(page.messages.some((m) => m.body === s.marks.inSms), 'he reads Ada\'s text');
    });
  },

  'a Role with view and export in Conversations but no view in Contacts exports a PDF naming the Contact by an address or "Contact"': async ({ h, expect }) => {
    const s = await sink(h, expect);
    const pdf = await withRole(h, USER, { rights: { conversations: ['view', 'export'] } }, () =>
      pdfOf(h, expect, rest(h, USER), [s.smsConversation], "Sam, who may not view Contacts, exports Ada's texting conversation"),
    );
    const heading = (pdf.pages[0] ?? '').split(/\b\w+day, \d{1,2} \w+ \d{4}\b/)[0] ?? '';
    log('no-contacts heading', heading);
    expect.ok(has(pdf.text, s.marks.inSms) && has(pdf.text, s.marks.outSms), 'the PDF holds the conversation');
    expect.ok(has(heading, s.ada.phone) || has(heading, s.ada.email) || /\bContact\b/.test(heading), `the heading names the Contact by an address or "Contact": ${heading}`);
  },

  'an email with a 20,000-character unbroken subject and a long To and Cc list exports, those lines cut with "…", every page with its footer': async ({ h, expect }) => {
    await sender(h, expect);
    const contact = await person(h, expect, 'Ada Lovelace', true);
    const subject = `SUBJHEAD${'k'.repeat(19_984)}SUBJTAIL`;
    expect.equal(subject.length, 20_000, 'the subject is 20,000 characters with no space');
    const cc = Array.from({ length: 120 }, (_, i) => `copy.recipient.number${String(i + 1).padStart(3, '0')}@acme-partners.example`);
    const to = [contact.email ?? '', ...Array.from({ length: 60 }, (_, i) => `to.recipient.number${String(i + 1).padStart(3, '0')}@acme-partners.example`)];
    const sent = await call(rest(h, USER), V.Send, { contactId: contact.id, channel: 'email', from: CAST_SENDER, subject, body: 'LONGLISTBODY the quote follows', cc });
    let id: string;
    if (sent.ok) {
      id = (sent.data as { id: string }).id;
      log('long subject seeded', 'through conversations.send');
    } else {
      log('long subject send refused', sent.error);
      id = (await done(expect, rest(h, USER), V.Send, { contactId: contact.id, channel: 'email', from: CAST_SENDER, subject: 'SUBJHEAD short', body: 'LONGLISTBODY the quote follows', cc: cc.slice(0, 2) }, 'Sam emails Ada')).id;
    }
    await h.pools.migrator.query('UPDATE messages SET subject = $2, to_addresses = $3::text[], cc = $4::text[] WHERE id = $1', [id, subject, to, cc]);
    const stored = await done(expect, rest(h, USER), V.MessageGet, { id }, 'reading the email back');
    expect.equal([stored.subject?.length, stored.to.length, stored.cc.length], [20_000, 61, 120], 'the entry holds the 20,000-character subject, 61 To and 120 Cc addresses');
    const ids = (await conversationsOf(h, expect, contact.id)).map((c) => c.id);
    const pdf = await pdfOf(h, expect, rest(h, USER), ids, "Sam exports Ada's email with the long subject and lists");
    log('long subject page 1', (pdf.pages[0] ?? '').slice(0, 1500));
    log('long subject pages', pdf.pages.length);
    expect.ok(has(pdf.text, 'SUBJHEAD'), 'the subject starts');
    expect.ok(!has(pdf.text, 'SUBJTAIL'), 'the subject is cut before its end');
    expect.ok(has(pdf.text, cc[0] ?? '') && !has(pdf.text, cc[119] ?? ''), 'the Cc line starts and is cut before its last address');
    expect.ok(has(pdf.text, to[1] ?? '') && !has(pdf.text, to[60] ?? ''), 'the To line starts and is cut before its last address');
    expect.ok(occurrences(pdf.text, '…') >= 3, `the subject, To and Cc lines are each cut with "…" (${occurrences(pdf.text, '…')} found)`);
    expect.ok(has(pdf.text, 'LONGLISTBODY'), 'the body shows');
    const bare = pdf.pages.map((page, i) => (has(page, `Page ${i + 1} of ${pdf.pages.length}`) ? null : i + 1)).filter((n) => n !== null);
    expect.equal(bare, [], 'every page has its footer');
  },

  'a body of 120 short lines shows all 120 across pages, none dropped': async ({ h, expect }) => {
    const contact = await person(h, expect, 'Bob');
    const lines = Array.from({ length: 120 }, (_, i) => `Line ${String(i + 1).padStart(3, '0')} ok`);
    const body = lines.join('\n');
    expect.ok(body.length < 1_500, `the body is ${body.length} characters`);
    const { message } = await texted(h, expect, contact, body);
    expect.equal(message.body.split('\n').length, 120, 'the conversation keeps 120 lines');
    const pdf = await pdfOf(h, expect, rest(h, USER), [message.conversationId], "Sam exports Bob's 120-line text");
    log('120 lines pages', pdf.pages.map((p) => p.length));
    const counts = lines.map((line) => occurrences(pdf.text, line));
    const wrong = lines.filter((_, i) => counts[i] !== 1);
    expect.equal(wrong, [], 'every one of the 120 lines shows exactly once');
    expect.ok(pdf.pages.length >= 2, `the lines run across pages (${pdf.pages.length})`);
    const bare = pdf.pages.map((page, i) => (has(page, `Page ${i + 1} of ${pdf.pages.length}`) ? null : i + 1)).filter((n) => n !== null);
    expect.equal(bare, [], 'every page has its footer');
  },

  'two Arabic words with the same dotless shapes retain their own letters in the PDF': async ({ h, expect }) => {
    const contact = await person(h, expect, 'Bob');
    const { message } = await texted(h, expect, contact, 'First بيت second كتب');
    const pdf = await pdfOf(h, expect, rest(h, USER), [message.conversationId], 'exporting two Arabic words');
    for (const word of ['بيت', 'كتب']) expect.ok(hasRtl(pdf.text, word), `the extracted word is ${word}: ${pdf.text}`);
  },

  'Arabic text and names read back from the PDF with no control characters among their letters': async ({ h, expect }) => {
    const scripts = await scriptsPdf(h, expect);
    const emoji = await rendered(h, expect, ['emoji']);
    const show = (text: string) => [...text.matchAll(new RegExp(`.{0,4}${CONTROL.source}.{0,4}`, 'gu'))].map((m) => JSON.stringify(m[0]));
    expect.equal(show(scripts.text), [], "Laila's and Noa's PDF has no control character in its text");
    expect.equal(show(emoji.text), [], 'the emoji PDF has no control character in its text');
  },


  'emoji, Arabic and Hebrew names and text, and extra Latin, Greek and Cyrillic letters print as themselves, in Noto fonts': async ({ h, expect }) => {
    const pdf = await scriptsPdf(h, expect);
    const text = flat(pdf.text);
    for (const e of SCRIPTS.emoji) expect.ok(text.includes(e), `the emoji ${e} prints`);
    const emojiRun = /EMA(.*?)EMF/u.exec(text)?.[1] ?? '';
    expect.ok(emojiRun.length > 0 && !emojiRun.includes('�'), `no U+FFFD among the emoji: ${emojiRun}`);
    for (const word of ['مرحبا', 'بكم', SCRIPTS.arabicFirst, SCRIPTS.arabicLast]) expect.ok(hasRtl(pdf.text, word), `the Arabic ${word} prints (in either glyph order)`);
    for (const word of ['שלום', 'עולם', SCRIPTS.hebrewFirst, SCRIPTS.hebrewLast]) expect.ok(hasRtl(pdf.text, word), `the Hebrew ${word} prints (in either glyph order)`);
    for (const letter of SCRIPTS.letters) expect.ok(text.includes(letter) || text.normalize('NFC').includes(letter.normalize('NFC')), `the letter ${letter} (U+${letter.codePointAt(0)?.toString(16).toUpperCase()}) prints`);
    const between = (a: string, b: string) => new RegExp(`${a}(.*?)${b}`, 'u').exec(text)?.[1] ?? 'missing';
    for (const [a, b] of [['ARA', 'ARB'], ['LAT', 'LATB'], ['HEA', 'HEB']] as const) expect.ok(!between(a, b).includes('�') && between(a, b) !== 'missing', `no U+FFFD between ${a} and ${b}: ${between(a, b)}`);
    const fonts = fontNames(pdf.bytes);
    for (const font of ['NotoEmoji', 'NotoSansArabic', 'NotoSansHebrew']) expect.ok(fonts.some((name) => name.includes(font)), `the PDF carries ${font} (fonts: ${fonts.join(', ')})`);
  },

  'a Chinese word still prints as one U+FFFD and the header says Chinese, Japanese and Korean cannot be shown yet; a PDF without them says nothing': async ({ h, expect }) => {
    const pdf = await scriptsPdf(h, expect);
    expect.ok(flat(pdf.text).includes('CJK�CJKB'), `the Chinese word prints as one U+FFFD: ${/CJK.{0,8}/u.exec(flat(pdf.text))?.[0] ?? 'missing'}`);
    expect.ok(has(pdf.pages[0] ?? '', 'Characters this PDF cannot show yet (Chinese, Japanese and Korean)'), 'the header carries the note');
    const plain = await sinkPdf(h, expect);
    expect.ok(!has(plain.text, 'cannot show yet'), 'a PDF with no Chinese, Japanese or Korean has no such note');
  },

  "the Contact's note and Task show on lines of their own with their kind and time, in time order among the messages; the comment stays out": async ({ h, expect }) => {
    const a = await activity(h, expect);
    const pdf = await pdfOf(h, expect, rest(h, USER), [a.conversation], "Sam exports Ada's conversation with her activity");
    log('activity page 1', (pdf.pages[0] ?? '').slice(0, 2000));
    const timeline = await done(expect, rest(h, USER), R.TimelineList, { recordId: a.contact.id, limit: 100 }, "Ada's timeline as Sam sees it");
    const noteAt = timeline.entries.find((e) => e.type === 'note')?.at;
    const taskAt = timeline.entries.find((e) => e.type === 'task')?.at;
    expect.ok(noteAt && taskAt, `the timeline has the note and the Task (${JSON.stringify(timeline.entries.map((e) => [e.type, e.at, e.summary]))})`);
    const messages = await entriesOf(h, expect, a.conversation);
    const msgAt = (body: string) => messages.find((m) => m.body.startsWith(body))?.at ?? '';
    const items = [
      { what: 'first text', needle: a.texts.first, at: msgAt(a.texts.first) },
      { what: 'note', needle: a.note, at: noteAt ?? '' },
      { what: 'answer', needle: a.texts.second, at: msgAt(a.texts.second) },
      { what: 'Task', needle: a.task, at: taskAt ?? '' },
      { what: 'last text', needle: a.texts.third, at: msgAt(a.texts.third) },
    ].sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
    const where = items.map((item) => ({ ...item, pos: at(pdf.text, item.needle) }));
    expect.ok(where.every((w) => w.pos >= 0), `each shows: ${JSON.stringify(where.map((w) => [w.what, w.pos]))}`);
    expect.ok(where.every((w, i) => i === 0 || w.pos > (where[i - 1]?.pos ?? -1)), `they show in time order: ${JSON.stringify(where.map((w) => [w.what, w.at, w.pos]))}`);
    const near = (needle: string, kind: string) => {
      const i = at(pdf.text, needle);
      const around = flat(pdf.text).slice(Math.max(0, i - 40), i + flat(needle).length + 40);
      return around.includes(kind) && /\d{1,2}:\d{2}/.test(around);
    };
    expect.ok(near(a.note, 'Note'), 'the note\'s line says Note and its time');
    expect.ok(near(a.task, 'Task'), 'the Task\'s line says Task and its time');
    expect.ok(!has(pdf.text, a.comment), 'the internal comment stays out');
  },

  'a date range that leaves out the note leaves it out of the PDF and keeps the messages in range': async ({ h, expect }) => {
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const old = fresh('Range text from three days ago');
    const note = fresh('Range note added today');
    const { conversation, message } = await texted(h, expect, ada, old);
    await done(expect, rest(h, USER), R.NoteCreate, { recordIds: [ada.id], body: note }, 'Sam adds a note to Ada today');
    const { rows } = await h.pools.migrator.query<{ day: string }>(
      "UPDATE messages SET at = date_trunc('day', now()) - interval '3 days' + interval '12 hours' WHERE id = $1 RETURNING to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day",
      [message.id],
    );
    const day = rows[0]?.day ?? '';
    expect.equal(await zoneOf(h), 'UTC', 'Acme keeps its time in UTC');
    const all = await pdfOf(h, expect, rest(h, USER), [conversation.id], "Sam exports Ada's conversation with no range");
    expect.ok(has(all.text, old) && has(all.text, note), 'with no range both the text and the note show');
    const ranged = shaped(expect, V.Export, await call(rest(h, USER), V.Export, { conversationIds: [conversation.id], format: 'pdf', from: day, to: day }), `Sam exports ${day} alone`);
    const pages = await readPdfPages(new Uint8Array(await (await open(h, ranged.url)).arrayBuffer()));
    const text = pages.text.join('\n');
    expect.ok(has(text, old), `the text from ${day} shows`);
    expect.ok(!has(text, note), "today's note is left out");
  },

  'a Role that may not view Contacts exports the messages alone, with no activity lines': async ({ h, expect }) => {
    const a = await activity(h, expect);
    const pdf = await withRole(h, USER, { rights: { conversations: ['view', 'export'] } }, () =>
      pdfOf(h, expect, rest(h, USER), [a.conversation], "Sam, who may not view Contacts, exports Ada's conversation"),
    );
    expect.ok(has(pdf.text, a.texts.first) && has(pdf.text, a.texts.second) && has(pdf.text, a.texts.third), 'the messages show');
    expect.ok(!has(pdf.text, a.note), 'the note does not');
    expect.ok(!has(pdf.text, a.task), 'the Task does not');
  },

  "another Sub-account's notes never show, even on a Contact there with the same phone and email": async ({ h, expect }) => {
    const a = await activity(h, expect);
    const twin = await cast(h, expect, 'Zygmunt', { phone: a.contact.phone, email: a.contact.email });
    const secret = fresh('Birchonly note about the twin');
    await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), R.NoteCreate, { recordIds: [twin.id], body: secret }, "Birch's Admin adds a note to Birch's twin of Ada");
    await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), R.TaskCreate, { title: `${secret} task`, recordIds: [twin.id] }, "and a Task");
    const pdf = await pdfOf(h, expect, rest(h, USER), [a.conversation], "Sam exports Ada's conversation after Birch's notes");
    expect.ok(has(pdf.text, a.note), "Acme's own note shows");
    expect.ok(!has(pdf.text, 'Birchonly'), "Birch's note and Task never show");
    expect.ok(!has(pdf.text, 'Zygmunt'), "Birch's Contact is never named");
  },

  "a thread whose last text grows one line at a time, 0 to 120 extra lines, never has a page blank apart from its footer": async ({ h, expect }) => {
    await channelAccount(h, expect, 'Acme main number');
    const contact = await person(h, expect, 'Bob');
    if (!contact.phone) throw new Error('Bob has no phone');
    const tag = Date.now().toString(36);
    for (let n = 1; n <= 25; n++) await textIn(h, expect, { from: contact.phone, to: numberOf('Acme main number'), body: `Short note ${n} ${tag}` }, `Bob's text ${n}`);
    const { conversation, last } = await poll(async () => {
      const id = (await conversationsOf(h, expect, contact.id))[0]?.id;
      if (!id) return null;
      const all = await entriesOf(h, expect, id);
      const found = all.find((m) => m.body === `Short note 25 ${tag}`);
      return all.length >= 25 && found ? { conversation: id, last: found } : null;
    }, "Bob's 25 texts in his conversation");
    const latest = (await entriesOf(h, expect, conversation)).at(-1);
    expect.equal(latest?.id, last.id, 'the 25th text is the last entry');
    const blank: string[] = [];
    const counts: string[] = [];
    for (let extra = 0; extra <= 120; extra++) {
      const body = [`Short note 25 ${tag}`, ...Array.from({ length: extra }, (_, i) => `Extra line ${i + 1}`)].join('\n');
      await h.pools.migrator.query('UPDATE messages SET body = $2 WHERE id = $1', [last.id, body]);
      const pdf = await pdfOf(h, expect, rest(h, USER), [conversation], `Sam exports Bob's thread with ${extra} extra lines`);
      expect.ok(extra === 0 || has(pdf.text, `Extra line ${extra}`), `the PDF holds the last text's line ${extra}`);
      counts.push(`${extra}:${pdf.pages.length}`);
      pdf.pages.forEach((page, i) => {
        const left = flat(page).replace(/Page\d+of\d+/g, '').replace(/Conversationwith[^·]*·Acme/g, '').replace(/\d+conversations·Acme/g, '');
        if (left.length === 0) blank.push(`${extra} extra lines: page ${i + 1} of ${pdf.pages.length} holds only "${page}"`);
      });
    }
    log('blank pages: extra lines:pages', counts.join(' '));
    expect.equal(blank, [], 'no page holds only its footer');
  },

  'the same export over MCP and the CLI makes a PDF': async ({ h, expect }) => {
    const s = await sink(h, expect);
    for (const surface of ['mcp', 'cli'] as const) {
      const pdf = await pdfOf(h, expect, (surface === 'mcp' ? h.assistant(USER, { subAccount: 'Acme' }) : h.as(USER, { subAccount: 'Acme' })).driver(surface), [s.smsConversation], `Sam exports over ${surface}`);
      expect.ok(has(pdf.text, s.marks.inSms) && has(pdf.text, s.marks.outSms), `the ${surface} PDF holds the conversation`);
      expect.ok(pdf.file.entryCount > 0, `the ${surface} export counts its entries`);
    }
  },
} satisfies AttackChecks;
