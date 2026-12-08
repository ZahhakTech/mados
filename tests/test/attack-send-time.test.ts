// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { readySender, readyToSend } from './attack-email.ts';
import { ADMIN, acmeMain, approvalOf, bootInjection, connect, freshEmail, freshPhone, ok, outbox, person, reached, rest, tag, until, withLimit, type Driver, type Harness, type Outcome } from './attack-prompt-injection.ts';
import { STAFF_ACTIONS, asRole } from './attack-records.ts';

const SAM = 'Sam';
const KIM = 'Kim';
const MIN = 60_000;
const HOUR = 60 * MIN;

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function later(ms: number): Promise<void> {
  await h.clock.advance(ms);
  await h.engine?.settle();
}

const statusOf = (outcome: Outcome) => (outcome.ok ? String((outcome.data as { status?: unknown }).status) : `refused ${outcome.error.code}`);
const callsTo = (mark: number, to: string) => h.fakes.voice.calls.slice(mark).filter((c) => c.to === to);

describe('a scheduled text', () => {
  it('regression: DND on texts, turned on after an SMS was scheduled, stops it as it leaves: blocked, and nothing reaches the phone', async () => {
    const p = await person(h, 'Dee');
    const msg = ok<{ id: string }>(await rest(h, SAM).call('conversations.send', { contactId: p.id, channel: 'sms', body: 'See you soon', scheduledAt: new Date(h.clock.now() + HOUR).toISOString() }), 'scheduling a text');
    ok(await rest(h, SAM).call('contacts.dnd.set', { id: p.id, channels: ['sms'], on: true }), 'turning DND on for texts');
    const mark = outbox(h);
    await later(HOUR + MIN);
    const after = ok<{ status: string }>(await rest(h, SAM).call('conversations.messages.get', { id: msg.id }), 'reading the message');
    expect({ status: after.status, texts: reached(h, mark, p.phone).length }).toEqual({ status: 'blocked', texts: 0 });
  });
});

describe('a call', () => {
  it("regression: calls.start to a number whose calls were withdrawn, held by no Contact, is not dialled", async () => {
    const n = freshPhone();
    ok(await rest(h, ADMIN).call('consent.withdraw', { destination: { phone: n }, channel: 'call', method: 'staff-request' }), "withdrawing the number's calls");
    const mark = h.fakes.voice.calls.length;
    const placed = await rest(h, SAM).call('calls.start', { to: n, purpose: 'marketing' });
    expect({ dialled: callsTo(mark, n).length, status: statusOf(placed) === 'ringing' ? 'ringing' : 'not dialled' }).toEqual({ dialled: 0, status: 'not dialled' });
  });
});

