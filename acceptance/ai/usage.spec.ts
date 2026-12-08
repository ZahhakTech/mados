// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { OWN_MODEL_PROVIDERS } from '../../tests/src/fakes-ai.ts';
import { AGENT_TOOLS, AI, LEE, USER, ask, frontDesk, script } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { lacking } from '../_support/platform.ts';
import { ADMIN, ada, call, done, forbidden, mentions, poll, refused, rest, withRole } from '../_support/steps.ts';

const TOP_UP = ['wallet.topups.create'] as const;

export const uses: BindingFile['uses'] = {
  'ai.usage.report.ac1': [...TOP_UP, ...AGENT_TOOLS, 'live-ai-agents.test', 'assistant.messages.send', 'contacts.create'],
  'ai.usage.report.ac2': [...TOP_UP, 'ai.text.draft'],
  'ai.usage.report.ac3': [...TOP_UP, 'ai.text.draft'],
  'ai.usage.report.ac4': [...TOP_UP, 'ai.text.draft'],
  'ai.usage.report.ac5': [...TOP_UP, 'ai.text.draft', 'ai.settings.get', 'ai.own-keys.connect', 'ai.own-keys.disconnect'],
};

type Line = Awaited<ReturnType<typeof done<typeof AI.UsageList>>>['lines'][number];

const today = (h: Harness): string => new Date(h.clock.now()).toISOString().slice(0, 10);

async function drafted(h: Harness, expect: Expect, who: string, subAccount: string): Promise<void> {
  script(h, [{ text: 'Welcome aboard.', usage: { input: 300, output: 20 } }]);
  await done(expect, rest(h, who, subAccount), AI.TextDraft, { action: 'draft', brief: 'A welcome text.' }, `${who} drafting in ${subAccount}`);
}

function linesToday(h: Harness, expect: Expect, d: ReturnType<typeof rest>, ready: (lines: Line[]) => boolean, input: Partial<Parameters<typeof call<typeof AI.UsageList>>[2]> = {}): Promise<Line[]> {
  return poll(async () => {
    const page = await done(expect, d, AI.UsageList, { from: today(h), to: today(h), limit: 200, ...input }, 'opening AI usage for today');
    return ready(page.lines) ? page.lines : null;
  }, 'the usage lines', 15_000);
}

export default {
  'ai.usage.report.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const agent = await frontDesk(h, expect);
    const a = await ada(h, expect);
    script(h, [{ text: 'Ada is a lead.', usage: { input: 400, output: 30 } }]);
    await ask(h, expect, 'Who is Ada?');
    script(h, [{ text: 'We open at 9.', usage: { input: 500, output: 40 } }]);
    await done(expect, rest(h, ADMIN), AI.AgentTest, { id: agent.id, contactId: a.id, message: 'When do you open?' }, "testing 'Front desk'");
    const lines = await linesToday(h, expect, rest(h, ADMIN), (l) => l.some((x) => x.feature === 'assistant') && l.some((x) => x.feature === 'live-agents'));
    const acme = lines.filter((l) => l.subAccountId === h.world.subAccount('Acme').id);
    expect.equal(acme.map((l) => l.feature).sort(), ['assistant', 'live-agents'], `two lines show, one per feature: ${JSON.stringify(acme)}`);
    const desk = acme.find((l) => l.feature === 'live-agents');
    expect.equal([desk?.agent?.kind, desk?.agent?.id, desk?.agent?.name], ['live-ai-agent', agent.id, 'Front desk'], "the agent's line links to 'Front desk'");
    for (const line of acme) {
      expect.ok(line.inputTokens > 0 && line.outputTokens > 0, `${line.feature} shows its tokens`);
      expect.ok((line.cost?.amountMicros ?? 0) > 0 && !line.ownKey, `${line.feature} shows its cost at the price Acme pays`);
    }
  },

  'ai.usage.report.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    await drafted(h, expect, USER, 'Acme');
    await withRole(h, USER, lacking('ai', ['view']), async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, AI.UsageList, {}), `opening AI usage over ${d.surface}`);
    });
  },

  'ai.usage.report.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    await drafted(h, expect, USER, 'Acme');
    await drafted(h, expect, LEE, 'Birch');
    await drafted(h, expect, LEE, 'Cedar');
    const ids = { acme: h.world.subAccount('Acme').id, birch: h.world.subAccount('Birch').id, cedar: h.world.subAccount('Cedar').id };
    const lines = await linesToday(h, expect, rest(h, LEE, null), (l) => l.some((x) => x.subAccountId === ids.birch) && l.some((x) => x.subAccountId === ids.cedar), { wholeAccount: true });
    expect.equal([...new Set(lines.map((l) => l.subAccountId))].sort(), [ids.birch, ids.cedar].sort(), 'only Birch and Cedar are listed');
  },

  'ai.usage.report.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    await drafted(h, expect, USER, 'Acme');
    const outcome = await call(rest(h, ADMIN), AI.UsageList, { from: '2026-11-20', to: '2026-11-01' });
    const message = refused(expect, outcome, 'invalid_input', 'an end date before the start date through REST', 'to');
    mentions(expect, message, ['2026-11-20', '2026-11-01'], 'the error names the dates');
  },

  'ai.usage.report.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const admin = rest(h, ADMIN);
    const provider = OWN_MODEL_PROVIDERS[0];
    const wording = (await done(expect, admin, AI.SettingsGet, {}, 'reading AI settings')).ownKeyWording.version;
    await done(expect, admin, AI.OwnKeyConnect, { provider, apiKey: h.fakes.ai.ownKey(provider), wordingVersion: wording }, "connecting Acme's own key");
    try {
      await drafted(h, expect, USER, 'Acme');
      const lines = await linesToday(h, expect, admin, (l) => l.some((x) => x.feature === 'drafting' && x.ownKey));
      const own = lines.filter((l) => l.feature === 'drafting' && l.ownKey);
      expect.ok(own.every((l) => l.inputTokens > 0 && l.outputTokens > 0), 'drafting shows its tokens');
      expect.ok(own.every((l) => l.cost === null), `with no model charge from us: ${JSON.stringify(own)}`);
    } finally {
      await done(expect, admin, AI.OwnKeyDisconnect, {}, 'switching back to our models');
    }
  },
} satisfies Bindings;
