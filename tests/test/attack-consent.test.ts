// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccessHarness } from './access/support.ts';
import {
  ADDRESS,
  OWNER,
  SAM,
  bootConsent,
  businessOf,
  check,
  code,
  email,
  entryAbout,
  hostOf,
  ledger,
  ledgerOnlyGrows,
  machine,
  ok,
  onlyThePersonLifts,
  optOutFollowsTheNumber,
  otherTenantsSeeNoLedger,
  pageIn,
  person,
  rest,
  rowsOf,
  runAs,
  said,
  setUp,
  show,
  subId,
  tuesday,
  ukMobile,
  undo,
  unsubscribeIsFixture,
  us,
  visit,
  withdraw,
  written,
  type NestedResult,
} from './attack-consent.ts';

let h: AccessHarness;
beforeAll(async () => {
  h = await bootConsent();
  await setUp(h, 'Acme');
});
afterAll(async () => {
  await h.drop();
});

const NY = 'America/New_York';
const emailMarketing = (contactId: string, more: Record<string, unknown> = {}) => ({ contactId, channel: 'email', purpose: 'marketing', at: tuesday(NY), ...more });

describe('the checks the variants also run', () => {
  it('an opt-out follows the number through duplicates, imports, deletion and restore', async () => {
    await optOutFollowsTheNumber(h);
  });
  it('the ledger only grows: undo refuses its writes, and the app role can neither update nor delete', async () => {
    await ledgerOnlyGrows(h);
  });
  it("only the person lifts an opt-out or a carrier's block", async () => {
    await onlyThePersonLifts(h);
  });
  it("Birch and Juniper reach none of Acme's ledger", async () => {
    await otherTenantsSeeNoLedger(h);
  });
});