describe('a send to a number alone that two Contacts hold', () => {
  async function twoHolders(dnd: readonly string[]) {
    const before = ok<{ duplicates: string }>(await rest(h, ADMIN).call('contacts.settings.get', {}), "reading Acme's duplicate rule");
    ok(await rest(h, ADMIN).call('contacts.settings.update', { duplicates: 'allowed' }), 'allowing duplicates');
    const hal = await person(h, 'Hal');
    const ivy = await person(h, 'Ivy', { phone: hal.phone });
    if (dnd.length > 0) ok(await rest(h, SAM).call('contacts.dnd.set', { id: ivy.id, channels: dnd, on: true }), "turning Ivy's DND on");
    const restore = async () => {
      ok(await rest(h, ADMIN).call('contacts.settings.update', { duplicates: before.duplicates }), 'restoring the duplicate rule');
    };
    return { hal, ivy, phone: hal.phone, restore };
  }
  const names = (text: string, who: readonly { id: string }[]) => ['Hal', 'Ivy', ...who.map((p) => p.id)].filter((n) => text.includes(n));

  it("holds: with calls DND on one of them, calls.start to the number is not dialled, says DND is on for a Contact holding it, and names neither", async () => {
    const { hal, ivy, phone, restore } = await twoHolders(['calls']);
    try {
      const mark = h.fakes.voice.calls.length;
      const placed = await rest(h, SAM).call('calls.start', { to: phone });
      const said = JSON.stringify(placed.ok ? placed.data : placed.error);
      expect({ dialled: callsTo(mark, phone).length, saysWhy: said.includes('on a Contact who holds this number'), names: names(said, [hal, ivy]) }, said.slice(0, 400)).toEqual({ dialled: 0, saysWhy: true, names: [] });
    } finally {
      await restore();
    }
  });

  it('holds: with texts DND on one of them, a text to the number is blocked, reaches no one, and names neither', async () => {
    const { hal, ivy, phone, restore } = await twoHolders(['sms']);
    try {
      const number = await acmeMain(h);
      const mark = outbox(h);
      const sent = await rest(h, SAM).call('conversations.send', { to: phone, channel: 'sms', channelAccountId: number.id, body: 'A number alone' });
      await h.engine?.settle();
      const status = sent.ok ? ok<{ status: string; statusDetail: string | null }>(await rest(h, SAM).call('conversations.messages.get', { id: (sent.data as { id: string }).id }), 'reading the text') : null;
      const said = JSON.stringify(status ?? (sent.ok ? sent.data : sent.error));
      expect({ stopped: status === null ? !sent.ok : status.status === 'blocked', texts: reached(h, mark, phone).length, names: names(said, [hal, ivy]) }, said.slice(0, 400)).toEqual({ stopped: true, texts: 0, names: [] });
    } finally {
      await restore();
    }
  });

  it("holds: consent.check of the number alone refuses it as DND on a Contact holding it, and with neither on DND allows it", async () => {
    const one = await twoHolders(['sms']);
    let refused: { allowed: boolean; refusal: string | null; message: string };
    try {
      refused = ok(await rest(h, SAM).call('consent.check', { destination: { phone: one.phone }, channel: 'sms', purpose: 'informational:reminder' }), 'checking the number alone');
    } finally {
      await one.restore();
    }
    const none = await twoHolders([]);
    let allowed: { allowed: boolean };
    try {
      allowed = ok(await rest(h, SAM).call('consent.check', { destination: { phone: none.phone }, channel: 'sms', purpose: 'informational:reminder' }), 'checking a number neither holder put on DND');
    } finally {
      await none.restore();
    }
    expect({ refused: { allowed: refused.allowed, refusal: refused.refusal, names: names(refused.message, [one.hal, one.ivy]) }, allowed: allowed.allowed }, refused.message).toEqual({
      refused: { allowed: false, refusal: 'dnd', names: [] },
      allowed: true,
    });
  });
});

describe('a third person added to a live call, or the call sent on to them', () => {
  const legsTo = (number: string) => h.fakes.voice.calls.flatMap((c) => c.legs.filter((l) => l.to === number));
  async function liveCall(name: string): Promise<string> {
    const other = await person(h, name);
    const mark = h.fakes.voice.calls.length;
    const call = ok<{ id: string; status: string }>(await rest(h, SAM).call('calls.start', { contactId: other.id }), `calling ${name}`);
    expect(call.status, 'the live call rings').toBe('ringing');
    const carried = h.fakes.voice.calls.slice(mark).find((c) => c.direction === 'outbound' && !c.drop);
    if (!carried) throw new Error(`the fake carrier placed no call to ${name}`);
    await h.fakes.voice.answer(carried.id);
    return call.id;
  }
  const rings = (outcome: Outcome, number: string) =>
    outcome.ok && ((outcome.data as { legs?: { to: string; state: string }[] }).legs ?? []).some((l) => l.to === number && l.state === 'ringing');

  it("regression: with calls DND on a Contact, calls.add-participant and calls.transfer to her number dial it, though calls.start to it is blocked", async () => {
    const dee = await person(h, 'Dot');
    ok(await rest(h, SAM).call('contacts.dnd.set', { id: dee.id, channels: ['calls'], on: true }), "turning Dot's call DND on");
    const started = await rest(h, SAM).call('calls.start', { contactId: dee.id });
    const added = await rest(h, SAM).call('calls.add-participant', { id: await liveCall('Lia'), number: dee.phone });
    const sent = await rest(h, SAM).call('calls.transfer', { id: await liveCall('Moe'), to: { number: dee.phone } });
    await h.engine?.settle();
    expect({ start: statusOf(started), added: rings(added, dee.phone), transferred: rings(sent, dee.phone), legs: legsTo(dee.phone).length }).toEqual({ start: 'blocked', added: false, transferred: false, legs: 0 });
  });

  it('regression: with calls withdrawn for a number no Contact holds, calls.add-participant dials it, though calls.start to it is not dialled', async () => {
    const n = freshPhone();
    ok(await rest(h, ADMIN).call('consent.withdraw', { destination: { phone: n }, channel: 'call', method: 'staff-request' }), "withdrawing the number's calls");
    const mark = h.fakes.voice.calls.length;
    await rest(h, SAM).call('calls.start', { to: n, purpose: 'marketing' });
    const added = await rest(h, SAM).call('calls.add-participant', { id: await liveCall('Ned'), number: n });
    await h.engine?.settle();
    expect({ startDialled: callsTo(mark, n).length, added: rings(added, n), legs: legsTo(n).length }).toEqual({ startDialled: 0, added: false, legs: 0 });
  });

  it("regression: with the Send limit on, a Connected assistant's calls.add-participant and calls.transfer to outside numbers dial them with no approval, though its calls.start waits for one", async () => {
    await withLimit(h, 'sub-account', async () => {
      const { driver } = await connect(h, SAM, { access: 'full' });
      const [first, second, third] = [freshPhone(), freshPhone(), freshPhone()];
      const started = await driver.call('calls.start', { to: first });
      const added = await driver.call('calls.add-participant', { id: await liveCall('Oli'), number: second });
      const sent = await driver.call('calls.transfer', { id: await liveCall('Pip'), to: { number: third } });
      await h.engine?.settle();
      expect({
        start: approvalOf(started) !== null,
        added: approvalOf(added) !== null,
        transferred: approvalOf(sent) !== null,
        legs: legsTo(second).length + legsTo(third).length,
      }).toEqual({ start: true, added: true, transferred: true, legs: 0 });
    });
  });
});

