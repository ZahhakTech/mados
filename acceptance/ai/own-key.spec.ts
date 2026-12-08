// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { BAD_KEY_REASON, OWN_MODEL_PROVIDERS } from '../../tests/src/fakes-ai.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { AI, USER, aiUsage, answered, charged, mark, newSince, script, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { about, attention, listedForApproval, waits } from '../_support/platform.ts';
import { ADMIN, call, done, forbidden, mentions, refused, rest, userId } from '../_support/steps.ts';

const PROVIDER = OWN_MODEL_PROVIDERS[0];
const READS = ['ai.settings.get', 'ai.text.draft'] as const;

export const uses: BindingFile['uses'] = {
  'ai.own-key.connect.ac1': [...READS, 'wallet.topups.create'],
  'ai.own-key.connect.ac2': [...READS],
  'ai.own-key.connect.ac3': [...READS],
  'ai.own-key.connect.ac4': [...READS, 'approvals.list', 'wallet.topups.create'],
  'ai.own-key.connect.ac5': [...READS, 'needs-attention.list', 'wallet.topups.create', 'wallet.usage.list'],
  'ai.own-key.connect.ac6': [...READS, 'needs-attention.list', 'wallet.topups.create'],
  'ai.own-key.connect.ac7': [...READS],
};

const settings = (h: Harness, expect: Expect, who = ADMIN) => done(expect, rest(h, who), AI.SettingsGet, {}, 'reading AI settings');

async function ours(h: Harness, expect: Expect): Promise<void> {
  if ((await settings(h, expect)).ownKey !== null) await done(expect, rest(h, ADMIN), AI.OwnKeyDisconnect, {}, 'switching Acme back to our models');
}

async function connectKey(h: Harness, expect: Expect): Promise<{ apiKey: string; connected: Awaited<ReturnType<typeof done<typeof AI.OwnKeyConnect>>> }> {
  await ours(h, expect);
  const apiKey = h.fakes.ai.ownKey(PROVIDER);
  const wording = (await settings(h, expect)).ownKeyWording.version;
  const connected = await done(expect, rest(h, ADMIN), AI.OwnKeyConnect, { provider: PROVIDER, apiKey, wordingVersion: wording }, "connecting Acme's own key");
  return { apiKey, connected };
}

async function draft(h: Harness) {
  const m = mark(h);
  script(h, [{ text: 'Welcome aboard.' }]);
  const outcome = await call(rest(h, USER), AI.TextDraft, { action: 'draft', brief: 'A welcome text for new members.' });
  return { outcome, calls: answered(h, m), attempts: h.fakes.ai.calls.slice(m) };
}

async function revoked(h: Harness, expect: Expect): Promise<string> {
  const now = await settings(h, expect);
  if (now.ownKey?.status === 'failing') return now.ownKey.last4;
  const { apiKey } = await connectKey(h, expect);
  h.fakes.ai.revokeKey(apiKey);
  return apiKey.slice(-4);
}

