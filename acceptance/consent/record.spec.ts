// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ACCOUNT_TOOLS, TEXTED_TOOLS, channelAccount, numberOf, textIn } from '../_support/messaging.ts';
import { ADMIN, C, R, VIEW_ONLY, call, done, forbidden, lastEntry, mentions, open, poll, refused, rest, withRole } from '../_support/steps.ts';
import {
  BUSINESS,
  CONTACT,
  K,
  LIST,
  RECORD,
  SAM,
  UNDO,
  WITHDRAW,
  adaNew,
  ledger,
  record,
  withdraw,
  written,
} from './support.ts';

const BASE = [...CONTACT, ...BUSINESS, ...RECORD, ...LIST];

export const uses: BindingFile['uses'] = {
  'consent.record.ac1': [...BASE, ...TEXTED_TOOLS, ...ACCOUNT_TOOLS],
  'consent.record.ac2': BASE,
  'consent.record.ac3': BASE,
  'consent.record.ac4': BASE,
  'consent.record.ac6': [...BASE, ...WITHDRAW, 'contacts.erase'],
  'consent.record.ac7': [...BASE, ...WITHDRAW, 'consent.evidence.export', 'records.files.link'],
  'consent.record.ac5': [...BASE, ...TEXTED_TOOLS, ...ACCOUNT_TOOLS, 'consent.check'],
  'consent.record.ac8': [...BASE, ...WITHDRAW, ...UNDO],
};


const REMINDERS = 'informational:appointments';

