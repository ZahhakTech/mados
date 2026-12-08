// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, B, SALE_TOOLS, lastAction, owner, pro, subId, subscribe } from '../_support/account.ts';
import { C, O, R, deals, pipeline, stage, type Pipeline } from '../_support/crm.ts';
import { ACME_ADMIN, ACME_USER, BIRCH_USER, withoutRight } from '../_support/money.ts';
import { ADMIN, as, developerApp, install } from '../_support/platform.ts';
import { ada, call, done, forbidden, mentions, refused, rest } from '../_support/steps.ts';

async function menuKeys(h: Harness, expect: Expect, who: string, sub: string): Promise<string[]> {
  return (await done(expect, rest(h, who, sub), B.MenuGet, {}, `${who}'s menu in ${sub}`)).items.map((i) => i.key);
}

const target = (h: Harness) => ({ subAccountId: subId(h, 'Acme') });

async function switchOpportunities(h: Harness, expect: Expect, on: boolean) {
  await done(expect, owner(h), A.ClientsFeaturesSet, { target: target(h), features: { opportunities: on } }, `Harbor switches Opportunities ${on ? 'on' : 'off'} for Acme`);
}

async function held(h: Harness, expect: Expect, p: Pipeline): Promise<number> {
  return (await done(expect, rest(h, ACME_ADMIN, 'Acme'), O.OpportunityList, { pipelineId: p.id, limit: 1 }, "counting the pipeline's Opportunities")).count;
}

const OPPORTUNITY_TOOLS = ['contacts.create', 'pipelines.create', 'opportunities.create', 'opportunities.list'];

export const uses: BindingFile['uses'] = {
  'account.client.features.ac3': ['brands.menu.get'],
  'account.client.features.ac6': [...SALE_TOOLS, 'brands.menu.get'],
  'account.client.features.ac1': [...OPPORTUNITY_TOOLS, 'brands.menu.get', 'search.query'],
  'account.client.features.ac2': [...OPPORTUNITY_TOOLS, 'activity-log.undo'],
  'account.client.features.ac7': [...OPPORTUNITY_TOOLS, 'developer-apps.create', 'apps.install', 'apps.uninstall'],
};