export default {
  'ai.own-key.connect.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const before = Date.now();
    const { apiKey, connected } = await connectKey(h, expect);
    try {
      const wording = (await settings(h, expect)).ownKeyWording.version;
      const { outcome, calls } = await draft(h);
      expect.done(outcome, 'drafting in Acme');
      expect.equal(calls.map((c) => [c.provider, c.key, c.apiKey]), [[PROVIDER, 'own', apiKey]], 'drafting in Acme uses that key');
      const record = (await settings(h, expect)).ownKey;
      expect.equal([record?.connectedBy, record?.wordingVersion, connected.connectedBy], [userId(h, ADMIN), wording, userId(h, ADMIN)], 'the record names the Admin and the wording version');
      expect.ok(record !== null && Math.abs(Date.parse(record.connectedAt) - before) < 10 * 60_000, `the record names the time: ${record?.connectedAt ?? 'none'}`);
    } finally {
      await ours(h, expect);
    }
  },

  'ai.own-key.connect.ac2': async ({ h, expect }) => {
    await ours(h, expect);
    const apiKey = h.fakes.ai.ownKey(PROVIDER);
    const wording = (await settings(h, expect)).ownKeyWording.version;
    for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) {
      forbidden(expect, await call(d, AI.OwnKeyConnect, { provider: PROVIDER, apiKey, wordingVersion: wording }), `a User connecting a model key over ${d.surface}`);
    }
    expect.equal((await settings(h, expect)).ownKey, null, 'Acme still uses our models');
  },

  'ai.own-key.connect.ac3': async ({ h, expect }) => {
    await ours(h, expect);
    const wording = (await settings(h, expect)).ownKeyWording.version;
    const outcome = await call(rest(h, ADMIN), AI.OwnKeyConnect, { provider: PROVIDER, apiKey: `sk-${PROVIDER}-not-one-it-issued`, wordingVersion: wording });
    const message = refused(expect, outcome, 'invalid_input', 'a key the provider rejects', 'apiKey');
    mentions(expect, message, [BAD_KEY_REASON], "the error gives the provider's reason");
    expect.equal((await settings(h, expect)).ownKey, null, 'nothing is saved');
  },

  'ai.own-key.connect.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    await ours(h, expect);
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme', tools: ['ai.own-keys.connect', 'ai.settings.get'] });
    const d = assistant.driver('mcp');
    const wording = (await settings(h, expect)).ownKeyWording.version;
    const outcome = await call(d, AI.OwnKeyConnect, { provider: PROVIDER, apiKey: h.fakes.ai.ownKey(PROVIDER), wordingVersion: wording });
    const approvalId = waits(expect, outcome, 'a Connected assistant connecting a model key');
    await listedForApproval(h, expect, approvalId);
    expect.equal((await settings(h, expect)).ownKey, null, 'no key is connected until someone approves');
    const { calls } = await draft(h);
    expect.equal(calls.map((c) => c.key), ['platform'], 'Acme keeps using our models');
  },

  'ai.own-key.connect.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    await revoked(h, expect);
    const before = await aiUsage(h, expect);
    const { outcome, attempts } = await draft(h);
    expect.ok(!outcome.ok, `the draft fails: ${JSON.stringify(outcome)}`);
    if (!outcome.ok) mentions(expect, outcome.error.message, ['key'], 'the reason is plain: the key');
    expect.ok(attempts.every((c) => c.key === 'own'), 'nothing falls back to our models');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).filter((u) => (u.charge?.amountMicros ?? 0) > 0).length, 0, 'we charge nothing');
    const items = about(await attention(h, expect, ADMIN), ['key']);
    expect.ok(items.length > 0, "Needs attention has an item about Acme's own key for its Admins");
    const words = items.map((i) => `${i.title} ${i.detail} ${i.fix.label}`.toLowerCase()).join(' ');
    expect.ok(words.includes('reconnect') && words.includes('switch back'), `it offers 'Reconnect' or 'Switch back': ${words}`);
    expect.ok(!words.includes('sk-'), 'the item never shows the key');
  },

  'ai.own-key.connect.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    await revoked(h, expect);
    const item = about(await attention(h, expect, ADMIN), ['key']).find((i) => /switch back/i.test(`${i.title} ${i.detail} ${i.fix.label}`));
    expect.ok(item !== undefined, "the Needs attention item offers 'Switch back'");
    if (item?.fix.tool) expect.equal(item.fix.tool, AI.OwnKeyDisconnect.name, "'Switch back' disconnects the own key");
    await done(expect, rest(h, ADMIN), AI.OwnKeyDisconnect, {}, "clicking 'Switch back'");
    expect.equal((await settings(h, expect)).ownKey, null, 'the stored key is deleted');
    const { outcome, calls } = await draft(h);
    expect.done(outcome, 'drafting again');
    expect.equal(calls.map((c) => c.key), ['platform'], 'AI in Acme uses our models again at once');
  },

  'ai.own-key.connect.ac7': async ({ h, expect }) => {
    const { apiKey } = await connectKey(h, expect);
    try {
      for (const d of h.as(ADMIN, { subAccount: 'Acme' }).drivers) {
        const outcome = await call(d, AI.SettingsGet, {});
        const seen = expect.done<{ ownKey: { last4: string } | null }>(outcome, `opening Settings over ${d.surface}`);
        expect.equal(seen.ownKey?.last4, apiKey.slice(-4), 'its last four characters show');
        expect.ok(!JSON.stringify(outcome).includes(apiKey.slice(0, -4)), 'and nothing more of the key');
      }
    } finally {
      await ours(h, expect);
    }
  },
} satisfies Bindings;