export default {
  'consent.record.ac1': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const mark = h.fakes.sms.sent.length;
    const asked = await record(
      h,
      expect,
      {
        contactId: a.id,
        channel: 'sms',
        purpose: 'marketing',
        source: 'keyword',
        words: 'Send me your offers',
        wording: 'Reply YES to get offers from Acme Ltd by text, up to 4 a month. Reply STOP to opt out.',
        doubleOptIn: true,
      },
      'Ada asks for offers by text',
    );
    expect.ok(asked.awaitingConfirmation && asked.evidence.confirmation !== null, 'it waits for her answer');
    const sent = await poll(async () => h.fakes.sms.sent.slice(mark).find((m) => m.to === a.phone) ?? null, "Acme's confirmation request to Ada");
    await textIn(h, expect, { from: a.phone, to: numberOf('Acme main number'), body: 'YES' }, 'Ada replies YES');
    const confirmed = await poll(async () => {
      const page = await ledger(h, expect, { contactId: a.id });
      return page.entries.find((e) => e.kind === 'consent' && e.purpose === 'marketing' && e.evidence.confirmation?.confirmedAt) ?? null;
    }, 'her consent to be confirmed');
    const confirmation = confirmed.evidence.confirmation;
    if (!confirmation) throw new Error('no confirmation');
    expect.ok(sent.body.includes(confirmation.requestWording), `the consent records the wording she was sent: ${confirmation.requestWording}`);
    expect.equal(confirmation.reply?.trim().toUpperCase(), 'YES', 'her reply');
    expect.ok(confirmation.confirmedAt !== null && Date.parse(confirmation.confirmedAt) >= Date.parse(sent.at), 'and its time');
    expect.equal(confirmed.awaitingConfirmation, false, 'it counts now');
    const states = (await ledger(h, expect, { contactId: a.id })).states;
    expect.ok(states.some((s) => s.channel === 'sms' && s.purpose === 'marketing' && s.status === 'granted'), 'her marketing SMS consent is granted');
  },

  'consent.record.ac2': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await withRole(h, SAM, VIEW_ONLY, async () => {
      forbidden(expect, await call(rest(h, SAM), K.ConsentRecord, { contactId: a.id, channel: 'sms', purpose: 'marketing', source: 'web-form', wording: 'Yes, text me offers.' }), 'recording consent with view only');
    });
    expect.equal((await ledger(h, expect, { contactId: a.id }, ADMIN)).entries.length, 0, 'nothing is written');
  },

  'consent.record.ac3': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    const d = rest(h, SAM);
    mentions(
      expect,
      refused(expect, await call(d, K.ConsentRecord, { contactId: a.id, channel: 'sms', purpose: 'marketing', source: 'web-form' }), 'invalid_input', 'consent without the wording shown', 'wording'),
      ['wording'],
      'the error names the missing wording',
    );
    refused(expect, await call(d, K.ConsentRecord, { contactId: a.id, channel: 'sms', purpose: 'marketing', wording: 'Yes, text me offers.' }), 'invalid_input', 'consent without how it was given', 'source');
    expect.equal((await ledger(h, expect, { contactId: a.id })).entries.length, 0, 'nothing is written');
  },

  'consent.record.ac4': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    const assistant = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
    forbidden(
      expect,
      await call(assistant, K.ConsentRecord, { contactId: a.id, channel: 'sms', purpose: 'marketing', source: 'web-form', wording: 'Yes, text me offers from Acme.' }),
      'the Connected assistant records marketing consent for Ada',
    );
    expect.equal((await ledger(h, expect, { contactId: a.id })).entries.length, 0, 'nothing is written');
  },

  'consent.record.ac5': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    await textIn(h, expect, { from: a.phone, body: 'You can send me your offers' }, 'Ada writes that the agent may send her offers');
    const agent = h.liveAgent('Acme', { tools: ['consent.record', 'consent.list', 'consent.check'] }).driver('internal');
    forbidden(
      expect,
      await call(agent, K.ConsentRecord, { contactId: a.id, channel: 'sms', purpose: 'marketing', source: 'keyword', words: 'You can send me your offers', wording: 'Ada said by text that we may send her offers.' }),
      'the Live AI agent records marketing consent for Ada',
    );
    expect.equal((await ledger(h, expect, { contactId: a.id })).entries.length, 0, 'nothing is recorded');
    const mark = h.fakes.sms.sent.length;
    const asked = expect.done<{ awaitingConfirmation: boolean }>(
      await call(agent, K.ConsentRecord, {
        contactId: a.id,
        channel: 'sms',
        purpose: 'marketing',
        source: 'keyword',
        words: 'You can send me your offers',
        wording: 'Reply YES to get offers from Acme Ltd by text, up to 4 a month. Reply STOP to opt out.',
        doubleOptIn: true,
      }),
      "the agent sending Acme's consent request",
    );
    expect.equal(asked.awaitingConfirmation, true, 'the request does not count yet');
    await poll(async () => h.fakes.sms.sent.slice(mark).find((m) => m.to === a.phone) ?? null, "Acme's consent request reaching Ada");
    await textIn(h, expect, { from: a.phone, body: 'YES' }, 'Ada answers YES');
    await poll(async () => {
      const states = (await ledger(h, expect, { contactId: a.id })).states;
      return states.find((x) => x.channel === 'sms' && x.purpose === 'marketing' && x.status === 'granted') ?? null;
    }, 'her consent counting once she answers');
  },

  'consent.record.ac6': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    const given = await written(h, expect, a.id, 'sms', 'marketing', { at: new Date(Date.now() - 3_600_000).toISOString() });
    await withdraw(h, expect, { contactId: a.id, channel: 'sms', method: 'keyword', words: 'STOP' }, 'Ada withdraws by text');
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: a.id }, 'erasing Ada');
    const left = await ledger(h, expect, { destination: { phone: a.phone } }, ADMIN);
    const text = JSON.stringify(left);
    for (const detail of [a.phone, a.email ?? 'no email', 'Lovelace']) expect.ok(!text.includes(detail), `her details are gone: ${detail}`);
    expect.ok(left.entries.length >= 2 && left.entries.every((e) => e.erased && e.contactId === null && e.destination === null && e.destinationHash.length > 0), 'only the hashed destination stays');
    const consent = left.entries.find((e) => e.kind === 'consent');
    expect.equal([consent?.wordingVersion, consent?.at.at], [given.wordingVersion, given.at.at], 'with the dates and the wording version');
    expect.ok(left.entries.some((e) => e.kind === 'withdrawal'), 'and the withdrawal');
  },

  'consent.record.ac7': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    const form = await written(h, expect, a.id, 'sms', 'marketing', { at: new Date(Date.now() - 3_600_000).toISOString() });
    const out = await withdraw(h, expect, { contactId: a.id, channel: 'sms', method: 'keyword', words: 'STOP' }, 'Ada withdraws by text');
    const exported = await done(expect, rest(h, SAM), K.EvidenceExport, { contactId: a.id }, "exporting Ada's consent evidence");
    const link = await done(expect, rest(h, SAM), R.FileLink, { fileId: exported.fileId }, 'a link to the file');
    const file = K.EvidenceFile.parse(JSON.parse(await (await open(h, link.url)).text()));
    const consent = file.entries.find((e) => e.id === form.id);
    const withdrawal = file.entries.find((e) => e.id === out.entry.id);
    expect.ok(consent !== undefined && withdrawal !== undefined, 'the file lists the consent and the withdrawal');
    expect.equal([consent?.wording, consent?.source, consent?.at.at, consent?.evidence.ipAddress], [form.wording, 'web-form', form.at.at, '203.0.113.7'], 'the consent with its wording, source, time and evidence');
    expect.equal([withdrawal?.source, withdrawal?.words, withdrawal?.at.at], ['keyword', 'STOP', out.entry.at.at], 'the withdrawal with its source, words and time');
  },

  'consent.record.ac8': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    const mistake = await record(h, expect, { contactId: a.id, channel: 'sms', purpose: REMINDERS, source: 'staff', wording: 'Can we text you reminders?' }, 'Sam records consent for Ada by mistake');
    const logged = await lastEntry(h, mistake.id);
    refused(expect, await call(rest(h, SAM), R.ActivityUndo, { entryId: logged.id }), 'invalid_input', 'deleting the consent record', 'entryId');
    const fix = await withdraw(h, expect, { contactId: a.id, channel: 'sms', purpose: REMINDERS, method: 'staff-request', note: 'Recorded by mistake' }, 'adding a withdrawal instead');
    const ids = (await ledger(h, expect, { contactId: a.id })).entries.map((e) => e.id);
    expect.ok(ids.includes(mistake.id) && ids.includes(fix.entry.id), "both stay in Ada's consent history");
  },
} satisfies Bindings;
