// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver } from '../src/drivers.ts';
import { LOGO, b64, png } from '../src/images.ts';
import { boot, type Harness } from '../src/index.ts';
import { withEmptyWallet } from '../src/modules/wallet.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';
import { draft, key, live, manual, must, type Step } from './attack-workflows.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { fund } from './attack-email.ts';

let h: Harness;
let numberId = '';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h, 'Acme');
  numberId = (await connectNumber(h, 'Acme')).id;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const MINUTE = 60_000;
const WALLET_RETRY_MS = 10 * MINUTE;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const owner = (subAccount = 'Acme'): Driver => rest(h, OWNER, subAccount);
const internals = (since: number) => h.unexpectedErrors.slice(since).map((e) => `${e.tool}: ${typeof e.error === "object" && e.error !== null && !(e.error instanceof Error) ? JSON.stringify(e.error).slice(0, 600) : String(e.error)}`);

interface Entry {
  stepId: string | null;
  outcome: string;
  reason: string | null;
}
interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string; until: string | null; reason?: string | null } | null;
  log: Entry[];
}
interface MediaFile {
  id: string;
  name: string;
  deletedAt: string | null;
}

async function person(firstName: string, lastName: string): Promise<{ id: string; phone: string }> {
  const cell = phone();
  const email = `${firstName}.${lastName}.${key('p')}@example.com`.toLowerCase();
  const id = ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email, phone: cell }), `adding ${firstName} ${lastName}`).id;
  return { id, phone: cell };
}

async function upload(name: string, bytes: Buffer, contentType: string, subAccount = 'Acme'): Promise<MediaFile> {
  return ok<MediaFile>(await owner(subAccount).call('media.files.upload', { name, contentType, contentBase64: b64(bytes) }), `uploading ${name}`);
}

let pictures = 0;
const picture = (name: string, subAccount = 'Acme') => upload(name, ++pictures % 2 === 0 ? png(3 + pictures, 2) : LOGO, 'image/png', subAccount);

const sendStep = (mediaFileIds: string[], body = 'Hi {{contact.first_name}}, here is your aftercare sheet from Bayside Dental.'): Step => ({
  id: key('send'),
  kind: 'send',
  channel: 'sms',
  channelAccountId: numberId,
  body,
  mediaFileIds,
});
const tagStep = (name: string): Step => ({ id: key('tag'), kind: 'tags', action: 'add', tags: [name] });

async function settled(id: string, until: (e: Enrollment) => boolean = (e) => e.status !== 'active' || e.waitingOn !== null): Promise<Enrollment> {
  let e: Enrollment | null = null;
  for (let i = 0; i < 60; i++) {
    await h.engine?.settle();
    e = ok<Enrollment>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    if (until(e)) break;
    await pause(250);
  }
  must(e !== null, 'no Enrollment read');
  return e;
}

async function enrolled(workflowId: string, contactId: string, d: Driver = owner()): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await d.call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'enrolling');
  const id = out.enrollments[0]?.id;
  must(id !== undefined, 'no Enrollment made');
  return settled(id);
}

const entryOf = (e: Enrollment, step: Step): Entry | undefined => e.log.filter((x) => x.stepId === step.id).at(-1);
const shown = (e: Enrollment) => JSON.stringify({ status: e.status, waitingOn: e.waitingOn, log: e.log.map((x) => [x.stepId, x.outcome, x.reason]) });

const textsTo = (to: string) => h.fakes.sms.sent.filter((m) => m.to === to).map((m) => ({ files: m.media?.length ?? 0 }));

async function messagesOf(contactId: string): Promise<{ id: string; status: string; attachments: number }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; status: string; attachments: number }>(
    `SELECT m.id, m.status,
            (SELECT count(*)::int FROM message_attachments a WHERE a.account_id = m.account_id AND a.message_id = m.id) AS attachments
       FROM messages m JOIN conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
      WHERE c.contact_id = $1 AND m.direction = 'outbound' ORDER BY m.at`,
    [contactId],
  );
  return rows;
}

async function attachmentsOf(contactId: string): Promise<{ id: string; messageId: string | null; fileName: string }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; message_id: string | null; file_name: string }>(
    `SELECT a.id, a.message_id, a.file_name FROM message_attachments a JOIN conversations c ON c.account_id = a.account_id AND c.id = a.conversation_id
      WHERE c.contact_id = $1 ORDER BY a.file_name, a.id`,
    [contactId],
  );
  return rows.map((r) => ({ id: r.id, messageId: r.message_id, fileName: r.file_name }));
}

