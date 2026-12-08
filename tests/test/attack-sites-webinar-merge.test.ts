// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  h.currentStep = 'attack-sites-webinar-merge';
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 4 * 60_000;
const TOOLS = ['sites.webinars.create', 'sites.webinars.register', 'sites.webinars.registrants.list', 'sites.webinars.watch', 'sites.projects.publish', 'contacts.merge.apply', 'activity-log.undo'];
const check = <T = void>(name: string) => attackCheck<T>('sites-webinar-merge.ts', name, { h, expect: acceptanceExpect });

function needs(ctx: TestContext, ...tools: string[]): void {
  const missing = tools.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

describe('a member merged while she is registered for a webinar', () => {
  it('undo first: a merge moves each registration on one line holding the Contact alone, the list names the kept member, and undoing the merge puts each back', async (ctx) => {
    needs(ctx, ...TOOLS);
    await check('a merge moves each registration on one line holding the Contact alone, and its undo puts each back');
  }, SLOW);

  it('a registration whose watch link was opened since the merge is a conflict on undo and stays on the kept member', async (ctx) => {
    needs(ctx, ...TOOLS);
    await check('a registration whose watch link was opened since the merge is a conflict on undo and stays');
  }, SLOW);

  it('merged, then the kept Contact erased, then the merge undone: the registration stays erased, its line a conflict (or the undo refused whole), no Contact written back', async (ctx) => {
    needs(ctx, ...TOOLS, 'contacts.erase');
    await check('a registration whose kept Contact was erased after the merge stays erased when the merge is undone');
  }, SLOW);

  it('a reminder due after the merge goes to the kept Contact, none to the one merged away', async (ctx) => {
    needs(ctx, ...TOOLS);
    await check('a reminder due after the merge goes to the kept Contact');
  }, SLOW);

  it('a registration fired at once with the merge, over rounds: no deadlock broken, every merge goes, no registration is refused not found, and each registration that goes ends on the kept member', async (ctx) => {
    needs(ctx, ...TOOLS);
    const start = await deadlocksAtStart(h);
    const out = await check<{ rounds: string }>('a registration fired at once with the merge ends on the kept record');
    const deadlocks = (await settledDeadlocks(h)) - start;
    const rounds = JSON.parse(out.rounds) as { after: number; reg: string; merge: string; on: unknown }[];
    console.log(`SITES-WEBINAR-MERGE ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, merges: rounds.map((r) => r.merge), refused: rounds.filter((r) => r.reg !== 'ok' && !r.reg.startsWith('operation_in_progress:')).map((r) => r.reg), wentOnKept: rounds.filter((r) => r.reg === 'ok').map((r) => r.on) }).toEqual({
      deadlocks: 0,
      merges: rounds.map(() => 'ok'),
      refused: [],
      wentOnKept: rounds.filter((r) => r.reg === 'ok').map(() => 'kept'),
    });
  }, SLOW);

  it('regression: driven: a registration sent while a merge of the Contact holding its email is held goes onto the kept record', async (ctx) => {
    needs(ctx, ...TOOLS);
    const out = JSON.parse((await check<{ outcome: string }>('a registration sent while a merge of the Contact holding its email is held')).outcome) as { waited: boolean; reg: string; merge: string; on: unknown };
    console.log(`SITES-WEBINAR-MERGE driven ${JSON.stringify(out)}`);
    expect(out).toEqual({ waited: out.waited, reg: 'ok', merge: 'ok', on: 'kept' });
  }, SLOW);
});
