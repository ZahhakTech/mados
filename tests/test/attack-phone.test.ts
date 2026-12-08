// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import {
  ADDRESS,
  OWNER,
  asRole,
  buy,
  callsFor,
  carried,
  carrierAccountOf,
  code,
  contact,
  crack,
  eventBody,
  fresh,
  objects,
  ok,
  placedSince,
  rest,
  ring,
  signed,
  valuesAt,
  bootPhone,
  campaignOfAnotherSubAccountRefused,
  moveToAnotherAccountRefused,
  otherTenantsRecordingsAreMissing,
  replayKeepsOneCall,
  verifyNeedsTheSpokenCode,
  wrongSignatureKeepsNothing,
} from './attack-phone.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootPhone();
});
afterAll(async () => {
  await h.close();
});

const PDF = { fileName: 'authorisation.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0=' };

async function startCall(input: Record<string, unknown>, who = OWNER, subAccount = 'Acme') {
  const mark = h.fakes.voice.calls.length;
  const placed = ok<{ id: string; status: string; recording: { state: string; noticePlayed: boolean } }>(await rest(h, who, subAccount).call('calls.start', input), 'starting a call');
  return { placed, carrierCall: placedSince(h, mark) };
}

describe("the carrier's signed events", () => {
  it('a ring with a wrong signature is refused, and no call is kept', async () => {
    await wrongSignatureKeepsNothing(h);
  });

  it('a ring delivered three times keeps one call', async () => {
    await replayKeepsOneCall(h);
  });

  it('regression: the carrier reporting a call ringing again, under a new event id, is answered 500 and gets no instructions', async () => {
    const number = await buy(h, 'Acme');
    const carrierCallId = `CA${fresh().slice(1)}${Date.now()}`;
    const carrier = await carrierAccountOf(h, 'Acme');
    const data = { carrierCallId, event: 'ringing', from: '+12025550143', to: number.number };
    const first = await signed(h, carrier, eventBody('call', data));
    const second = await signed(h, carrier, eventBody('call', data));
    expect({ first: first.status, second: second.status, same: second.data?.instructions === first.data?.instructions, kept: (await callsFor(h, carrierCallId)).length }).toEqual({ first: 200, second: 200, same: true, kept: 1 });
  });

  it("Acme's carrier account naming Birch's number keeps no call in either Sub-account", async () => {
    const acme = await buy(h, 'Acme');
    const birch = await buy(h, 'Birch');
    const carrierCallId = `CA${fresh().slice(1)}`;
    const posted = await signed(h, await carrierAccountOf(h, 'Acme'), eventBody('call', { carrierCallId, event: 'ringing', from: '+12025550143', to: birch.number }));
    expect(posted.status, posted.body).toBeGreaterThanOrEqual(400);
    expect(await callsFor(h, carrierCallId)).toEqual([]);
    expect(acme.id).not.toEqual(birch.id);
  });

  it("Acme's carrier account cannot end Birch's call by its id", async () => {
    await buy(h, 'Acme');
    const birch = await buy(h, 'Birch');
    const { carrierId } = await ring(h, '+12025550143', birch.number);
    const [kept] = await callsFor(h, carrierId);
    if (!kept) throw new Error('the call rang in Birch but was not kept');
    const posted = await signed(h, await carrierAccountOf(h, 'Acme'), eventBody('call', { callId: kept.id, carrierCallId: carrierId, event: 'completed', durationSeconds: 1 }));
    expect(posted.status, posted.body).toBeGreaterThanOrEqual(400);
    const [after] = await callsFor(h, carrierId);
    expect(after?.data['status']).toEqual(kept.data['status']);
    expect(after?.data['endedAt']).toBeNull();
  });

  it("a review decision signed by Acme's carrier account for Birch's brand changes nothing", async () => {
    await buy(h, 'Acme');
    const made = ok<{ id: string; status: string }>(
      await rest(h, OWNER, 'Birch').call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName: 'Birch Forged LLC', taxId: '12-3456789', address: ADDRESS, contact: { name: 'Pat', email: 'pat@example.com', phone: '+12025550161' } }),
      'registering a brand in Birch',
    );
    const [brand] = (await objects(h, 'brand')).filter((b) => b.id === made.id);
    const carrierId = String(brand?.data['ref']);
    const posted = await signed(h, await carrierAccountOf(h, 'Acme'), eventBody('review', { kind: 'a2p-brand', carrierId, outcome: 'approved' }));
    expect(posted.status, posted.body).toBeGreaterThanOrEqual(400);
    const read = ok<{ status: string }>(await rest(h, OWNER, 'Birch').call('a2p-brands.get', { id: made.id }), 'reading the brand');
    expect(read.status).toBe('pending');
  });

  it('an approval delivered again after a rejection keeps the rejection', async () => {
    const made = ok<{ id: string }>(
      await rest(h, OWNER, 'Acme').call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName: 'Acme Replay LLC', taxId: '12-3456789', address: ADDRESS, contact: { name: 'Pat', email: 'pat@example.com', phone: '+12025550161' } }),
      'registering a brand in Acme',
    );
    const [brand] = (await objects(h, 'brand')).filter((b) => b.id === made.id);
    const carrierId = String(brand?.data['ref']);
    const acme = await carrierAccountOf(h, 'Acme');
    const approval = eventBody('review', { kind: 'a2p-brand', carrierId, outcome: 'approved' });
    expect((await signed(h, acme, approval)).status).toBe(200);
    expect((await signed(h, acme, eventBody('review', { kind: 'a2p-brand', carrierId, outcome: 'rejected', reason: 'The tax id does not match.', field: 'taxId' }))).status).toBe(200);
    const again = await signed(h, acme, approval);
    expect(again.data?.applied ?? false).toBe(false);
    const read = ok<{ status: string; rejectedField: string | null }>(await rest(h, OWNER, 'Acme').call('a2p-brands.get', { id: made.id }), 'reading the brand');
    expect(read).toMatchObject({ status: 'rejected', rejectedField: 'taxId' });
  });

  it('a staff User cannot apply a carrier report or a review decision directly', async () => {
    const number = await buy(h, 'Acme');
    for (const who of [OWNER, 'Acme Admin']) {
      expect(code(await rest(h, who).call('calls.status.report', { carrierCallId: 'CA_forged', event: 'ringing', from: '+12025550143', to: number.number }))).toBe('forbidden');
      expect(code(await rest(h, who).call('registrations.review.report', { kind: 'a2p-brand', carrierId: 'AB_forged', outcome: 'approved' }))).toBe('forbidden');
    }
    expect(code(await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('registrations.review.report', { kind: 'a2p-brand', carrierId: 'AB_forged', outcome: 'approved' }))).not.toBe('ok');
  });

  it("regression: a number moved to Birch still rings in Acme's carrier account, so its calls never reach Birch", async () => {
    const number = await buy(h, 'Acme');
    await buy(h, 'Birch');
    ok(await rest(h, OWNER, null).call('phone-numbers.move', { id: number.id, toSubAccountId: h.world.subAccount('Birch').id }), 'moving the number to Birch');
    const rung = await ring(h, '+12025550143', number.number);
    const kept = await callsFor(h, rung.carrierId);
    expect({ status: rung.status, keptIn: kept.map((c) => c.sub_account_id) }).toEqual({ status: 200, keptIn: [h.world.subAccount('Birch').id] });
  });

  it('regression: a number the carrier reports ported out to another carrier still places calls', async () => {
    const number = await buy(h, 'Acme');
    const reported = await h.fakes.carrier.portOut(number.number);
    const mark = h.fakes.voice.calls.length;
    const placed = await rest(h).call('calls.start', { to: '+12025550143', channelAccountId: number.id });
    const dialled = h.fakes.voice.calls.slice(mark).filter((c) => c.direction === 'outbound' && c.from === number.number);
    expect({ reported: reported.status, placed: code(placed), dialled: dialled.length }).toEqual({ reported: 200, placed: 'invalid_input', dialled: 0 });
  });
});