async function attentionStep(workflowId: string): Promise<string | null> {
  const { rows } = await h.pools.admin.query<{ step_id: string | null }>('SELECT step_id FROM workflow_attention WHERE workflow_id = $1', [workflowId]);
  return rows[0]?.step_id ?? null;
}

async function attentionText(): Promise<string> {
  return JSON.stringify(ok(await rest(h, 'Acme Admin').call('needs-attention.list', {}), 'reading Needs attention')).toLowerCase();
}

describe('every Enrollment sends its own copy', () => {
  it("two Contacts each get one text carrying both files, each message holding its own attachment of each, and the library's files stay as they were", async () => {
    const errors = h.unexpectedErrors.length;
    const sheet = await picture('aftercare-sheet.png');
    const map = await picture('parking-map.png');
    const send = sendStep([sheet.id, map.id]);
    const wf = await live(h, manual([send, tagStep('aftercare-sent')]));
    const rosa = await person('Rosa', 'Delgado');
    const omar = await person('Omar', 'Haddad');
    const first = await enrolled(wf.id, rosa.id);
    const second = await enrolled(wf.id, omar.id);
    for (const [e, who] of [[first, rosa], [second, omar]] as const) {
      expect({ status: e.status, send: entryOf(e, send)?.outcome }, shown(e)).toEqual({ status: 'finished', send: 'done' });
      expect({ carrier: textsTo(who.phone), messages: (await messagesOf(who.id)).map((m) => m.attachments) }).toEqual({ carrier: [{ files: 2 }], messages: [2] });
    }
    const rosas = await attachmentsOf(rosa.id);
    const omars = await attachmentsOf(omar.id);
    expect({ rosa: rosas.length, omar: omars.length, shared: rosas.filter((a) => omars.some((b) => b.id === a.id)).length }).toEqual({ rosa: 2, omar: 2, shared: 0 });
    for (const f of [sheet, map]) expect(ok<MediaFile>(await owner().call('media.files.get', { id: f.id }), 'reading the library file').deletedAt).toBeNull();
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

describe('the Wallet stops the send', () => {
  async function emptyThenFunded(mediaFileIds: string[]) {
    const send = sendStep(mediaFileIds);
    const after = tagStep('whitening-sheet-sent');
    const wf = await live(h, manual([send, after]));
    const rosa = await person('Rosa', 'Delgado');
    const empty = await withEmptyWallet(h.pools.migrator, h.world.account('Harbor').id, async () => {
      const e = await enrolled(wf.id, rosa.id);
      await pause(1_000);
      return {
        status: e.status,
        waiting: e.waitingOn?.kind ?? null,
        send: entryOf(e, send)?.outcome ?? null,
        carrier: textsTo(rosa.phone),
        messages: (await messagesOf(rosa.id)).length,
        attachments: (await attachmentsOf(rosa.id)).length,
        id: e.id,
        shown: shown(e),
      };
    });
    await h.clock.advance(WALLET_RETRY_MS + MINUTE);
    const e = await settled(empty.id, (x) => x.status !== 'active');
    const funded = {
      status: e.status,
      send: entryOf(e, send)?.outcome ?? null,
      after: entryOf(e, after)?.outcome ?? null,
      carrier: textsTo(rosa.phone),
      messages: (await messagesOf(rosa.id)).map((m) => m.attachments),
      attachments: (await attachmentsOf(rosa.id)).length,
    };
    return { empty, funded, shown: `${empty.shown} then ${shown(e)}` };
  }

  it('control: a text with no file waits at its step while the Wallet is empty, and goes once it holds money', async () => {
    const run = await emptyThenFunded([]);
    expect({ empty: { ...run.empty, id: undefined, shown: undefined }, funded: run.funded }, run.shown).toEqual({
      empty: { status: 'active', waiting: 'problem', send: 'waiting', carrier: [], messages: 0, attachments: 0, id: undefined, shown: undefined },
      funded: { status: 'finished', send: 'done', after: 'done', carrier: [{ files: 0 }], messages: [0], attachments: 0 },
    });
  }, 4 * 60_000);

  it('regression: a text with a library file copies nothing while the Wallet is empty, waits at its step, and once the Wallet holds money goes once with one copy', async () => {
    const sheet = await picture('whitening-aftercare.png');
    const run = await emptyThenFunded([sheet.id]);
    expect({ empty: { ...run.empty, id: undefined, shown: undefined }, funded: run.funded }, run.shown).toEqual({
      empty: { status: 'active', waiting: 'problem', send: 'waiting', carrier: [], messages: 0, attachments: 0, id: undefined, shown: undefined },
      funded: { status: 'finished', send: 'done', after: 'done', carrier: [{ files: 1 }], messages: [1], attachments: 1 },
    });
  }, 4 * 60_000);

  async function sentAgain() {
    const errors = h.unexpectedErrors.length;
    const sheet = await picture('night-guard-care.png');
    const rosa = await person('Rosa', 'Delgado');
    const { stopped, kept } = await withEmptyWallet(h.pools.migrator, h.world.account('Harbor').id, async () => {
      const sent = ok<{ id: string }>(
        await owner().call('conversations.send', { contactId: rosa.id, channel: 'sms', channelAccountId: numberId, body: 'How to care for your night guard.', mediaFileIds: [sheet.id] }),
        'sending it on an empty Wallet',
      );
      for (let i = 0; i < 20 && (await messagesOf(rosa.id))[0]?.status !== 'blocked'; i++) {
        await h.engine?.settle();
        await pause(250);
      }
      return { stopped: sent, kept: { status: (await messagesOf(rosa.id))[0]?.status, carrier: textsTo(rosa.phone), attachments: (await attachmentsOf(rosa.id)).length } };
    });
    const again = await owner().call('conversations.messages.retry', { id: stopped.id });
    for (let i = 0; i < 40 && textsTo(rosa.phone).length === 0; i++) {
      await h.engine?.settle();
      await pause(250);
    }
    const once = { again: code(again), carrier: textsTo(rosa.phone), messages: (await messagesOf(rosa.id)).map((m) => m.attachments), attachments: (await attachmentsOf(rosa.id)).length };
    const twice = await owner().call('conversations.messages.retry', { id: stopped.id });
    await h.engine?.settle();
    await pause(500);
    await h.engine?.settle();
    const after = { carrier: textsTo(rosa.phone).length, attachments: (await attachmentsOf(rosa.id)).length };
    return { kept, once, twice: after, said: `${JSON.stringify(again).slice(0, 300)} ${JSON.stringify(twice).slice(0, 300)}`, internals: internals(errors) };
  }

  it('a text with a library file the Wallet stopped, sent by hand, is kept with one copy; sent again once the Wallet holds money it goes once with that copy, and a second send-again sends nothing', async () => {
    const run = await sentAgain();
    expect({ kept: run.kept, once: run.once, twice: run.twice }, run.said).toEqual({
      kept: { status: 'blocked', carrier: [], attachments: 1 },
      once: { again: 'ok', carrier: [{ files: 1 }], messages: [1], attachments: 1 },
      twice: { carrier: 1, attachments: 1 },
    });
  }, 3 * 60_000);

  it('regression: the text a send-again sends is settled, with nothing unexpected logged', async () => {
    const run = await sentAgain();
    expect(run.internals).toEqual([]);
  }, 3 * 60_000);
});

describe('a file the send cannot carry is a setup problem, never a send', () => {
  it('a file moved to the Media trash after publishing: every run skips the send saying so, nothing goes or is copied, and one Needs attention item names the workflow', async () => {
    const errors = h.unexpectedErrors.length;
    const sheet = await picture('implant-aftercare.png');
    const send = sendStep([sheet.id]);
    const after = tagStep('implant-checked');
    const wf = await live(h, manual([send, after]));
    ok(await owner().call('media.files.delete', { ids: [sheet.id] }), 'moving the file to the trash');
    const rosa = await person('Rosa', 'Delgado');
    const omar = await person('Omar', 'Haddad');
    for (const who of [rosa, omar]) {
      const e = await enrolled(wf.id, who.id);
      expect({ status: e.status, send: entryOf(e, send)?.outcome, after: entryOf(e, after)?.outcome }, shown(e)).toEqual({ status: 'finished', send: 'skipped', after: 'done' });
      expect(entryOf(e, send)?.reason ?? '', 'the skip says why').toMatch(/media library/i);
      expect({ carrier: textsTo(who.phone), messages: (await messagesOf(who.id)).length, attachments: (await attachmentsOf(who.id)).length }).toEqual({ carrier: [], messages: 0, attachments: 0 });
    }
    expect(await attentionStep(wf.id), 'Needs attention is open on the send step').toBe(send.id);
    expect(await attentionText()).toContain(wf.name.toLowerCase());
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);

  it('a publisher who loses view in Media after publishing: the send is skipped, nothing goes, and Needs attention asks for a republish', async () => {
    const errors = h.unexpectedErrors.length;
    const sheet = await picture('crown-aftercare.png');
    const rights: Record<string, string[]> = {};
    for (const m of ['contacts', 'notes', 'workflows', 'conversations', 'phone']) rights[m] = [...ROLE_ACTIONS];
    const ownerTenant = await h.tenant(OWNER, null);
    const made = await h.roles.create(ownerTenant, { name: `Front desk ${key('r')}`, rights: { ...rights, media: ['view'] } });
    must(typeof made.id === 'string', 'the Role has no id');
    const roleId = made.id;
    await h.roles.assign(ownerTenant, h.world.user('Kim').id, { roleId });
    try {
      const kim = rest(h, 'Kim');
      const withoutMedia = await draft(h, manual([sendStep([sheet.id])]), kim);
      await h.roles.update(ownerTenant, roleId, { rights });
      const refused = await kim.call('workflows.publish', { id: withoutMedia.id });
      expect(code(refused), `publishing a send with library files without view in Media: ${JSON.stringify(refused).slice(0, 400)}`).toMatch(/^(forbidden|invalid_input)$/);
      expect(ok<{ liveVersion: number | null }>(await owner().call('workflows.get', { id: withoutMedia.id }), 'reading it').liveVersion, 'nothing went live').toBeNull();
      await h.roles.update(ownerTenant, roleId, { rights: { ...rights, media: ['view'] } });
      const send = sendStep([sheet.id]);
      const after = tagStep('crown-checked');
      const wf = await live(h, manual([send, after]), kim);
      await h.roles.update(ownerTenant, roleId, { rights });
      const rosa = await person('Rosa', 'Delgado');
      const e = await enrolled(wf.id, rosa.id);
      expect({ status: e.status, send: entryOf(e, send)?.outcome, after: entryOf(e, after)?.outcome }, shown(e)).toEqual({ status: 'finished', send: 'skipped', after: 'done' });
      expect({ carrier: textsTo(rosa.phone), messages: (await messagesOf(rosa.id)).length, attachments: (await attachmentsOf(rosa.id)).length }).toEqual({ carrier: [], messages: 0, attachments: 0 });
      expect(await attentionStep(wf.id), 'Needs attention is open on the send step').toBe(send.id);
      const text = await attentionText();
      expect({ names: text.includes(wf.name.toLowerCase()), republish: text.includes(`republish ${wf.name.toLowerCase()}`) }, text.slice(0, 2_000)).toEqual({ names: true, republish: true });
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Kim').id, { builtIn: 'user' });
    }
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);

  it("a file of a type texts cannot carry, and a PDF over the MMS limit: each send is skipped saying why, nothing goes, and a send by hand is refused the same way", async () => {
    const errors = h.unexpectedErrors.length;
    const notes = await upload('post-op-notes.txt', Buffer.from('Rinse gently with salt water twice a day for a week.\n'.repeat(20)), 'text/plain');
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(Math.round(5.5 * 1024 * 1024), 0x20), Buffer.from('\n%%EOF\n')]);
    const big = await upload('full-treatment-plan.pdf', pdf, 'application/pdf');
    for (const [file, why] of [
      [notes, /does not take/i],
      [big, /over the .* limit/i],
    ] as const) {
      const send = sendStep([file.id]);
      const after = tagStep('plan-checked');
      const wf = await live(h, manual([send, after]));
      const rosa = await person('Rosa', 'Delgado');
      const e = await enrolled(wf.id, rosa.id);
      expect({ status: e.status, send: entryOf(e, send)?.outcome, after: entryOf(e, after)?.outcome }, shown(e)).toEqual({ status: 'finished', send: 'skipped', after: 'done' });
      expect(entryOf(e, send)?.reason ?? '', file.name).toMatch(why);
      expect(await attentionStep(wf.id), `${file.name}: Needs attention is open on the send step`).toBe(send.id);
      const byHand = await owner().call('conversations.send', { contactId: rosa.id, channel: 'sms', channelAccountId: numberId, body: 'Your treatment plan is attached.', mediaFileIds: [file.id] });
      expect(code(byHand), file.name).toBe('invalid_input');
      expect(byHand.ok ? '' : JSON.stringify(byHand.error), file.name).toMatch(why);
      expect({ carrier: textsTo(rosa.phone), messages: (await messagesOf(rosa.id)).length, attachments: (await attachmentsOf(rosa.id)).length }, file.name).toEqual({ carrier: [], messages: 0, attachments: 0 });
    }
    expect(internals(errors)).toEqual([]);
  }, 4 * 60_000);
});

describe('how many files, and whose', () => {
  it('ten files publish; an 11th saves in the draft, but the publish names the problem and a send by hand refuses it', async () => {
    const files: MediaFile[] = [];
    for (let i = 0; i < 11; i++) files.push(await picture(`smile-gallery-${i + 1}.png`));
    const ids = files.map((f) => f.id);
    const ten = await live(h, manual([sendStep(ids.slice(0, 10))]));
    expect(ten.liveVersion, 'ten files publish').not.toBeNull();
    const eleven = sendStep(ids);
    const wf = await draft(h, manual([eleven]));
    expect(wf.draft.steps.find((s) => s.id === eleven.id)?.['mediaFileIds'], 'the draft keeps all eleven').toHaveLength(11);
    const refused = await owner().call('workflows.publish', { id: wf.id });
    expect({ ok: refused.ok, names: JSON.stringify(refused).includes(`${eleven.id}.mediaFileIds`) }, JSON.stringify(refused).slice(0, 600)).toEqual({ ok: false, names: true });
    const rosa = await person('Rosa', 'Delgado');
    const byHand = await owner().call('conversations.send', { contactId: rosa.id, channel: 'sms', channelAccountId: numberId, body: 'Your smile gallery.', mediaFileIds: ids });
    expect(code(byHand)).toBe('invalid_input');
    expect({ carrier: textsTo(rosa.phone), attachments: (await attachmentsOf(rosa.id)).length }).toEqual({ carrier: [], attachments: 0 });
  }, 3 * 60_000);

  it("another Sub-account's file: the publish names it, a send by hand is refused, nothing goes and Birch's file stays as it was", async () => {
    const errors = h.unexpectedErrors.length;
    const birchFile = await picture('birch-price-list.png', 'Birch');
    const send = sendStep([birchFile.id]);
    const wf = await draft(h, manual([send]));
    const refused = await owner().call('workflows.publish', { id: wf.id });
    expect({ ok: refused.ok, names: JSON.stringify(refused).includes('mediaFileIds') }, JSON.stringify(refused).slice(0, 600)).toEqual({ ok: false, names: true });
    const rosa = await person('Rosa', 'Delgado');
    const byHand = await owner().call('conversations.send', { contactId: rosa.id, channel: 'sms', channelAccountId: numberId, body: 'Our price list.', mediaFileIds: [birchFile.id] });
    expect(code(byHand)).toBe('invalid_input');
    expect({ carrier: textsTo(rosa.phone), attachments: (await attachmentsOf(rosa.id)).length }).toEqual({ carrier: [], attachments: 0 });
    const still = ok<MediaFile>(await owner('Birch').call('media.files.get', { id: birchFile.id }), "reading Birch's file");
    expect({ name: still.name, deletedAt: still.deletedAt }).toEqual({ name: 'birch-price-list.png', deletedAt: null });
    const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM message_attachments WHERE file_name = 'birch-price-list.png'");
    expect(rows[0]?.n, 'no attachment anywhere copies it').toBe(0);
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

describe('a scheduled send', () => {
  it('keeps its own copy: the library file moved to the trash before it goes, the text goes once at its time, with the file', async () => {
    const errors = h.unexpectedErrors.length;
    const card = await picture('appointment-card.png');
    const rosa = await person('Rosa', 'Delgado');
    const scheduledAt = new Date(h.clock.now() + 5 * MINUTE).toISOString();
    const sent = ok<{ id: string; status: string }>(
      await owner().call('conversations.send', { contactId: rosa.id, channel: 'sms', channelAccountId: numberId, body: 'Your appointment card for Thursday.', mediaFileIds: [card.id], scheduledAt }),
      'scheduling the text',
    );
    expect(sent.status).toBe('scheduled');
    ok(await owner().call('media.files.delete', { ids: [card.id] }), 'moving the file to the trash');
    expect(textsTo(rosa.phone), 'nothing goes before its time').toEqual([]);
    await h.clock.advance(6 * MINUTE);
    for (let i = 0; i < 40 && textsTo(rosa.phone).length === 0; i++) {
      await h.engine?.settle();
      await pause(250);
    }
    await h.clock.advance(MINUTE);
    await h.engine?.settle();
    expect({ carrier: textsTo(rosa.phone), messages: (await messagesOf(rosa.id)).map((m) => m.attachments), attachments: (await attachmentsOf(rosa.id)).length }).toEqual({
      carrier: [{ files: 1 }],
      messages: [1],
      attachments: 1,
    });
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});
