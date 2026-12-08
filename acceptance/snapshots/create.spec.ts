// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { HARBOR_ADMIN, OWNER, P, account, as, lacking, sub, uid } from '../_support/platform.ts';
import { N, O, SETUP_TOOLS, dental, rewrite, setupOf, texting } from '../_support/setup.ts';
import { channelAccount } from '../_support/messaging.ts';
import { ACCOUNT_TOOLS as PAYMENT_ACCOUNT_TOOLS, paymentAccount } from '../_support/payments.ts';
import { call, done, entries, forbidden, loggedBy, mentions, refused, withRole } from '../_support/steps.ts';

const ALL = [{ kind: 'pipeline', all: true }, { kind: 'workflow', all: true }] as const;
const SETUP = [...SETUP_TOOLS];

export const uses: BindingFile['uses'] = {
  'snapshots.create.ac1': SETUP,
  'snapshots.create.ac2': SETUP,
  'snapshots.create.ac3': [...SETUP, 'channel-accounts.list', ...PAYMENT_ACCOUNT_TOOLS, 'wallet.topups.create', 'phone-numbers.buy', 'phone-numbers.emergency-address.set', 'a2p-campaigns.get', 'a2p-brands.create', 'a2p-brands.get', 'a2p-brands.update', 'a2p-campaigns.create', 'phone-numbers.link-campaign'],
  'snapshots.create.ac4': SETUP,
  'snapshots.create.ac5': SETUP,
  'snapshots.create.ac6': SETUP,
  'snapshots.create.ac7': [...SETUP, 'workflows.update', 'snapshots.apply.preview'],
  'snapshots.create.ac8': SETUP,
  'snapshots.create.ac9': [...SETUP, 'activity-log.list', 'activity-log.undo', 'snapshots.list'],
};

