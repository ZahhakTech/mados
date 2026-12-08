// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const rest = (who: string) => h.as(who, { subAccount: 'Acme' }).driver('rest');
const said = (o: Outcome | null): string => (o === null ? 'no entry' : o.ok ? 'ok' : `${o.error.code}: ${o.error.message.slice(0, 160)}`);

async function skipped(who: string): Promise<string> {
  const out = await rest(who).call('onboarding-checklists.update', { skip: true });
  const entryId = out.ok ? out.operation?.entryId : undefined;
  if (entryId === undefined) throw new Error(`${who} skipping the checklist answered no entry: ${said(out)}`);
  return entryId;
}

describe('undoing a change that deletes', () => {
  it('regression: Sam, whose Role may not delete in clients, undoes his own checklist skip', async () => {
    const entryId = await skipped('Sam');
    expect(said(await rest('Sam').call('activity-log.undo', { entryId }))).toBe('ok');
  }, 5 * 60_000);

  it("regression: Sam undoing the Owner's checklist skip, which deletes in clients, is still forbidden", async () => {
    const entryId = await skipped('Owner of Harbor');
    expect(said(await rest('Sam').call('activity-log.undo', { entryId })).split(':')[0]).toBe('not_found');
  }, 5 * 60_000);
});