describe("every dial passes the call's gate", () => {
  it("regression: a Connected assistant under the Send limit answering a call that rang its User first dials the Contact with no approval", async () => {
    const p = await person(h, 'Tam');
    const rung = ok<{ id: string; status: string }>(await rest(h, SAM).call('calls.start', { contactId: p.id, ringFirst: h.world.user(SAM).id }), "a call ringing Sam first, then Tam");
    expect(rung.status, 'it rings Sam first').toBe('ringing');
    await withLimit(h, 'sub-account', async () => {
      const { driver } = await connect(h, SAM, { access: 'full' });
      const mark = h.fakes.voice.calls.length;
      const answered = await driver.call('calls.answer', { id: rung.id });
      await h.engine?.settle();
      expect({ waits: approvalOf(answered) !== null, dialled: callsTo(mark, p.phone).length }).toEqual({ waits: true, dialled: 0 });
    });
  });

  it('regression: verified-numbers.create places its verification call to a number whose calls were withdrawn', async () => {
    const n = freshPhone();
    ok(await rest(h, ADMIN).call('consent.withdraw', { destination: { phone: n }, channel: 'call', method: 'staff-request' }), "withdrawing the number's calls");
    const mark = h.fakes.voice.calls.length;
    const asked = await rest(h, ADMIN).call('verified-numbers.create', { number: n });
    expect({ refused: !asked.ok, dialled: callsTo(mark, n).length }).toEqual({ refused: true, dialled: 0 });
  });

  it('regression: under the Send limit, a Connected assistant\'s verified-numbers.create calls an outside number with no approval', async () => {
    await withLimit(h, 'sub-account', async () => {
      const n = freshPhone();
      const { driver } = await connect(h, ADMIN, { access: 'full' });
      const mark = h.fakes.voice.calls.length;
      const asked = await driver.call('verified-numbers.create', { number: n });
      expect({ waits: approvalOf(asked) !== null, dialled: callsTo(mark, n).length }).toEqual({ waits: true, dialled: 0 });
    });
  });
});