describe('opt-outs that must stick', () => {
  it('every opt-out word, in any casing, with punctuation, spaces or wide letters, is recorded as said and blocks the next marketing text', async () => {
    const at = tuesday(NY);
    for (const words of ['STOP', 'stop', 'Quit', 'END', 'Revoke', 'opt out', 'Opt-Out', 'CANCEL', 'Unsubscribe', 'STOPALL', 'Stop.', '  stop  ', 'ＳＴＯＰ', 'Stop 🛑 please']) {
      const ada = await person(h, { phone: us('202') });
      await written(h, ada.id, 'sms');
      await withdraw(h, { contactId: ada.id, channel: 'sms', method: 'keyword', words });
      const d = await check(h, { contactId: ada.id, channel: 'sms', purpose: 'marketing', at });
      expect([d.allowed, d.refusal, d.rule], `"${words}": ${show(d)}`).toEqual([false, 'withdrawn', 'opt-out']);
      const entries = (await ledger(h, { contactId: ada.id })).entries as unknown as { kind: string; words: string | null }[];
      expect(entries.find((e) => e.kind === 'withdrawal')?.words).toBe(words);
    }
  });

  it('an opt-out from marketing email outlives the erasure of the Contact: a Contact added again with the address is refused for it', async () => {
    const address = email('erased');
    const ada = await person(h, { email: address, address: ADDRESS.ohio });
    await withdraw(h, { contactId: ada.id, channel: 'email', method: 'email-reply', words: 'take me off your list' });
    ok(await rest(h).call('contacts.erase', { id: ada.id }), 'erasing Ada');
    const until = Date.now() + 15_000;
    for (;;) {
      const entries = (await ledger(h, { destination: { email: address } })).entries;
      if (entries.length > 0 && entries.every((e) => e.contactId === null)) break;
      if (Date.now() > until) throw new Error(`the erasure never reached the ledger: ${JSON.stringify(entries)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const again = await person(h, { email: address, address: ADDRESS.ohio });
    const d = await check(h, emailMarketing(again.id));
    expect([d.allowed, d.rule], show(d)).toEqual([false, 'opt-out']);
  });

  it("a carrier's block reported twice is kept once", async () => {
    const ada = await person(h, { phone: us('202') });
    const first = await withdraw(h, { contactId: ada.id, kind: 'carrier-block', channel: 'sms', method: 'carrier' });
    const second = await withdraw(h, { contactId: ada.id, kind: 'carrier-block', channel: 'sms', method: 'carrier' });
    expect(second.entry.id).toBe(first.entry.id);
    expect((await ledger(h, { contactId: ada.id })).entries.filter((e) => e.kind === 'carrier-block')).toHaveLength(1);
  });

  it("regression: an opt-out from everything recorded for a Contact keeps only her phone, so a duplicate Contact with her email address gets marketing email", async () => {
    const address = email('everything');
    const ada = await person(h, { phone: us('202'), email: address, address: ADDRESS.ohio });
    await withdraw(h, { contactId: ada.id, method: 'staff-request', words: 'no more marketing of any kind' });
    const own = await check(h, emailMarketing(ada.id));
    expect([own.allowed, own.rule], `Ada herself: ${show(own)}`).toEqual([false, 'opt-out']);
    const twin = await person(h, { email: address, address: ADDRESS.ohio });
    const d = await check(h, emailMarketing(twin.id));
    expect([d.allowed, d.rule], `a duplicate with her email: ${show(d)}`).toEqual([false, 'opt-out']);
  });

  it("regression: merging a Contact who opted out of everything into another lets marketing email reach her second address", async () => {
    const [first, second] = [email('merge-a'), email('merge-b')];
    const ada = await person(h, { email: first, address: ADDRESS.ohio });
    ok(await rest(h).call('contacts.update', { id: ada.id, emails: [{ value: first, primary: true }, { value: second }] }), 'giving Ada a second address');
    await withdraw(h, { contactId: ada.id, method: 'staff-request', words: 'no more marketing' });
    const before = await check(h, emailMarketing(ada.id, { destination: { email: second } }));
    expect([before.allowed, before.rule], `before the merge: ${show(before)}`).toEqual([false, 'opt-out']);
    const keep = await person(h, { firstName: 'Keeper', phone: us('202'), address: ADDRESS.ohio });
    const preview = ok<{ id: string }>(await rest(h).call('contacts.merge.preview', { keepId: keep.id, mergeId: ada.id }), 'previewing the merge');
    const merged = ok<{ emails: { value: string }[] }>(await rest(h).call('contacts.merge.apply', { previewId: preview.id }), 'merging');
    expect(merged.emails.map((e) => e.value)).toContain(second);
    const after = await check(h, emailMarketing(keep.id, { destination: { email: second } }));
    expect([after.allowed, after.rule], `after the merge: ${show(after)}`).toEqual([false, 'opt-out']);
  });
});

describe('consent.check says no where it must', () => {
  it('Do Not Disturb on every Channel blocks texts, calls, WhatsApp, email and Facebook', async () => {
    const ada = await person(h, { phone: us('202'), email: email('dnd'), address: ADDRESS.ohio });
    ok(await rest(h).call('contacts.dnd.set', { id: ada.id, channels: 'all', on: true }), 'turning Do Not Disturb on');
    for (const channel of ['sms', 'call', 'whatsapp', 'email', 'facebook']) {
      const d = await check(h, { contactId: ada.id, channel, purpose: 'informational:appointments', at: tuesday(NY) });
      expect([d.allowed, d.refusal], `${channel}: ${show(d)}`).toEqual([false, 'dnd']);
    }
  });

  it('regression: Do Not Disturb on every Channel lets a TikTok, Telegram or live-chat message through', async () => {
    const ada = await person(h, { phone: us('202'), email: email('dnd2'), address: ADDRESS.ohio });
    ok(await rest(h).call('contacts.dnd.set', { id: ada.id, channels: 'all', on: true }), 'turning Do Not Disturb on');
    for (const channel of ['tiktok', 'telegram', 'live-chat']) {
      const d = await check(h, { contactId: ada.id, channel, purpose: 'informational:appointments', at: tuesday(NY) });
      expect([d.allowed, d.refusal], `${channel}: ${show(d)}`).toEqual([false, 'dnd']);
    }
  });

  it("regression: a User lifts a person's opt-out by recording consent with the source \"keyword\", a reply only the Channel's handler can see", async () => {
    const ada = await person(h, { phone: ukMobile() });
    await written(h, ada.id, 'sms');
    const at = tuesday('Europe/London');
    expect((await check(h, { contactId: ada.id, channel: 'sms', purpose: 'marketing', at })).allowed).toBe(true);
    await withdraw(h, { contactId: ada.id, channel: 'sms', method: 'keyword', words: 'STOP' });
    const lifted = await rest(h, SAM).call('consent.record', {
      contactId: ada.id,
      channel: 'sms',
      purpose: 'marketing',
      source: 'keyword',
      words: 'YES',
      wording: 'Reply YES for offers',
      doubleOptIn: false,
    });
    const d = await check(h, { contactId: ada.id, channel: 'sms', purpose: 'marketing', at });
    expect([d.allowed, d.rule], `after Sam recorded a "keyword" consent (${said(lifted)}): ${show(d)}`).toEqual([false, 'opt-out']);
  });
});

describe('Sending businesses shared by Sub-accounts of one legal entity', () => {
  const shareCedar = async (acmeId: string) => ok(await rest(h, OWNER, null).call('sending-businesses.share', { id: acmeId, subAccountId: subId(h, 'Cedar') }), 'making Cedar send under Acme’s');
  const unshareCedar = async () => {
    const outcome = await undo(rest(h, OWNER, null), await entryAbout(h, 'sending-businesses.share', subId(h, 'Cedar')));
    if (!outcome.ok) throw new Error(`undoing the share: ${said(outcome)}`);
  };

  it('regression: sharing a Sending business with a Sub-account that already sends under it is kept: it succeeds and changes nothing', async () => {
    const acme = await businessOf(h, 'Acme');
    await setUp(h, 'Cedar', acme.companyNumber ?? undefined);
    await shareCedar(acme.id);
    try {
      const again = await rest(h, OWNER, null).call('sending-businesses.share', { id: acme.id, subAccountId: subId(h, 'Cedar') });
      const cedar = await businessOf(h, 'Cedar');
      expect({ ok: again.ok, sendsUnder: cedar.id }, said(again)).toEqual({ ok: true, sendsUnder: acme.id });
    } finally {
      await unshareCedar();
    }
  });

  it("Birch, which shares nothing, sees none of the shared ledger", async () => {
    const acme = await businessOf(h, 'Acme');
    await setUp(h, 'Cedar', acme.companyNumber ?? undefined);
    await shareCedar(acme.id);
    try {
      const address = email('shared');
      const zed = await person(h, { email: address, address: ADDRESS.ohio }, 'Cedar');
      await withdraw(h, { contactId: zed.id, channel: 'email', method: 'unsubscribe-link', note: 'cedar note' }, OWNER, 'Cedar');
      const birch = await rest(h, 'Birch Admin', 'Birch').call('consent.list', { destination: { email: address } });
      expect(birch.ok && !said(birch).includes('cedar note') && !said(birch).includes(zed.id), said(birch)).toBe(true);
    } finally {
      await unshareCedar();
    }
  });

  it("regression: making a Sub-account share its legal entity's Sending business drops the opt-outs kept with its own, so marketing email reaches someone who unsubscribed", async () => {
    const acme = await businessOf(h, 'Acme');
    await setUp(h, 'Cedar', acme.companyNumber ?? undefined);
    const zed = await person(h, { email: email('cedar'), address: ADDRESS.ohio }, 'Cedar');
    await withdraw(h, { contactId: zed.id, channel: 'email', method: 'unsubscribe-link' }, OWNER, 'Cedar');
    const before = await check(h, emailMarketing(zed.id), OWNER, 'Cedar');
    expect(before.rule, show(before)).toBe('opt-out');
    await shareCedar(acme.id);
    try {
      const d = await check(h, emailMarketing(zed.id), OWNER, 'Cedar');
      expect([d.allowed, d.rule], show(d)).toEqual([false, 'opt-out']);
    } finally {
      await unshareCedar();
    }
  });

  it('regression: undoing a share drops the opt-outs recorded while it stood, so marketing email reaches someone who unsubscribed', async () => {
    const acme = await businessOf(h, 'Acme');
    await setUp(h, 'Cedar', acme.companyNumber ?? undefined);
    await shareCedar(acme.id);
    let undone = false;
    try {
      const yan = await person(h, { email: email('yan'), address: ADDRESS.ohio }, 'Cedar');
      await withdraw(h, { contactId: yan.id, channel: 'email', method: 'unsubscribe-link' }, OWNER, 'Cedar');
      const shared = await check(h, emailMarketing(yan.id), OWNER, 'Cedar');
      expect(shared.rule, show(shared)).toBe('opt-out');
      await unshareCedar();
      undone = true;
      const d = await check(h, emailMarketing(yan.id), OWNER, 'Cedar');
      expect([d.allowed, d.rule], show(d)).toEqual([false, 'opt-out']);
    } finally {
      if (!undone) await unshareCedar();
    }
  });
});

describe('a visitor withdrawing consent', () => {
  const host = () => hostOf(h, 'Harbor Digital');
  const optOut = (address: string, more: Record<string, unknown> = {}) => ({ destination: { email: address }, kind: 'opt-out', channel: 'email', method: 'unsubscribe-link', ...more });

  it('cannot call consent.withdraw directly, nor through a page tool other than the email ones, and nothing is written', async () => {
    const token = await pageIn(h, 'Acme');
    const address = email('visitor');
    await person(h, { email: address, address: ADDRESS.ohio });
    const acme = await businessOf(h, 'Acme');
    const before = await rowsOf(h, acme.id);
    const direct = await visit(h, host(), 'consent.withdraw', { token, ...optOut(address) });
    expect(direct.status, direct.body).not.toBe(200);
    const page = await visit(h, host(), 'fxc.page.optout', { token, calls: [{ tool: 'consent.withdraw', input: optOut(address) }] });
    expect(page.status, page.body).toBe(200);
    expect((page.json.data?.['results'] as NestedResult[])[0]?.code, page.body).toBe('forbidden');
    expect(await rowsOf(h, acme.id)).toBe(before);
  });

  it("through the unsubscribe link withdraws only its own email address's consent to email: no Contact, number, other Channel or method", async () => {
    if (!unsubscribeIsFixture(h)) return;
    const token = await pageIn(h, 'Acme');
    const address = email('link');
    const ada = await person(h, { email: address, phone: us('202'), address: ADDRESS.ohio });
    const acme = await businessOf(h, 'Acme');
    const before = await rowsOf(h, acme.id);
    const refused = [
      optOut(address, { contactId: ada.id }),
      { ...optOut(address), destination: { phone: ada.phone } },
      optOut(address, { channel: 'sms' }),
      optOut(address, { method: 'staff-request' }),
      optOut(address, { kind: 'carrier-block' }),
    ];
    const page = await visit(h, host(), 'email.unsubscribe', { token, calls: refused.map((input) => ({ tool: 'consent.withdraw', input })) });
    expect(page.status, page.body).toBe(200);
    expect((page.json.data?.['results'] as NestedResult[]).map((r) => r.code), page.body).toEqual(refused.map(() => 'forbidden'));
    expect(await rowsOf(h, acme.id)).toBe(before);
    const own = await visit(h, host(), 'email.unsubscribe', { token, calls: [{ tool: 'consent.withdraw', input: optOut(address) }] });
    expect((own.json.data?.['results'] as NestedResult[])[0]?.ok, own.body).toBe(true);
    expect(await rowsOf(h, acme.id)).toBe(before + 1);
    expect((await check(h, emailMarketing(ada.id))).rule).toBe('opt-out');
  });
});

describe('a Sub-account handed over to another Account', () => {
  let m: AccessHarness;
  beforeAll(async () => {
    m = await bootConsent();
  });
  afterAll(async () => {
    await m.drop();
  });

  it('regression: a handover leaves the Sending business and its ledger in the old Account, so an opt-out is gone in the new one', async () => {
    const birch = await setUp(m, 'Birch');
    const zed = await person(m, { email: email('handover'), address: ADDRESS.ohio }, 'Birch');
    await withdraw(m, { contactId: zed.id, channel: 'email', method: 'unsubscribe-link' }, OWNER, 'Birch');
    expect((await check(m, emailMarketing(zed.id), OWNER, 'Birch')).rule).toBe('opt-out');
    const birchId = subId(m, 'Birch');
    ok(await rest(m, OWNER, null).call('fxp.move', { action: 'offer', subAccountId: birchId, toAccountId: m.world.account('Juniper').id }), 'offering Birch');
    ok(await rest(m, 'Owner of Juniper', null).call('fxp.move', { action: 'accept', subAccountId: birchId }), 'accepting Birch');
    const juniper = m.as('Owner of Juniper', { subAccount: 'Birch', brand: 'Juniper' }).driver('rest');
    const list = ok<{ sendingBusinesses: { id: string; setUp: boolean }[] }>(await juniper.call('sending-businesses.list', {}), "reading Birch's Sending business in Juniper");
    const there = list.sendingBusinesses[0];
    if (there && !there.setUp) {
      ok(await juniper.call('sending-businesses.create', { name: 'Birch Ltd', companyNumber: birch.companyNumber, country: 'US', postalAddress: ADDRESS.dc }), 'setting it up again');
    }
    const d = ok<{ allowed: boolean; rule: string | null; message: string }>(await juniper.call('consent.check', emailMarketing(zed.id)), 'checking in Juniper');
    expect([there?.setUp, d.allowed, d.rule], `the Sending business in Juniper: ${JSON.stringify(there)}; the check: ${d.message}`).toEqual([true, false, 'opt-out']);
  });
});

describe('agents', () => {
  it('never record consent, but may record a withdrawal they hear', async () => {
    const ada = await person(h, { phone: us('202') });
    const input = { contactId: ada.id, channel: 'sms', purpose: 'marketing', source: 'web-form', wording: 'Yes', doubleOptIn: false };
    for (const kind of ['live-ai-agent', 'workflow-ai-step']) {
      expect(code(await runAs(h, machine(h, kind), 'consent.record', input)), kind).not.toBe('ok');
    }
    const assistant = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
    expect(code(await assistant.call('consent.record', input))).toBe('forbidden');
    expect(code(await assistant.call('consent.withdraw', { contactId: ada.id, channel: 'sms', method: 'spoken', words: 'stop texting me' }))).toBe('ok');
    expect((await ledger(h, { contactId: ada.id })).entries.map((e) => e.kind)).toEqual(['withdrawal']);
  });
});

describe('saving a Sending business unchanged', () => {
  it('regression: sending-businesses.update with the values it already holds is refused as "Nothing to change" instead of kept', async () => {
    const address = { postalAddress: { lines: ['1 Harbor Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' } };
    const d = rest(h, 'Owner of Harbor', 'Acme');
    const first = await d.call('sending-businesses.update', address);
    expect(['ok', 'invalid_input'], said(first)).toContain(code(first));
    const again = await d.call('sending-businesses.update', address);
    expect(code(again), said(again)).toBe('ok');
  });
});