export default {
  'account.client.features.ac3': async ({ h, expect }) => {
    await withoutRight(h, 'clients', 'edit', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) {
        forbidden(expect, await call(d, A.ClientsFeaturesSet, { target: { subAccountId: subId(h, 'Acme') }, features: { opportunities: false } }), `over ${d.surface}`);
      }
    });
    expect.ok((await menuKeys(h, expect, ACME_USER, 'Acme')).includes('opportunities'), "Opportunities stays on in Acme's menu");
  },
  'account.client.features.ac4': async ({ h, expect }) => {
    const target = { subAccountId: subId(h, 'Acme') };
    const set = await done(expect, owner(h), A.ClientsFeaturesSet, { target, features: { opportunities: false } }, 'Harbor switches Opportunities off for Acme');
    const switched = set.features.find((f) => f.module === 'opportunities');
    expect.equal([switched?.on, switched?.setBy, switched?.subAccountMayChange], [false, 'account', false], 'the setting shows Harbor set it and Acme may not change it');
    try {
      const message = refused(expect, await call(rest(h, ACME_ADMIN, 'Acme'), A.ClientsFeaturesSet, { target, features: { opportunities: true } }), 'forbidden', "switching it back on from Acme's Settings");
      mentions(expect, message, ['Harbor'], 'the setting says Harbor manages it');
    } finally {
      await done(expect, owner(h), A.ClientsFeaturesSet, { target, features: { opportunities: true } }, 'switching it back on for later steps');
    }
  },
  'account.client.features.ac5': async ({ h, expect }) => {
    const cli = h.as('Owner of Harbor', { subAccount: null }).driver('cli');
    const message = refused(expect, await call(cli, A.ClientsFeaturesSet, { target: { subAccountId: subId(h, 'Acme') }, features: { telepathy: false } }), 'invalid_input', 'a module that does not exist, through the CLI');
    mentions(expect, message, ['telepathy'], 'the error names the module');
  },
  'account.client.features.ac6': async ({ h, expect }) => {
    const plan = await pro(h, expect);
    await subscribe(h, expect, 'Acme', plan.id);
    await subscribe(h, expect, 'Birch', plan.id);
    const target = { subAccountId: subId(h, 'Acme') };
    await done(expect, owner(h), A.ClientsFeaturesSet, { target, features: { projects: false } }, 'switching Projects off for Acme alone');
    try {
      expect.ok(!(await menuKeys(h, expect, ACME_USER, 'Acme')).includes('projects'), 'Acme has no Projects');
      expect.ok((await menuKeys(h, expect, BIRCH_USER, 'Birch')).includes('projects'), 'Birch keeps them');
    } finally {
      await done(expect, owner(h), A.ClientsFeaturesSet, { target, features: { projects: true } }, 'Projects back on for Acme');
    }
  },
  'account.client.features.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const made = await deals(h, expect, p, 'New', 30, (i) => ({ name: `Switch deal ${i}` }));
    expect.equal(await held(h, expect, p), 30, 'Acme has 30 Opportunities');
    await switchOpportunities(h, expect, false);
    try {
      expect.ok(!(await menuKeys(h, expect, ACME_USER, 'Acme')).includes('opportunities'), "Acme's Users no longer find Opportunities in the menu");
      const hits = (await done(expect, rest(h, ACME_USER, 'Acme'), C.SearchQuery, { q: 'Switch deal' }, 'searching for one')).hits;
      expect.ok(!hits.some((hit) => hit.kind === 'opportunity'), `nor in search: ${JSON.stringify(hits)}`);
      const assistant = h.assistant(ACME_USER, { subAccount: 'Acme' }).driver('mcp');
      expect.ok(!(await call(assistant, O.OpportunityGet, { id: made[0]?.id ?? '' })).ok, 'nor through the assistant');
      for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) {
        expect.ok(!(await call(d, O.OpportunityList, { pipelineId: p.id })).ok, `its Opportunity tools refuse over ${d.surface}`);
      }
    } finally {
      await switchOpportunities(h, expect, true);
    }
    expect.equal(await held(h, expect, p), 30, 'the 30 Opportunities are kept');
  },
  'account.client.features.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    await deals(h, expect, p, 'New', 30);
    await switchOpportunities(h, expect, false);
    const entry = await lastAction(h, A.ClientsFeaturesSet.name);
    await done(expect, owner(h), R.ActivityUndo, { entryId: entry.id }, 'undoing the switch');
    expect.done(await call(rest(h, ACME_USER, 'Acme'), O.OpportunityList, { pipelineId: p.id }), 'Opportunities is back for Acme');
    expect.equal(await held(h, expect, p), 30, 'with the same 30 Opportunities');
    expect.ok((await menuKeys(h, expect, ACME_USER, 'Acme')).includes('opportunities'), 'and in its menu');
  },
  'account.client.features.ac7': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const a = await ada(h, expect);
    const dev = await developerApp(h, expect, 'Deal sync', ['opportunities.view', 'opportunities.create']);
    const { driver } = await install(h, expect, as(h, ADMIN), dev.developerApp.id);
    const target = { subAccountId: subId(h, 'Acme') };
    await done(expect, owner(h), A.ClientsFeaturesSet, { target, features: { opportunities: false } }, 'Harbor switches Opportunities off for Acme');
    try {
      const outcome = await call(driver, O.OpportunityCreate, { name: 'App deal', pipelineId: p.id, stageId: stage(p, 'New'), contactId: a.id });
      expect.ok(!outcome.ok, `the App creating an Opportunity over REST is refused: ${JSON.stringify(outcome)}`);
      if (!outcome.ok) mentions(expect, outcome.error.message, ['off'], 'the error says the module is switched off');
    } finally {
      await done(expect, owner(h), A.ClientsFeaturesSet, { target, features: { opportunities: true } }, 'switching it back on for later steps');
    }
    const listed = await done(expect, rest(h, ADMIN, 'Acme'), O.OpportunityList, { pipelineId: p.id, limit: 500 }, "Acme's Sales pipeline");
    expect.ok(!listed.opportunities.some((o) => o.name === 'App deal'), 'nothing is written');
  },
} satisfies Bindings;
