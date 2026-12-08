// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { holdJob } from '../../tests/src/hold.ts';
import { A, B, actionEntries, owner, subId } from '../_support/account.ts';
import { BIRCH_USER, CEDAR_USER, OWNER, accountScope, withoutRight } from '../_support/money.ts';
import { R, approvalOf, call, done, forbidden, mentions, poll, refused, rest } from '../_support/steps.ts';
import type { In, Out } from '../contracts/shared.ts';

async function finished(expect: Expect, d: Driver, id: string): Promise<Out<typeof A.ClientsBulkGet>> {
  return poll(async () => {
    const job = await done(expect, d, A.ClientsBulkGet, { id }, 'reading the bulk job');
    return job.status === 'finished' ? job : null;
  }, 'the bulk job');
}

async function hasProjects(h: Harness, expect: Expect, who: string, sub: string): Promise<boolean> {
  return (await done(expect, rest(h, who, sub), B.MenuGet, {}, `${who}'s menu`)).items.some((i) => i.key === 'projects');
}

const birchCedar = (h: Harness): string[] => [subId(h, 'Birch'), subId(h, 'Cedar')];

async function projects(h: Harness, expect: Expect, on: boolean): Promise<Out<typeof A.ClientsBulkGet>> {
  const input: In<typeof A.ClientsBulkStart> = { subAccountIds: birchCedar(h), change: { features: { projects: on } } };
  const job = await done(expect, owner(h), A.ClientsBulkStart, input, `switching Projects ${on ? 'on' : 'off'} for Birch and Cedar`);
  return finished(expect, owner(h), job.id);
}

export const uses: BindingFile['uses'] = {
  'account.client.bulk.ac1': ['brands.menu.get'],
  'account.client.bulk.ac6': ['brands.menu.get', 'activity-log.undo'],
  'account.client.bulk.ac5': ['clients.delete', 'clients.restore', 'clients.resume'],
  'account.client.bulk.ac7': ['approvals.get', 'rebilling.get'],
};