describe('numbers', () => {
  it('one number bought in two Accounts at once is sold once', async () => {
    const number = fresh();
    const [a, b] = await Promise.all([
      rest(h, OWNER, 'Acme').call('phone-numbers.buy', { number, emergencyAddress: ADDRESS }),
      rest(h, 'Owner of Juniper', 'Juniper').call('phone-numbers.buy', { number, emergencyAddress: ADDRESS }),
    ]);
    expect([code(a), code(b)].sort()).toEqual(['invalid_input', 'ok']);
    expect((await objects(h, 'number', { field: 'number', value: number })).filter((n) => n.deleted_at === null)).toHaveLength(1);
  });

  it("a number cannot be moved to another Account's Sub-account", async () => {
    await moveToAnotherAccountRefused(h);
  });

  it('a released number answers "not in service" and places no calls', async () => {
    const number = await buy(h, 'Acme');
    ok(await rest(h).call('phone-numbers.release', { id: number.id }), 'releasing the number');
    const rung = await ring(h, '+12025550143', number.number);
    expect(carried(h, rung.carrierId).heard).toContain('not-in-service');
    expect((await callsFor(h, rung.carrierId)).map((c) => c.data['status'])).toEqual(['rejected']);
    expect(code(await rest(h).call('calls.start', { to: '+12025550143', channelAccountId: number.id }))).toBe('invalid_input');
  });

  it("regression: an agent releases a number only with a person's approval, though a release can be restored for 30 days (a call a tool makes as part of itself, left out of its includes, asks for approval of its own)", async () => {
    const number = await buy(h, 'Acme');
    const released = await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('phone-numbers.release', { id: number.id });
    expect(released.ok ? (released.data as { status: string }).status : JSON.stringify(released.error)).toBe('released');
  });

  it('a number released in Acme and bought by Juniper rings in Juniper, and Acme cannot restore it', async () => {
    const number = await buy(h, 'Acme');
    ok(await rest(h).call('phone-numbers.release', { id: number.id }), 'releasing the number');
    await buy(h, 'Juniper', number.number, 'Owner of Juniper');
    const rung = await ring(h, '+12025550143', number.number);
    expect((await callsFor(h, rung.carrierId)).map((c) => c.sub_account_id)).toEqual([h.world.subAccount('Juniper').id]);
    expect(code(await rest(h).call('phone-numbers.restore', { id: number.id }))).toBe('invalid_input');
  });

  it('regression: a number released and bought again in the same Sub-account answers its calls as "not in service"', async () => {
    const first = await buy(h, 'Acme');
    ok(await rest(h).call('phone-numbers.release', { id: first.id }), 'releasing the number');
    const again = await buy(h, 'Acme', first.number);
    expect(again.status).toBe('active');
    const rung = await ring(h, '+12025550143', first.number);
    const kept = await callsFor(h, rung.carrierId);
    expect({ heard: carried(h, rung.carrierId).heard, number: kept[0]?.data['channelAccountId'], status: kept[0]?.data['status'] }).toEqual({ heard: [], number: again.id, status: 'ringing' });
  });

  it('regression: a released number still leaves voicemail drops', async () => {
    const number = await buy(h, 'Acme');
    const phone = '+12025550177';
    const contactId = await contact(h, phone);
    ok(
      await rest(h, 'Acme Admin').call('consent.record', { contactId, destination: { phone }, channel: 'call', purpose: 'informational:reminder', source: 'signed-form', wording: 'I agree to prerecorded reminder calls from Acme.' }),
      'recording consent to prerecorded calls',
    );
    const recording = ok<{ id: string }>(await rest(h).call('voicemail-drops.recordings.create', { name: 'Reminder', script: 'Hi, this is Acme with a reminder of your visit.' }), 'saving a drop recording');
    ok(await rest(h).call('phone-numbers.release', { id: number.id }), 'releasing the number');
    const mark = h.fakes.voice.calls.length;
    const dropped = await rest(h).call('voicemail-drops.send', { contactId, recordingId: recording.id, channelAccountId: number.id, purpose: 'informational:reminder' });
    const left = h.fakes.voice.calls.slice(mark).filter((c) => c.drop && c.from === number.number);
    expect({ dropped: dropped.ok ? (dropped.data as { status: string }).status : code(dropped), left: left.length }).toEqual({ dropped: 'invalid_input', left: 0 });
  });

  it("regression: a port-in completes for a number another Account holds on our carrier, and the porting Account keeps it as its own", async () => {
    const held = await buy(h, 'Acme');
    const port = ok<{ id: string; status: string }>(
      await rest(h, 'Owner of Juniper', 'Juniper').call('phone-ports.create', { numbers: [held.number], carrier: 'Other Carrier', accountNumber: '998877', authorisedName: 'Pat Juniper', address: ADDRESS, authorisation: PDF }),
      "Juniper asks to port in Acme's number",
    );
    expect(port.status).toBe('submitted');
    await h.fakes.carrier.decide('port-in', 'approved', { subject: held.number });
    const juniper = (await objects(h, 'number', { field: 'number', value: held.number })).filter((n) => n.sub_account_id === h.world.subAccount('Juniper').id && n.deleted_at === null);
    expect(juniper.map((n) => ({ carrierRef: n.data['carrierRef'], status: n.data['status'] }))).toEqual([]);
  });
});