export default {
  'snapshots.create.ac1': async ({ h, expect }) => {
    const snap = await dental(h, expect);
    const pipelines = (await done(expect, as(h, 'Acme Admin'), O.PipelineList, {}, "Acme's pipelines")).pipelines.length;
    const v1 = snap.versions.find((v) => v.version === 1)!;
    expect.equal({ pipelines: v1.counts['pipeline'], workflows: v1.counts['workflow'] }, { pipelines, workflows: 4 }, 'version 1 lists the pipelines and 4 workflows');
    expect.ok(!v1.counts['contact'] && !v1.items.some((i) => i.kind === ('contact' as never)), 'it holds no Contacts');
    await loggedBy(h, expect, snap.id, OWNER, 'making it');
  },

  'snapshots.create.ac2': async ({ h, expect }) => {
    const { welcome } = await setupOf(h, expect, 'Acme');
    const snap = await done(expect, account(h), N.SnapshotCreate, { name: 'Welcome only', fromSubAccountId: sub(h, 'Acme'), items: [{ kind: 'workflow', id: welcome.id }] }, "a Snapshot holding only 'Welcome'");
    const sales = snap.versions[0]!.items.find((i) => i.kind === 'pipeline' && i.name === 'Sales');
    expect.ok(sales && sales.neededBy.includes('Welcome'), "'Sales' is added too and marked as needed by 'Welcome'");
  },

  'snapshots.create.ac3': async ({ h, expect }) => {
    await setupOf(h, expect, 'Acme');
    await channelAccount(h, expect, 'Acme main number');
    await paymentAccount(h, expect, 'Acme');
    const snap = await done(expect, account(h), N.SnapshotCreate, { name: 'Dental with bindings', fromSubAccountId: sub(h, 'Acme'), items: [...ALL] }, "making 'Dental starter' from Acme");
    const kinds = snap.versions[0]!.bindings.map((b) => b.kind);
    expect.ok(kinds.includes('phone-number') && kinds.includes('payment-account'), 'a phone number and a Payment account are bindings to choose');
    const text = JSON.stringify(snap);
    expect.ok(!text.includes('+12025550100') && !/secret|tok_|sk_/i.test(text), 'it holds neither the number nor any credential');
  },

  'snapshots.create.ac4': async ({ h, expect }) => {
    await setupOf(h, expect, 'Acme');
    await withRole(h, HARBOR_ADMIN, lacking('snapshots', ['create']), async () => {
      forbidden(expect, await call(as(h, HARBOR_ADMIN, null), N.SnapshotCreate, { name: 'Nope', fromSubAccountId: sub(h, 'Acme'), items: [...ALL] }), 'making a Snapshot without create');
    });
  },

  'snapshots.create.ac5': async ({ h, expect }) => {
    await setupOf(h, expect, 'Acme');
    expect.refused(await call(as(h, 'Lee', null), N.SnapshotCreate, { name: 'From Acme', fromSubAccountId: sub(h, 'Acme'), items: [...ALL] }), 'not_found', 'Lee making a Snapshot from Acme');
  },

  'snapshots.create.ac6': async ({ h, expect }) => {
    await setupOf(h, expect, 'Acme');
    const text = refused(expect, await call(account(h), N.SnapshotCreate, { name: 'Empty', fromSubAccountId: sub(h, 'Acme'), items: [] }), 'invalid_input', 'a Snapshot with nothing chosen', 'items');
    mentions(expect, text, ['at least one'], 'the error says to choose at least one item');
  },

  'snapshots.create.ac7': async ({ h, expect }) => {
    const snap = await dental(h, expect);
    const { welcome } = await setupOf(h, expect, 'Acme');
    await rewrite(h, expect, 'Acme', welcome.id, texting('Welcome, version 2'), "changing Acme's 'Welcome'");
    const again = await done(expect, account(h), N.SnapshotUpdate, { id: snap.id }, 'making it again');
    expect.equal(again.latestVersion, snap.latestVersion + 1, 'a new version holds the new Welcome');
    expect.ok(again.versions.some((v) => v.version === 1), 'version 1 is still listed');
    expect.done(await call(account(h), N.ApplyPreview, { id: snap.id, version: 1, subAccountIds: [sub(h, 'Cedar')] }), 'and can still be applied');
  },

  'snapshots.create.ac8': async ({ h, expect }) => {
    await setupOf(h, expect, 'Acme');
    const assistant = h.assistant(OWNER, { subAccount: null });
    const snap = await done(expect, assistant.driver('mcp'), N.SnapshotCreate, { name: 'Dental by assistant', fromSubAccountId: sub(h, 'Acme'), items: [...ALL] }, "the assistant making 'Dental starter'");
    const last = (await entries(h, snap.id)).at(-1);
    expect.equal({ kind: last?.principalKind, id: last?.principalId, for: last?.onBehalfOf }, { kind: 'connected-assistant', id: assistant.grant.id, for: uid(h, OWNER) }, 'the Activity log names the assistant and the Owner');
  },

  'snapshots.create.ac9': async ({ h, expect }) => {
    await setupOf(h, expect, 'Acme');
    const snap = await done(expect, account(h), N.SnapshotCreate, { name: 'Dental to delete', fromSubAccountId: sub(h, 'Acme'), items: [...ALL] }, 'a Snapshot');
    const two = await done(expect, account(h), N.SnapshotUpdate, { id: snap.id }, 'a second version');
    await done(expect, account(h), N.SnapshotDelete, { id: snap.id }, 'deleting it');
    const log = await done(expect, account(h), P.ActivityList, { recordId: snap.id, wholeAccount: true, limit: 1 }, 'the delete in the log');
    await done(expect, account(h), P.ActivityUndo, { entryId: log.entries[0]!.id }, 'undoing it');
    const back = (await done(expect, account(h), N.SnapshotList, {}, "Harbor's Snapshots")).snapshots.find((s) => s.id === snap.id);
    expect.ok(back && back.deletedAt === null, "'Dental starter' is back");
    expect.equal(back!.versions.map((v) => v.version), two.versions.map((v) => v.version), 'with all its versions');
  },
} satisfies Bindings;
