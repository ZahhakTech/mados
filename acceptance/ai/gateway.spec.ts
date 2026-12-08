// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { OWN_MODEL_PROVIDERS } from '../../tests/src/fakes-ai.ts';
import {
  AI, KIM, LEE, USER, aiReservationIds, aiUsage, aiUsageUntil, answered, ask, charged, lastLogged, mark, neverSent, newSince, reservationsSince, script, sent, settleUsage, sum, BUDGET_FORMS,
} from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { scopedKey } from '../_support/platform.ts';
import { ADMIN, OWNER, R, ada, call, done, field, mentions, refused, rest, userId, withRole } from '../_support/steps.ts';
import { withEmptyWallet } from '../_support/wallet.ts';

const LONG = 'Ada called about the gold plan and asked whether she can pay monthly, and whether the price includes the onboarding call. '.repeat(12);
const SHORT = 'Ada asked about monthly payment for the gold plan and the onboarding call.';
const DRAFT = ['contacts.create', 'records.notes.create', 'wallet.topups.create', 'wallet.usage.list'] as const;
const RESERVATIONS = ['wallet.reservations.get'] as const;

export const uses: BindingFile['uses'] = {
  'ai.gateway.call.ac1': [...DRAFT],
  'ai.gateway.call.ac2': ['keys.create', 'wallet.usage.list'],
  'ai.gateway.call.ac3': [...DRAFT, ...RESERVATIONS],
  'ai.gateway.call.ac4': [...DRAFT],
  'ai.gateway.call.ac6': [...DRAFT, 'custom-fields.create', 'custom-fields.list'],
  'ai.gateway.call.ac7': [...DRAFT],
  'ai.gateway.call.ac8': [...DRAFT, 'ai.settings.get', 'ai.own-keys.connect', 'ai.own-keys.disconnect'],
  'ai.gateway.call.ac9': ['contacts.create', 'contacts.get', 'wallet.topups.create', 'assistant.messages.send', ...RESERVATIONS],
  'ai.gateway.call.ac10': ['contacts.create', 'records.notes.create', 'wallet.usage.list'],
};

export const pending: BindingFile['pending'] = {
  'ai.gateway.call.ac5':
    "needs Harbor's Residency profile set to a strict 'EU only' one, which needs a second regional cell, which is not built; the fake model's EU regions are EU_REGIONS in tests/src/fakes-ai.ts, ready for the binding",
};

async function adaWithNote(h: Parameters<typeof ada>[0], expect: Parameters<typeof ada>[1]) {
  const a = await ada(h, expect);
  const note = await done(expect, rest(h, OWNER), R.NoteCreate, { recordIds: [a.id], body: LONG }, 'a long note on Ada');
  return { a, note };
}

const operations = (events: readonly { opId: string }[]): number => new Set(events.map((u) => u.opId)).size;