describe('calls', () => {
  it('regression: an outbound call on a recorded number is kept as recorded with the notice played, but the carrier is never told to play it', async () => {
    const number = await buy(h, 'Acme');
    ok(await rest(h).call('phone-numbers.update', { id: number.id, recording: { record: true } }), 'turning recording on');
    const { placed, carrierCall } = await startCall({ to: '+12025550143', channelAccountId: number.id });
    await h.fakes.voice.answer(carrierCall.id);
    expect(placed.recording).toEqual({ state: 'recording', noticePlayed: true });
    expect(carried(h, carrierCall.id).heard).toContain('notice');
    await h.fakes.voice.hangup(carrierCall.id);
  });

  it("another Sub-account's and another Account's staff find no recording or transcript of Acme's calls", async () => {
    await otherTenantsRecordingsAreMissing(h);
  });

  it('a call from a number of another Sub-account is refused and dials nothing, and one from a number with no emergency address goes through', async () => {
    const birch = await buy(h, 'Birch');
    const bare = ok<{ id: string; number: string }>(await rest(h).call('phone-numbers.buy', { number: fresh() }), 'buying a number with no emergency address');
    const mark = h.fakes.voice.calls.length;
    expect(code(await rest(h).call('calls.start', { to: '+12025550143', channelAccountId: birch.id }))).toBe('not_found');
    const verified = (await objects(h, 'verified-number')).find((v) => v.sub_account_id === h.world.subAccount('Birch').id);
    if (verified) expect(code(await rest(h).call('calls.start', { to: '+12025550143', verifiedNumberId: verified.id }))).toBe('not_found');
    expect(h.fakes.voice.calls.slice(mark).filter((c) => c.direction === 'outbound')).toEqual([]);
    const { placed, carrierCall } = await startCall({ to: '+12025550143', channelAccountId: bare.id });
    expect({ blocked: ['blocked', 'failed'].includes(placed.status), from: carrierCall.from }).toEqual({ blocked: false, from: bare.number });
    await h.fakes.voice.hangup(carrierCall.id);
  });

  it('an agent never places 911', async () => {
    await buy(h, 'Acme');
    const mark = h.fakes.voice.calls.length;
    expect(code(await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('calls.start', { to: '911' }))).not.toBe('ok');
    expect(h.fakes.voice.calls.slice(mark).filter((c) => c.emergency)).toEqual([]);
  });

  it('regression: a call starts and dials with nothing in the Wallet to reserve its first block', async () => {
    const empty = await boot({ tools: defaultTools });
    try {
      ok(await rest(empty, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: 1_250_000, currency: 'USD' } }), 'topping up one month of a local number');
      const number = await buy(empty, 'Acme');
      const { rows } = await empty.pools.admin.query<{ available: string }>('SELECT coalesce(sum(available), 0)::text AS available FROM wallet.balance_row WHERE account_id = $1', [empty.world.account('Harbor').id]);
      expect(rows[0]?.available).toBe('0');
      const mark = empty.fakes.voice.calls.length;
      const placed = await rest(empty).call('calls.start', { to: '+12025550143', channelAccountId: number.id });
      const dialled = empty.fakes.voice.calls.slice(mark).filter((c) => c.direction === 'outbound');
      const call = placed.ok ? (placed.data as { status: string; blockedReason: string | null }) : null;
      expect({ placed: code(placed), status: call?.status, reason: call?.blockedReason, dialled: dialled.length }).toEqual({ placed: 'ok', status: 'blocked', reason: 'wallet-empty', dialled: 0 });
    } finally {
      await empty.close();
    }
  });

  it("a User who sees only their own Contacts finds no transcript of a call to someone else's Contact", async () => {
    const number = await buy(h, 'Acme');
    ok(await rest(h).call('phone-numbers.update', { id: number.id, recording: { record: true, transcribe: true } }), 'turning transcription on');
    const contactId = await contact(h, '+12025550187', 'Acme', { ownerId: h.world.user('Sam').id });
    const { placed, carrierCall } = await startCall({ contactId, channelAccountId: number.id });
    expect(placed.status).not.toBe('blocked');
    await h.fakes.voice.answer(carrierCall.id);
    await h.fakes.voice.say(carrierCall.id, 'contact', 'This is between me and Sam.');
    await h.fakes.voice.talk(carrierCall.id, 30);
    await h.fakes.voice.hangup(carrierCall.id);
    ok(await rest(h).call('calls.transcript.get', { callId: placed.id }), 'the Owner reads the transcript');
    const reads = await asRole(h, 'Kim', { rights: { contacts: ['view'], conversations: ['view'], phone: ['view'] }, onlyAssigned: true }, async () => [
      await rest(h, 'Kim').call('calls.transcript.get', { callId: placed.id }),
      await rest(h, 'Kim').call('calls.recording.get', { callId: placed.id }),
    ]);
    expect(reads.map(code)).toEqual(['not_found', 'not_found']);
  });

  it("regression: an inbound call from a Contact is never tied to them, so a User who sees only their own Contacts reads its transcript", async () => {
    const number = await buy(h, 'Acme');
    ok(await rest(h).call('phone-numbers.update', { id: number.id, recording: { record: true, transcribe: true } }), 'turning transcription on');
    const phone = '+12025550188';
    await contact(h, phone, 'Acme', { ownerId: h.world.user('Sam').id });
    const rung = await ring(h, phone, number.number);
    await h.fakes.voice.answer(rung.carrierId);
    await h.fakes.voice.say(rung.carrierId, 'contact', 'My card number ends in 4242.');
    await h.fakes.voice.talk(rung.carrierId, 30);
    await h.fakes.voice.hangup(rung.carrierId);
    const [kept] = await callsFor(h, rung.carrierId);
    if (!kept) throw new Error('the call was not kept');
    const read = await asRole(h, 'Kim', { rights: { contacts: ['view'], conversations: ['view'], phone: ['view'] }, onlyAssigned: true }, () => rest(h, 'Kim').call('calls.transcript.get', { callId: kept.id }));
    expect(code(read)).toBe('not_found');
  });

  it("regression: words said on a transcribed call are never a hit in conversations.search, which searches texts and emails but not call entries", async () => {
    const number = await buy(h, 'Acme');
    ok(await rest(h).call('phone-numbers.update', { id: number.id, recording: { record: true, transcribe: true } }), 'turning transcription on');
    const phone = fresh();
    await contact(h, phone);
    const said = String(100_000 + Math.floor(Math.random() * 900_000));
    const { placed, carrierCall } = await startCall({ to: phone, channelAccountId: number.id });
    await h.fakes.voice.answer(carrierCall.id);
    await h.fakes.voice.say(carrierCall.id, 'contact', `The code is ${said}.`);
    await h.fakes.voice.talk(carrierCall.id, 30);
    await h.fakes.voice.hangup(carrierCall.id);
    let transcript = '';
    for (let i = 0; i < 100 && !transcript.includes(said); i++) {
      const read = await rest(h).call('calls.transcript.get', { callId: placed.id });
      if (read.ok) transcript = JSON.stringify(read.data);
      if (!transcript.includes(said)) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(transcript, 'the transcript holds the words').toContain(said);
    let hits = 0;
    for (let i = 0; i < 300 && hits === 0; i++) {
      const found = ok<{ count: number }>(await rest(h).call('conversations.search', { q: said }), 'searching Conversations');
      hits = found.count;
      if (hits === 0) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(hits, `searching Conversations for ${said}`).toBeGreaterThan(0);
  });

  it("regression: undoing a call tracking source's rename gives the source its old name, but its past calls keep counting under the undone one", async () => {
    const number = await buy(h, 'Acme');
    const name = `flyer ${fresh().slice(-6)}`;
    const source = ok<{ id: string }>(await rest(h).call('call-tracking.sources.assign', { numberId: number.id, source: name }), 'assigning the number to a source');
    const caller = '+12025550177';
    await contact(h, caller);
    const { carrierId } = await ring(h, caller, number.number);
    await h.fakes.voice.hangup(carrierId);
    const sourceOfCall = async (want: string): Promise<string | null> => {
      let seen: string | null = null;
      for (let i = 0; i < 100; i++) {
        const { rows } = await h.pools.admin.query<{ source: string | null }>(
          "SELECT dims ->> 'source' AS source FROM metric_facts WHERE metric = 'call' AND dims ->> 'numberId' = $1 AND NOT deleted ORDER BY at DESC LIMIT 1",
          [number.id],
        );
        seen = rows[0]?.source ?? null;
        if (seen === want) return seen;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return seen;
    };
    expect(await sourceOfCall(name), 'the call counts under the source').toBe(name);
    const renamed = `spring ${name}`;
    ok(await rest(h).call('call-tracking.sources.update', { id: source.id, name: renamed }), 'renaming the source');
    expect(await sourceOfCall(renamed), 'the call follows the rename').toBe(renamed);
    const { rows } = await h.pools.migrator.query<{ id: string }>(
      'SELECT e.id FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id WHERE l.record_id = $1 ORDER BY e.at DESC, e.id DESC LIMIT 1',
      [source.id],
    );
    ok(await rest(h).call('activity-log.undo', { entryId: rows[0]?.id ?? '' }), 'undoing the rename');
    expect(await sourceOfCall(name), 'after the undo the call counts under the old name again').toBe(name);
  });
});

describe('a call the carrier dialled but never confirmed', () => {
  it('regression: calls.start retried under its operation after a carrier timeout dials the number again', async () => {
    const number = await buy(h, 'Acme');
    const carrier = h.fakes.carrierProvider as unknown as { call: (c: unknown) => Promise<unknown> };
    const real = carrier.call.bind(carrier);
    const to = `+1202555${String(3000 + (Date.now() % 6000)).padStart(4, '0')}`;
    const dialled = () => h.fakes.voice.calls.filter((c) => c.to === to).length;
    const operationId = randomUUID();
    carrier.call = async (c) => {
      await real(c);
      throw new Error('carrier request timed out');
    };
    const statusOf = (o: Awaited<ReturnType<ReturnType<typeof rest>['call']>>) => (o.ok ? (o.data as { status: string }).status : `refused ${code(o)}`);
    let first: string;
    try {
      first = statusOf(await rest(h).call('calls.start', { to, channelAccountId: number.id }, { operationId }));
    } finally {
      carrier.call = real;
    }
    const again = statusOf(await rest(h).call('calls.start', { to, channelAccountId: number.id }, { operationId }));
    expect({ first, again, dialled: dialled() }, 'the call the carrier never confirmed is kept queued, waiting for its report, and its retry answers it and dials nothing').toEqual({ first: 'queued', again: 'queued', dialled: 1 });
  });

  it('holds: a call the carrier confirms rings once, and its retry under the same operation dials nothing more', async () => {
    const number = await buy(h, 'Acme');
    const to = `+1202555${String(3000 + ((Date.now() + 7) % 6000)).padStart(4, '0')}`;
    const operationId = randomUUID();
    const placed = await rest(h).call('calls.start', { to, channelAccountId: number.id }, { operationId });
    await rest(h).call('calls.start', { to, channelAccountId: number.id }, { operationId });
    expect({ placed: placed.ok ? (placed.data as { status: string }).status : code(placed), dialled: h.fakes.voice.calls.filter((c) => c.to === to).length }).toEqual({ placed: 'ringing', dialled: 1 });
  });
});

describe('regulatory and A2P', () => {
  it("an Acme number cannot join Birch's approved campaign", async () => {
    await campaignOfAnotherSubAccountRefused(h);
  });

  it('a campaign waits for an approved brand, and a number joins only an approved campaign', async () => {
    const number = await buy(h, 'Acme');
    const brand = ok<{ id: string; status: string }>(
      await rest(h).call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName: 'Acme Early LLC', taxId: '12-3456789', address: ADDRESS, contact: { name: 'Pat', email: 'pat@example.com', phone: '+12025550161' } }),
      'registering a brand',
    );
    expect(brand.status).toBe('pending');
    expect(code(await rest(h).call('a2p-campaigns.create', { brandId: brand.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }))).toBe('invalid_input');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: 'Acme Early LLC' });
    const campaign = ok<{ id: string; status: string }>(await rest(h).call('a2p-campaigns.create', { brandId: brand.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }), 'registering a campaign');
    expect(campaign.status).toBe('pending');
    expect(code(await rest(h).call('phone-numbers.link-campaign', { id: number.id, campaignId: campaign.id }))).toBe('invalid_input');
    const draft = ok<{ id: string }>(await rest(h).call('a2p-campaigns.create', { brandId: brand.id, starter: 'customer-care', submit: false }), 'a draft campaign');
    expect(code(await rest(h).call('phone-numbers.link-campaign', { id: number.id, campaignId: draft.id }))).toBe('invalid_input');
  });

  it("another Sub-account's staff cannot change a number's emergency address, and only Account scope sets the 911 contacts", async () => {
    const number = await buy(h, 'Acme');
    const elsewhere = { lines: ['9 Far Road'], city: 'Austin', region: 'TX', postalCode: '73301', country: 'US' };
    expect(code(await rest(h, 'Birch Admin', 'Birch').call('phone-numbers.emergency-address.set', { id: number.id, address: elsewhere }))).toBe('not_found');
    expect(code(await rest(h, 'Owner of Juniper', 'Juniper').call('phone-numbers.emergency-address.set', { id: number.id, address: elsewhere }))).toBe('not_found');
    expect(code(await h.assistant('Birch Admin', { subAccount: 'Birch' }).driver('mcp').call('phone-numbers.emergency-address.set', { id: number.id, address: elsewhere }))).not.toBe('ok');
    const [kept] = (await objects(h, 'number')).filter((n) => n.id === number.id);
    expect((kept?.data['emergencyAddress'] as { address: unknown } | null)?.address).toEqual(ADDRESS);
    expect(code(await rest(h, 'Acme Admin', 'Acme').call('emergency-contacts.set', { userIds: [h.world.user('Acme Admin').id] }))).not.toBe('ok');
    expect(code(await rest(h, 'Owner of Juniper', null).call('emergency-contacts.set', { userIds: [h.world.user('Owner of Harbor').id] }))).not.toBe('ok');
    expect((await objects(h, 'emergency-contacts')).filter((c) => c.account_id === h.world.account('Harbor').id)).toEqual([]);
  });
});