export default {
  'account.client.bulk.ac1': async ({ h, expect }) => {
    const change = { features: { projects: true } };
    const preview = await done(expect, owner(h), A.ClientsBulkPreview, { subAccountIds: birchCedar(h), change }, 'the preview');
    expect.equal(preview.items.map((i) => i.name).sort(), ['Birch', 'Cedar'], 'the preview names both');
    const before = (await actionEntries(h, 'clients.bulk.start', 'Harbor')).length;
    const job = await projects(h, expect, true);
    expect.ok(job.items.every((i) => i.status === 'done'), 'the job changes both');
    expect.ok((await hasProjects(h, expect, BIRCH_USER, 'Birch')) && (await hasProjects(h, expect, CEDAR_USER, 'Cedar')), 'after the job both have Projects');
    const logged = (await actionEntries(h, 'clients.bulk.start', 'Harbor')).slice(before);
    expect.equal(logged.length, 1, 'one Activity log entry');
    expect.equal(logged[0]?.lines.map((l) => l.recordId).sort(), birchCedar(h).sort(), 'it lists both');
  },
  'account.client.bulk.ac2': async ({ h, expect }) => {
    const acme = subId(h, 'Acme');
    const message = refused(
      expect,
      await call(accountScope(h, 'Lee'), A.ClientsBulkStart, { subAccountIds: [...birchCedar(h), acme], change: { addTags: ['lee-bulk'] } }),
      'not_found',
      'Lee starts a bulk change naming Birch, Cedar and Acme',
    );
    mentions(expect, message, [acme], 'naming Acme as not found');
    const tagged = await done(expect, owner(h), A.ClientsList, { tag: 'lee-bulk' }, 'the client list');
    expect.equal(tagged.clients.length, 0, 'nothing changes');
  },
  'account.client.bulk.ac3': async ({ h, expect }) => {
    await withoutRight(h, 'clients', 'edit', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) {
        forbidden(expect, await call(d, A.ClientsBulkStart, { subAccountIds: birchCedar(h), change: { addTags: ['dental'] } }), `over ${d.surface}`);
      }
    });
    expect.equal((await done(expect, owner(h), A.ClientsList, { tag: 'dental' }, 'the client list')).clients.length, 0, 'nothing changes');
  },
  'account.client.bulk.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(owner(h), A.ClientsBulkStart, { subAccountIds: birchCedar(h), change: {} }), 'invalid_input', 'a bulk job with no change', 'change');
    mentions(expect, message, ['change'], 'the error says a change is needed');
  },
  'account.client.bulk.ac5': async ({ h, expect }) => {
    const [acme, birch, cedar] = [subId(h, 'Acme'), subId(h, 'Birch'), subId(h, 'Cedar')];
    const three = [acme, birch, cedar];
    await finished(expect, owner(h), (await done(expect, owner(h), A.ClientsBulkStart, { subAccountIds: three, change: { features: { projects: false } } }, 'Projects off for all three first')).id);
    const held = await holdJob(h, 'clients.bulk', birch);
    const running = call(owner(h), A.ClientsBulkStart, { subAccountIds: three, change: { features: { projects: true } } });
    let deleted = false;
    try {
      await held.reached('the bulk job switching Projects on, at Birch');
      const deleting = call(owner(h), A.ClientsDelete, { id: cedar, confirmName: 'Cedar' });
      const first = await Promise.race([deleting, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000))]);
      await held.release();
      expect.done(first ?? (await deleting), 'Cedar deleted to the trash while the job runs');
      deleted = true;
      const job = await finished(expect, owner(h), expect.done<Out<typeof A.ClientsBulkStart>>(await running, 'the bulk job').id);
      const item = (id: string) => job.items.find((i) => i.subAccountId === id);
      expect.ok(first !== null, 'deleting Cedar does not wait for the job to end');
      expect.equal(item(cedar)?.status, 'skipped', `the bulk history lists Cedar as skipped, got ${JSON.stringify(item(cedar))}`);
      expect.ok(/trash|delet/i.test(item(cedar)?.reason ?? ''), `with the reason: ${item(cedar)?.reason ?? 'none'}`);
      expect.equal([item(acme)?.status, item(birch)?.status], ['done', 'done'], 'Acme and Birch are changed');
    } finally {
      await held.release();
      if (deleted) {
        await done(expect, owner(h), A.ClientsRestore, { id: cedar }, 'putting Cedar back for the next steps');
        await done(expect, owner(h), A.ClientsResume, { id: cedar }, 'resuming Cedar');
      }
    }
  },
  'account.client.bulk.ac6': async ({ h, expect }) => {
    const before = [await hasProjects(h, expect, BIRCH_USER, 'Birch'), await hasProjects(h, expect, CEDAR_USER, 'Cedar')];
    const startedBefore = (await actionEntries(h, 'clients.bulk.start', 'Harbor')).length;
    await projects(h, expect, !before[0]);
    const entry = (await actionEntries(h, 'clients.bulk.start', 'Harbor')).slice(startedBefore)[0];
    if (!entry) throw new Error('the bulk job left no Activity log entry');
    const undone = await done(expect, owner(h), R.ActivityUndo, { entryId: entry.id }, 'undoing the bulk job');
    expect.equal(undone.undoOf, entry.id, 'one undo for the whole job');
    expect.equal([await hasProjects(h, expect, BIRCH_USER, 'Birch'), await hasProjects(h, expect, CEDAR_USER, 'Cedar')], before, 'both return to their earlier switches');
  },
  'account.client.bulk.ac7': async ({ h, expect }) => {
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const before = await done(expect, owner(h), A.RebillingGet, { subAccountId: subId(h, 'Birch') }, "Birch's price list");
    const approvalId = approvalOf(expect, await call(assistant, A.ClientsBulkStart, { subAccountIds: birchCedar(h), change: { rebilling: { item: 'texts', rebill: true, markupBps: 20_000 } } }), 'doubling the text markup');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal(await done(expect, owner(h), A.RebillingGet, { subAccountId: subId(h, 'Birch') }, "Birch's price list"), before, 'nothing changes until then');
  },
} satisfies Bindings;