export default {
  'ai.gateway.call.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const { a, note } = await adaWithNote(h, expect);
    const before = await aiUsage(h, expect);
    const m = mark(h);
    script(h, [{ text: SHORT, usage: { input: 1234, output: 56 } }]);
    const out = await done(expect, rest(h, USER), AI.TextDraft, { action: 'shorter', text: note.body, recordId: a.id }, 'shortening the note');
    expect.equal(out.suggestion, SHORT, 'the shorter text appears');
    const calls = answered(h, m);
    expect.equal(calls.length, 1, 'one model call');
    expect.ok(calls[0]?.prompt.includes(LONG.slice(0, 60)), 'the model got the note to shorten');
    expect.ok((out.usage.cost?.amountMicros ?? 0) > 0, `the draft shows its cost: ${JSON.stringify(out.usage)}`);
    const events = newSince(await aiUsageUntil(h, expect, (e) => charged(newSince(e, before)).length > 0, 'the AI charge settling'), before);
    expect.equal(operations(charged(events)), 1, `one AI charge settles in Acme's Wallet: ${JSON.stringify(events)}`);
    const entry = await lastLogged(h, 'ai.text.draft', 'the draft');
    expect.equal([entry.principalKind, entry.principalId], ['user', userId(h, USER)], 'the Activity log names Sam');
    for (const word of [calls[0]?.model ?? 'the model', '1234', '56', String(out.usage.cost?.amountMicros ?? 'the cost')]) {
      expect.ok(entry.text.includes(word), `the Activity log entry names the model, tokens and cost ("${word}"): ${entry.text.slice(0, 600)}`);
    }
  },

  'ai.gateway.call.ac2': async ({ h, expect }) => {
    const key = await scopedKey(h, expect, { contacts: ['view', 'create', 'edit'] });
    const before = await aiUsage(h, expect);
    const m = mark(h);
    const outcome = await call(key.driver, AI.TextDraft, { action: 'draft', brief: 'A welcome text for new members.' });
    const message = refused(expect, outcome, 'forbidden', 'a draft through REST by an App without the AI scope');
    mentions(expect, message, ['ai'], 'the refusal names the missing scope');
    expect.equal(sent(h, m).length, 0, 'no model is called');
    await settleUsage();
    expect.equal(newSince(await aiUsage(h, expect), before).length, 0, 'nothing is charged');
  },

  'ai.gateway.call.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    const { a, note } = await adaWithNote(h, expect);
    const reservedBefore = await aiReservationIds(h);
    const before = await aiUsage(h, expect);
    script(h, []);
    h.fakes.ai.outage('all');
    try {
      const outcome = await call(rest(h, USER), AI.TextDraft, { action: 'shorter', text: note.body, recordId: a.id });
      const message = refused(expect, outcome, 'internal', 'every approved region fails');
      mentions(expect, message, ['could not', 'try again'], 'the message says AI could not answer and to try again');
    } finally {
      h.fakes.ai.restore();
    }
    const held = await reservationsSince(h, expect, reservedBefore);
    expect.ok(held.length > 0, 'the gateway reserved before calling');
    for (const r of held) {
      expect.ok(r.state !== 'held' && r.state !== 'unknown', `the reservation is released, not ${r.state}`);
      expect.equal(r.slice?.settled.amountMicros ?? 0, 0, 'nothing of it is settled');
    }
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
  },

  'ai.gateway.call.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    const { a, note } = await adaWithNote(h, expect);
    const before = await aiUsage(h, expect);
    const m = mark(h);
    script(h, [{ text: SHORT }]);
    h.fakes.ai.failNext(1);
    const out = await done(expect, rest(h, USER), AI.TextDraft, { action: 'shorter', text: note.body, recordId: a.id }, 'shortening the note');
    expect.equal(out.suggestion, SHORT, 'the text appears');
    const attempts = sent(h, m);
    expect.equal(attempts.map((c) => c.result), ['unavailable', 'answered'], 'the first try fails and the retry answers');
    expect.ok(attempts[0]?.region !== attempts[1]?.region, `the retry is in another region: ${attempts.map((c) => c.region).join(', ')}`);
    expect.equal(attempts[0]?.requestId, attempts[1]?.requestId, 'the retry is the same request');
    const events = newSince(await aiUsageUntil(h, expect, (e) => charged(newSince(e, before)).length > 0, 'the AI charge settling'), before);
    await settleUsage();
    expect.equal(operations(charged(newSince(await aiUsage(h, expect), before))), 1, `Acme is charged once: ${JSON.stringify(events)}`);
  },

  'ai.gateway.call.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    await field(h, expect, 'Budget');
    const a = await ada(h, expect, { fields: { budget: 5000 }, ownerId: userId(h, KIM) });
    script(h, [{ text: 'Ada Lovelace is a lead with a budget of 5,000.' }, { text: 'Ada Lovelace is a lead.' }]);
    const sams = await done(expect, rest(h, USER), AI.TextDraft, { action: 'summarise', recordId: a.id }, 'Sam summarising Ada');
    expect.ok(sams.suggestion.includes('5,000'), 'Sam, who sees the Budget, got his summary');
    await withRole(h, KIM, 'assigned', async () => {
      const m = mark(h);
      const kims = await done(expect, rest(h, KIM), AI.TextDraft, { action: 'summarise', recordId: a.id }, 'Kim summarising Ada');
      expect.equal(kims.usage.cached, false, "Kim's summary is not taken from Sam's cached answer");
      expect.equal(answered(h, m).length, 1, "Kim's summary is a model call of its own");
      for (const form of BUDGET_FORMS) expect.ok(!kims.suggestion.includes(form), `Kim's summary has no Budget value: ${kims.suggestion}`);
      neverSent(h, expect, m, BUDGET_FORMS, "Kim's request");
    });
  },

  'ai.gateway.call.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    const brief = 'A short welcome text for new members.';
    const acmes = `Welcome to the club, from all of us (${Date.now().toString(36)}).`;
    script(h, [{ text: acmes }, { text: 'Welcome, and thank you for joining.' }]);
    await done(expect, rest(h, USER), AI.TextDraft, { action: 'draft', brief }, 'Sam drafting in Acme');
    const before = await aiUsage(h, expect, 'Birch');
    const m = mark(h);
    const lees = await done(expect, rest(h, LEE, 'Birch'), AI.TextDraft, { action: 'draft', brief }, 'Lee drafting in Birch');
    expect.equal(lees.usage.cached, false, "nothing from Acme's request is reused");
    expect.ok(lees.suggestion !== acmes, "Lee does not get Acme's answer");
    const calls = answered(h, m);
    expect.equal(calls.length, 1, 'Birch makes its own model call');
    expect.equal(calls[0]?.subAccountId, h.world.subAccount('Birch').id, 'the call is for Birch');
    expect.ok(!(calls[0]?.prompt ?? '').includes(acmes), "Acme's answer never reaches Birch's call");
    const events = newSince(await aiUsageUntil(h, expect, (e) => charged(newSince(e, before)).length > 0, "Birch's charge settling", 'Birch'), before);
    expect.equal(operations(charged(events)), 1, 'Birch is charged for its own call');
  },

  'ai.gateway.call.ac8': async ({ h, expect }) => {
    await funded(h, expect);
    const provider = OWN_MODEL_PROVIDERS[0];
    const apiKey = h.fakes.ai.ownKey(provider);
    const admin = rest(h, ADMIN);
    const wording = (await done(expect, admin, AI.SettingsGet, {}, 'reading AI settings')).ownKeyWording.version;
    await done(expect, admin, AI.OwnKeyConnect, { provider, apiKey, wordingVersion: wording }, "connecting Acme's own key");
    try {
      const { a, note } = await adaWithNote(h, expect);
      const before = await aiUsage(h, expect);
      const m = mark(h);
      script(h, [{ text: SHORT }]);
      const out = await done(expect, rest(h, USER), AI.TextDraft, { action: 'shorter', text: note.body, recordId: a.id }, 'shortening the note');
      expect.equal(out.suggestion, SHORT, 'the text appears');
      const calls = answered(h, m);
      expect.equal(calls.map((c) => [c.provider, c.key, c.apiKey]), [[provider, 'own', apiKey]], "the call goes to Acme's provider with Acme's key");
      expect.ok(out.usage.ownKey && out.usage.cost === null, `no model charge from us: ${JSON.stringify(out.usage)}`);
      await settleUsage();
      expect.equal(charged(newSince(await aiUsage(h, expect), before)).filter((u) => (u.charge?.amountMicros ?? 0) > 0).length, 0, "Acme's Wallet shows no model charge from us");
      const entry = await lastLogged(h, 'ai.text.draft', 'the draft');
      expect.ok(/own[ _-]?key/i.test(entry.text), `the Activity log says the call used Acme's own key: ${entry.text.slice(0, 600)}`);
    } finally {
      await done(expect, admin, AI.OwnKeyDisconnect, {}, 'switching Acme back to our models');
    }
  },

  'ai.gateway.call.ac9': async ({ h, expect }) => {
    await funded(h, expect);
    const a = await ada(h, expect);
    const reservedBefore = await aiReservationIds(h);
    const m = mark(h);
    script(h, [{ tool: 'contacts.get', input: { id: a.id } }, { text: 'Ada Lovelace is in Acme.' }]);
    await ask(h, expect, 'Where is Ada from?', { context: { screen: 'contact', recordId: a.id } });
    expect.equal(answered(h, m).length, 2, 'the answer uses two model calls');
    const held = await reservationsSince(h, expect, reservedBefore);
    expect.ok(held.length > 0, 'the Wallet reserved before the calls');
    const reserved = sum(held.map((r) => r.slice?.reserved.amountMicros ?? 0));
    const settled = sum(held.map((r) => r.slice?.settled.amountMicros ?? 0));
    const released = sum(held.map((r) => r.slice?.released.amountMicros ?? 0));
    expect.ok(settled > 0, 'the 2 calls used are settled');
    expect.ok(released > 0 && reserved > settled, `what a third call would have cost is released (reserved ${reserved}, settled ${settled}, released ${released})`);
    for (const r of held) expect.ok(r.state === 'settled', `each reservation is closed, not ${r.state}`);
  },

  'ai.gateway.call.ac10': async ({ h, expect }) => {
    const { a, note } = await adaWithNote(h, expect);
    const before = await aiUsage(h, expect);
    const m = mark(h);
    await withEmptyWallet(h, async () => {
      const outcome = await call(rest(h, USER), AI.TextDraft, { action: 'shorter', text: note.body, recordId: a.id });
      const message = refused(expect, outcome, 'quota_exceeded', 'a draft the Wallet cannot cover');
      mentions(expect, message, ['paused', 'wallet'], 'the message says AI is paused until the Wallet is funded');
    });
    expect.equal(sent(h, m).length, 0, 'no model is called');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
  },
} satisfies Bindings;