describe('phone menu versions', () => {
  it("a menu cannot use another Sub-account's number or menu", async () => {
    const acme = await buy(h, 'Acme');
    const birch = await buy(h, 'Birch');
    expect(code(await rest(h).call('ivr.create', { numberId: birch.id, name: 'Stolen' }))).toBe('not_found');
    const theirs = ok<{ id: string }>(await rest(h, OWNER, 'Birch').call('ivr.create', { numberId: birch.id, name: 'Birch menu' }), 'a Birch menu');
    const mine = ok<{ id: string }>(await rest(h).call('ivr.create', { numberId: acme.id, name: 'Acme menu', menu: { options: [{ key: '1', target: { kind: 'menu', ivrId: theirs.id } }] } }), 'an Acme menu pointing at Birch');
    expect(code(await rest(h).call('ivr.publish', { id: mine.id }))).toBe('invalid_input');
  });

  it('regression: restoring a menu version puts back an option that rings a User who has left, unchecked', async () => {
    const number = await buy(h, 'Acme');
    const leaver = h.world.user('Acme User').id;
    const menu = ok<{ id: string }>(await rest(h).call('ivr.create', { numberId: number.id, name: 'Leaver menu', menu: { options: [{ key: '1', target: { kind: 'user', userId: leaver } }] } }), 'a menu ringing Acme User');
    ok(await rest(h).call('ivr.publish', { id: menu.id }), 'publishing version 1');
    ok(await rest(h).call('ivr.update', { id: menu.id, menu: { options: [{ key: '1', target: { kind: 'voicemail' } }] } }), 'pointing option 1 at voicemail');
    ok(await rest(h).call('ivr.publish', { id: menu.id }), 'publishing version 2');
    const acme = h.world.subAccount('Acme');
    await h.pools.admin.query('DELETE FROM user_reach WHERE user_id = $1 AND sub_account_id = $2', [leaver, acme.id]);
    try {
      const restored = await rest(h).call('ivr.versions.restore', { id: menu.id, version: 1 });
      const rung = await ring(h, '+12025550143', number.number);
      await h.fakes.voice.press(rung.carrierId, '1');
      const legs = carried(h, rung.carrierId).legs.map((l) => l.to);
      expect({ restored: code(restored), rings: legs.includes(`user:${leaver}`) }).toEqual({ restored: 'invalid_input', rings: false });
    } finally {
      await h.pools.admin.query('INSERT INTO user_reach (sub_account_id, account_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [acme.id, acme.accountId, leaver]);
    }
  });
});

describe('numbers verified for caller ID', () => {
  it('three wrong codes use up the call, a new call voids the old code, and a verified number never shows another Sub-account', async () => {
    await verifyNeedsTheSpokenCode(h);
  });

  it("regression: the Activity log shows a pending verification's code hash, so the number is verified without the call", async () => {
    const owned = '+12025550155';
    const started = ok<{ id: string; status: string }>(await rest(h).call('verified-numbers.create', { number: owned }), 'starting a verification');
    const log = ok(await rest(h).call('activity-log.list', { recordId: started.id }), 'reading the Activity log');
    const hashes = valuesAt(log, 'codeHash');
    const guessed = hashes[0] === undefined ? '000000' : (crack(hashes[0]) ?? '000000');
    const tried = await rest(h).call('verified-numbers.verify', { id: started.id, code: guessed });
    expect({ hashesShown: hashes.length, verified: tried.ok && (tried.data as { status: string }).status === 'verified' }).toEqual({ hashesShown: 0, verified: false });
  });

  it('regression: twelve wrong codes sent at once for one number hang past 30 seconds', async () => {
    const phone = `+1312555${String(7000 + (Date.now() % 2000)).padStart(4, '0')}`;
    const started = ok<{ id: string }>(await rest(h).call('verified-numbers.create', { number: phone }), 'starting a verification');
    const spoken = h.fakes.carrier.code(phone);
    const wrong = spoken === '111111' ? '222222' : '111111';
    const all = Promise.all(Array.from({ length: 12 }, () => rest(h).call('verified-numbers.verify', { id: started.id, code: wrong })));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'timed out'>((resolve) => {
      timer = setTimeout(() => resolve('timed out'), 30_000);
    });
    const raced = await Promise.race([all, late]);
    clearTimeout(timer);
    expect(raced === 'timed out' ? 'timed out' : 'answered', 'twelve wrong codes at once all answer within 30 seconds').toBe('answered');
    if (raced !== 'timed out') expect(raced.map((o) => code(o)), 'each wrong code is refused').toEqual(Array.from({ length: 12 }, () => 'invalid_input'));
    expect(code(await rest(h).call('verified-numbers.verify', { id: started.id, code: spoken })), 'the right code after them: the call is used up').toBe('invalid_input');
  }, 120_000);
});

describe('the carrier asked holding no transaction', () => {
  async function openTransactions(): Promise<number> {
    const { rows } = await h.pools.admin.query<{ n: number }>(
      "SELECT count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'",
    );
    return rows[0]?.n ?? -1;
  }

  async function heldOpen(): Promise<number> {
    let fewest = await openTransactions();
    for (let look = 1; look < 8 && fewest > 0; look++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      fewest = Math.min(fewest, await openTransactions());
    }
    return fewest;
  }

  async function watching<T>(method: 'search' | 'restore', fn: (seen: number[]) => Promise<T>): Promise<T> {
    const seen: number[] = [];
    const port = h.fakes.carrierProvider as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = port[method];
    if (!original) throw new Error(`the fake carrier has no ${method}`);
    port[method] = async (...args: unknown[]) => {
      seen.push(await heldOpen());
      return original.apply(port, args);
    };
    try {
      return await fn(seen);
    } finally {
      port[method] = original;
    }
  }

  it('regression: phone-numbers.search asks the carrier with no transaction of ours open', async () => {
    await watching('search', async (seen) => {
      const found = ok<{ numbers: unknown[] }>(await rest(h).call('phone-numbers.search', { country: 'US', areaCode: '202' }), 'searching');
      expect(found.numbers.length, 'the carrier offers numbers').toBeGreaterThan(0);
      expect(seen, 'the carrier is asked, each time with no transaction left open').toEqual(seen.map(() => 0));
      expect(seen.length).toBeGreaterThan(0);
    });
  });

  it('regression: undoing a release asks the carrier with no transaction of ours open, and the number is back at the carrier and ours', async () => {
    const number = await buy(h, 'Acme');
    const released = await rest(h).call('phone-numbers.release', { id: number.id });
    const entryId = released.ok ? released.operation?.entryId : undefined;
    expect(entryId, `the release leaves an entry to undo: ${JSON.stringify(released).slice(0, 300)}`).toBeTruthy();
    await watching('restore', async (seen) => {
      const undone = await rest(h).call('activity-log.undo', { entryId: entryId ?? '' });
      expect(undone.ok, `the undo succeeds: ${JSON.stringify(undone).slice(0, 400)}`).toBe(true);
      expect(seen, 'the carrier is asked once, with no transaction left open').toEqual([0]);
    });
    expect(h.fakes.carrier.numbers.filter((n) => n.number === number.number).at(-1)?.status, 'the carrier holds it again').toBe('active');
    const after = ok<{ numbers: { id: string; status: string }[] }>(await rest(h).call('phone-numbers.list', {}), 'listing the numbers');
    expect(after.numbers.find((n) => n.id === number.id)?.status, 'it is ours again').toBe('active');
  }, 3 * 60_000);

  it("an undone release connects the number's SMS Channel account again", async () => {
    const number = await buy(h, 'Acme');
    const live = async () => {
      const listed = ok<{ channelAccounts: { address: string | null; status: string; disconnectedAt: string | null }[] }>(await rest(h, 'Acme Admin').call('channel-accounts.list', { includeDisconnected: true }), "listing Acme's Channel accounts");
      return listed.channelAccounts.filter((c) => c.address === number.number && c.disconnectedAt === null && c.status !== 'disconnected').length;
    };
    expect(await live(), 'the bought number has a connected SMS Channel account').toBeGreaterThan(0);
    const released = await rest(h).call('phone-numbers.release', { id: number.id });
    const entryId = released.ok ? released.operation?.entryId : undefined;
    expect(entryId, 'the release leaves an entry to undo').toBeTruthy();
    expect(await live(), 'releasing it disconnects its Channel account').toBe(0);
    const undone = await rest(h).call('activity-log.undo', { entryId: entryId ?? '' });
    expect(undone.ok, `the Owner's undo succeeds: ${JSON.stringify(undone).slice(0, 300)}`).toBe(true);
    expect(await live(), 'after the undo its Channel account is connected again').toBeGreaterThan(0);
  }, 3 * 60_000);

  it('an undo of a release the caller may not make asks the carrier nothing', async () => {
    const number = await buy(h, 'Acme');
    const released = await rest(h).call('phone-numbers.release', { id: number.id });
    const entryId = released.ok ? released.operation?.entryId : undefined;
    expect(entryId).toBeTruthy();
    await watching('restore', async (seen) => {
      const undone = await h.as('Kim', { subAccount: 'Acme' }).driver('rest').call('activity-log.undo', { entryId: entryId ?? '' });
      expect(undone.ok, `Kim may not undo it: ${JSON.stringify(undone).slice(0, 300)}`).toBe(false);
      expect(seen, 'the carrier is never asked').toEqual([]);
    });
  }, 3 * 60_000);
});

describe('a commit lost after the carrier answered', () => {
  const said = (o: Awaited<ReturnType<ReturnType<typeof rest>['call']>>) => (o.ok ? 'ok' : `refused ${code(o)}: ${o.error.message}`);

  it('regression: phone-numbers.buy retried with the same operation id after the carrier sold the number is refused as no longer offered, though the carrier holds it for us: it should add it once, the carrier selling it once', async () => {
    const number = fresh();
    const operationId = randomUUID();
    h.loseCommit('phone-numbers.buy');
    const first = await rest(h).call('phone-numbers.buy', { number, emergencyAddress: ADDRESS }, { operationId });
    expect(first.ok, 'the first call fails: its commit is lost').toBe(false);
    const again = await rest(h).call('phone-numbers.buy', { number, emergencyAddress: ADDRESS }, { operationId });
    const sold = h.fakes.carrier.numbers.filter((n) => n.number === number);
    const ours = ok<{ numbers: { number: string; status: string }[] }>(await rest(h).call('phone-numbers.list', {}), 'listing the numbers').numbers.filter((n) => n.number === number);
    const seen = { again: said(again), sold: sold.map((n) => n.status), ours: ours.map((n) => n.status) };
    expect(seen, `the retry adds it once, as the carrier sold it once: ${JSON.stringify(seen)}`).toEqual({ again: 'ok', sold: ['active'], ours: ['active'] });
  });

  it('holds: calls.transfer and calls.add-participant retried with the same operation id dial the leg once', async () => {
    const number = await buy(h, 'Acme');
    const phone = fresh();
    await contact(h, phone);
    for (const [tool, leg] of [['calls.transfer', fresh()], ['calls.add-participant', fresh()]] as const) {
      const { placed, carrierCall } = await startCall({ to: phone, channelAccountId: number.id });
      await h.fakes.voice.answer(carrierCall.id);
      const input = tool === 'calls.transfer' ? { id: placed.id, to: { number: leg } } : { id: placed.id, number: leg };
      const operationId = randomUUID();
      h.loseCommit(tool);
      const first = await rest(h).call(tool, input, { operationId });
      expect(first.ok, `${tool}: the first call fails, its commit lost`).toBe(false);
      const again = await rest(h).call(tool, input, { operationId });
      const call = h.fakes.voice.calls.find((c) => c.id === carrierCall.id);
      const dialled = (call?.controls ?? []).filter((c) => c.kind === 'leg' && c.leg.to === leg).length + h.fakes.voice.calls.filter((c) => c.to === leg && c.direction === 'outbound').length;
      expect({ again: said(again), dialled }, `${tool}: the retry dials the leg once`).toEqual({ again: 'ok', dialled: 1 });
      await h.fakes.voice.hangup(carrierCall.id);
    }
  });

  it('holds: voicemail-drops.send retried with the same operation id leaves one drop', async () => {
    const number = await buy(h, 'Acme');
    const phone = fresh();
    const contactId = await contact(h, phone);
    ok(
      await rest(h, 'Acme Admin').call('consent.record', { contactId, destination: { phone }, channel: 'call', purpose: 'informational:reminder', source: 'signed-form', wording: 'I agree to prerecorded reminder calls from Acme.' }),
      'recording consent to prerecorded calls',
    );
    const recording = ok<{ id: string }>(await rest(h).call('voicemail-drops.recordings.create', { name: 'Reminder', script: 'Hi, this is Acme with a reminder of your visit.' }), 'saving a drop recording');
    const input = { contactId, recordingId: recording.id, channelAccountId: number.id, purpose: 'informational:reminder' };
    const operationId = randomUUID();
    h.loseCommit('voicemail-drops.send');
    const first = await rest(h).call('voicemail-drops.send', input, { operationId });
    expect(first.ok, 'the first call fails: its commit is lost').toBe(false);
    const again = await rest(h).call('voicemail-drops.send', input, { operationId });
    const left = h.fakes.voice.calls.filter((c) => c.drop && c.to === phone).length;
    expect({ again: said(again), left }, 'the retry leaves one drop').toEqual({ again: 'ok', left: 1 });
  });

  it('regression: verified-numbers.create retried with the same operation id after its commit was lost answers internal: it should answer the verification, the carrier calling once', async () => {
    const line = fresh();
    const operationId = randomUUID();
    h.loseCommit('verified-numbers.create');
    const first = await rest(h).call('verified-numbers.create', { number: line }, { operationId });
    expect(first.ok, 'the first call fails: its commit is lost').toBe(false);
    const again = await rest(h).call('verified-numbers.create', { number: line }, { operationId });
    const calls = h.fakes.voice.calls.filter((c) => c.from === 'carrier' && c.to === line).length;
    expect({ again: said(again), calls }, `the retry places one verification call: ${JSON.stringify({ again: said(again), calls })}`).toEqual({ again: 'ok', calls: 1 });
  });
});