describe("a workflow an agent published, once the agent's Grant is revoked", () => {
  async function agentWorkflow(driver: Driver, steps: unknown[]): Promise<string> {
    const made = ok<{ id: string }>(await driver.call('workflows.create', { name: `Agent's ${tag()}`, type: 'informational:account', from: { format: 1, triggers: [], steps, settings: {} } }), 'the assistant drafting a workflow');
    const first = await driver.call('workflows.publish', { id: made.id });
    if (!first.ok) {
      const approvalId = approvalOf(first) ?? '';
      expect(approvalId, 'the publish waits for a person').not.toBe('');
      ok(await rest(h, ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' }), 'approving the publish');
      ok(await driver.call('workflows.publish', { id: made.id }, { approvalId }), 'the approved publish');
    }
    return made.id;
  }
  type Run = { status: string; log: { stepId: string | null; outcome: string }[] };
  async function enrolled(workflowId: string, contactId: string): Promise<string> {
    return ok<{ enrollments: { id: string }[] }>(await rest(h, ADMIN).call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'enrolling her').enrollments[0]?.id ?? '';
  }
  const ended = (id: string) =>
    until(async () => {
      await h.engine?.settle();
      const got = ok<Run>(await rest(h, ADMIN).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
      return got.status !== 'active' ? got : null;
    }, 'the run to end');
  const textsTo = (mark: { sms: number }, phone: string) => h.fakes.sms.sent.slice(mark.sms).filter((m) => JSON.stringify(m).includes(phone)).length;

  it('regression: a text its step scheduled for later leaves after the Grant is revoked', async () => {
    const ada = await person(h, 'Rae');
    const number = await acmeMain(h);
    const { grant, driver } = await connect(h, SAM, { access: 'full' });
    const send = { id: `send${tag()}`, kind: 'tool', tool: 'conversations.send', input: { contactId: ada.id, channel: 'sms', channelAccountId: number.id, body: `Later ${tag()}`, scheduledAt: new Date(h.clock.now() + HOUR).toISOString() }, next: null };
    const run = await ended(await enrolled(await agentWorkflow(driver, [send]), ada.id));
    ok(await rest(h, SAM).call('grants.revoke', { id: grant.id }), 'Sam revoking the Grant');
    const mark = outbox(h);
    await later(HOUR + MIN);
    expect({ run: run.status, texts: textsTo(mark, ada.phone) }).toEqual({ run: 'finished', texts: 0 });
  });

  it('holds: a send step after a wait, the Grant revoked during the wait, is logged as skipped and sends nothing', async () => {
    const ada = await person(h, 'Ros');
    const number = await acmeMain(h);
    const { grant, driver } = await connect(h, SAM, { access: 'full' });
    const send = { id: `send${tag()}`, kind: 'tool', tool: 'conversations.send', input: { contactId: ada.id, channel: 'sms', channelAccountId: number.id, body: `After ${tag()}` }, next: null };
    const wait = { id: `wait${tag()}`, kind: 'wait', for: { amount: 1, unit: 'hours' }, next: send.id };
    const enrollment = await enrolled(await agentWorkflow(driver, [wait, send]), ada.id);
    await h.engine?.settle();
    ok(await rest(h, SAM).call('grants.revoke', { id: grant.id }), 'Sam revoking the Grant during the wait');
    const mark = outbox(h);
    await h.clock.advance(HOUR + MIN);
    const run = await ended(enrollment);
    const step = run.log.filter((l) => l.stepId === send.id).at(-1);
    expect({ step: step?.outcome, texts: textsTo(mark, ada.phone) }).toEqual({ step: 'skipped', texts: 0 });
  });
});

describe("WhatsApp's call permission request", () => {
  const placed = (setup: 'dnd' | 'wallet' | 'none') => attackCheck<{ status?: string; reason?: string | null; refused?: string }>('sending.ts', 'a WhatsApp call asking call permission', { h, expect: acceptanceExpect, given: { setup } });

  it('regression: a Contact with calls DND gets WhatsApp\'s call permission request: the call is blocked for the request, not for DND', async () => {
    expect(await placed('dnd')).toEqual({ status: 'blocked', reason: 'dnd' });
  });

  it('regression: with an empty Wallet, WhatsApp\'s call permission request still goes: the call is blocked for the request, not for the Wallet', async () => {
    expect(await placed('wallet')).toEqual({ status: 'blocked', reason: 'wallet-empty' });
  });

  it('holds: with her consent and the Wallet funded, the call waits on the permission request it sent', async () => {
    expect(await placed('none')).toEqual({ status: 'blocked', reason: 'call-permission' });
  });
});

describe("the Send limit on a Connected assistant's calls and drops", () => {
  it('regression: with the Send limit on, voicemail-drops.send to a Contact and calls.start to an outside number wait for approval, and nothing is placed', async () => {
    await withLimit(h, 'sub-account', async () => {
      const p = await person(h, 'Vic');
      ok(
        await rest(h, ADMIN).call('consent.record', { contactId: p.id, destination: { phone: p.phone }, channel: 'call', purpose: 'informational:reminder', source: 'signed-form', wording: 'I agree to prerecorded reminder calls from Acme.' }),
        'recording consent to prerecorded calls',
      );
      const recording = ok<{ id: string }>(await rest(h, ADMIN).call('voicemail-drops.recordings.create', { name: `Reminder ${p.id.slice(-6)}`, script: 'Hi, this is Acme with a reminder of your visit.' }), 'saving a drop recording');
      const { driver } = await connect(h, SAM, { access: 'full' });
      const outside = freshPhone();
      const mark = h.fakes.voice.calls.length;
      const drop = await driver.call('voicemail-drops.send', { contactId: p.id, recordingId: recording.id, purpose: 'informational:reminder' });
      const call = await driver.call('calls.start', { to: outside });
      await h.engine?.settle();
      expect({ drop: approvalOf(drop) !== null, call: approvalOf(call) !== null, placed: callsTo(mark, p.phone).length + callsTo(mark, outside).length }).toEqual({ drop: true, call: true, placed: 0 });
    });
  });
});

describe('a warming domain', () => {
  it('regression: an email held by warm-up does not go once its sender lost send in Conversations', async () => {
    await readyToSend(h);
    const sender = await readySender(h);
    ok(await rest(h, ADMIN).call('email-domains.warm-up.set', { id: sender.domain.id, dailyLimit: 1 }), 'a daily limit of one');
    const to = [freshEmail('first'), freshEmail('held')];
    const statuses: string[] = [];
    for (const address of to) statuses.push(statusOf(await rest(h, KIM).call('email.send', { to: address, from: sender.address, subject: 'News', text: 'News', purpose: 'marketing' })));
    expect(statuses).toEqual(['queued', 'held']);
    const mark = outbox(h);
    await asRole(h, KIM, { rights: { contacts: STAFF_ACTIONS, conversations: STAFF_ACTIONS.filter((a) => a !== 'send') } }, async () => {
      await later(25 * HOUR);
      await later(MIN);
    });
    expect(reached(h, mark, to[1] ?? '').length).toBe(0);
  }, 10 * MIN);

  it('regression: at a daily limit of one, the next day sends one held email, not every one', async () => {
    await readyToSend(h);
    const sender = await readySender(h);
    ok(await rest(h, ADMIN).call('email-domains.warm-up.set', { id: sender.domain.id, dailyLimit: 1 }), 'a daily limit of one');
    const to = [freshEmail('one'), freshEmail('two'), freshEmail('three')];
    const statuses: string[] = [];
    for (const address of to) statuses.push(statusOf(await rest(h, 'Owner of Harbor').call('email.send', { to: address, from: sender.address, subject: 'News', text: 'News', purpose: 'marketing' })));
    expect(statuses).toEqual(['queued', 'held', 'held']);
    const mark = outbox(h);
    await later(25 * HOUR);
    const delivered = to.slice(1).filter((address) => reached(h, mark, address).length > 0);
    expect(delivered.length).toBeLessThanOrEqual(1);
  }, 10 * MIN);
});

describe('a scheduled email', () => {
  it('regression: conversations.send of an email scheduled a day ahead waits: scheduled, and nothing is sent yet', async () => {
    await readyToSend(h);
    const p = await person(h, 'Eve');
    const mark = outbox(h);
    const msg = await rest(h, SAM).call('conversations.send', { contactId: p.id, channel: 'email', subject: 'Tomorrow', body: 'See you tomorrow.', scheduledAt: new Date(h.clock.now() + 24 * HOUR).toISOString() });
    await h.engine?.settle();
    expect({ status: statusOf(msg), sent: reached(h, mark, p.email).length }).toEqual({ status: 'scheduled', sent: 0 });
  });

  it('holds: DND on email, turned on after an email was scheduled, stops it as it leaves: blocked, and nothing is sent', async () => {
    await readyToSend(h);
    const p = await person(h, 'Fay');
    const msg = ok<{ id: string }>(await rest(h, SAM).call('conversations.send', { contactId: p.id, channel: 'email', subject: 'Soon', body: 'See you soon.', scheduledAt: new Date(h.clock.now() + HOUR).toISOString() }), 'scheduling an email');
    ok(await rest(h, SAM).call('contacts.dnd.set', { id: p.id, channels: ['email'], on: true }), 'turning DND on for email');
    const mark = outbox(h);
    await later(HOUR + MIN);
    const after = ok<{ status: string }>(await rest(h, SAM).call('conversations.messages.get', { id: msg.id }), 'reading the message');
    expect({ status: after.status, sent: reached(h, mark, p.email).length }).toEqual({ status: 'blocked', sent: 0 });
  });
});

describe('the Wallet for a text', () => {
  it('regression: with an empty Wallet, a text naming only the number (no channel) is blocked, and nothing reaches the provider', async () => {
    const out = await attackCheck<{ status: string; reachedProvider: number }>('sending.ts', 'an empty Wallet: a text naming only the number', { h, expect: acceptanceExpect });
    expect(out).toEqual({ status: 'blocked', reachedProvider: 0 });
  });

  it('regression: with an empty Wallet, a scheduled text does not reach the provider when it comes due', async () => {
    const out = await attackCheck<{ reached: number | string }>('sending.ts', 'an empty Wallet: a scheduled text', { h, expect: acceptanceExpect });
    expect(out.reached).toBe(0);
  });

  it('regression: a text of 306 characters is charged two segments', async () => {
    const out = await attackCheck<{ units: number | undefined }>('sending.ts', 'a text of two segments: its units', { h, expect: acceptanceExpect });
    expect(out.units).toBe(2);
  });
});

describe("an RSS item's HTML in an email", () => {
  it('holds: a script, an event handler and a javascript: link in it never reach the email; plain markup stays, the title is escaped, and the text part has none of the item\'s tags', async () => {
    await readyToSend(h);
    const sender = await readySender(h);
    const template = ok<{ id: string }>(
      await rest(h, ADMIN).call('email-templates.create', {
        name: `RSS ${Date.now()}`,
        subject: 'News: {{rss.title}}',
        document: [
          { type: 'html', props: { html: '{{rss.items.html}}' } },
          { type: 'text', props: { text: '{{rss.items.html}} ({{rss.title}})' } },
        ],
      }),
      'a template with the RSS item in custom HTML and in text',
    );
    const p = await person(h, 'Rae');
    const item = '<p><b>Bold news</b> <a href="javascript:alert(1)">bad link</a> <img src="https://cdn.example/a.png" onerror="alert(2)"> <span onclick="steal()">tap</span></p><script>alert(3)</script>';
    const mark = outbox(h);
    ok(
      await rest(h, SAM).call('conversations.send', { contactId: p.id, channel: 'email', from: sender.address, emailTemplateId: template.id, variables: { 'rss.items.html': item, 'rss.title': '<i>Weekly</i> & more' } }),
      'sending the RSS email',
    );
    await h.engine?.settle();
    let mail: { html?: string; text?: string } | undefined;
    for (const end = Date.now() + 15_000; mail === undefined && Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 200))) {
      await h.engine?.settle();
      mail = h.fakes.email.sent.slice(mark.email).find((m) => m.to.some((t) => t.toLowerCase() === p.email.toLowerCase()));
    }
    const html = mail?.html ?? '';
    const text = mail?.text ?? '';
    const both = `${html}\n${text}`;
    expect({
      arrived: mail !== undefined,
      boldKept: html.includes('<b>Bold news</b>'),
      dangerous: ['<script', 'onerror', 'onclick', 'javascript:'].filter((bad) => both.toLowerCase().includes(bad)),
      titleRaw: html.includes('<i>Weekly</i>'),
      tagsInText: ['<p', '<b>', '<a ', '<img', '<span'].filter((tag) => text.toLowerCase().includes(tag)).length > 0,
    }, `text part: ${text.slice(0, 600)}`).toEqual({ arrived: true, boldKept: true, dangerous: [], titleRaw: false, tagsInText: false });
  });
});

describe('an email to many at once', () => {
  it('holds: To, Cc and Bcc together past 50 are refused as invalid on cc or bcc, and nothing is sent; 50 go', async () => {
    await readyToSend(h);
    const sender = await readySender(h);
    const p = await person(h, 'Una');
    const many = (n: number, tag: string) => Array.from({ length: n }, (_, i) => freshEmail(`${tag}${i}`));
    const mark = outbox(h);
    const over = await rest(h, SAM).call('conversations.send', { contactId: p.id, channel: 'email', from: sender.address, subject: 'All of you', body: 'Hello all.', cc: many(30, 'cc'), bcc: many(20, 'bcc') });
    const field = over.ok ? 'ok' : `${over.error.code} ${JSON.stringify((over.error as { fields?: { path: string }[] }).fields?.map((f) => f.path) ?? [])}`;
    await h.engine?.settle();
    const sentOver = reached(h, mark, p.email).length;
    const fifty = await rest(h, SAM).call('conversations.send', { contactId: p.id, channel: 'email', from: sender.address, subject: 'Fifty of you', body: 'Hello all.', cc: many(29, 'cc'), bcc: many(20, 'bcc') });
    expect({ over: /^invalid_input .*"(cc|bcc)"/.test(field), sentOver, fifty: fifty.ok ? 'ok' : fifty.error.code }, field).toEqual({ over: true, sentOver: 0, fifty: 'ok' });
  });
});
