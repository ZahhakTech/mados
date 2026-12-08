// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import { HARBOR_ADMIN, JUNIPER_OWNER, P, account, as, lacking, sub } from '../_support/platform.ts';
import { N, SETUP_TOOLS, dental, setupOf } from '../_support/setup.ts';
import { call, done, entries, forbidden, mentions, refused, withRole } from '../_support/steps.ts';

const juniper = (h: Harness) => account(h, JUNIPER_OWNER);
const juniperSub = (h: Harness) => h.world.subAccount('Juniper').id;

async function link(h: Harness, expect: Expect, extra: Partial<In<typeof N.ShareLinkCreate>> = {}) {
  const snap = await dental(h, expect);
  return done(expect, account(h), N.ShareLinkCreate, { id: snap.id, ...extra }, "sharing 'Dental starter' by link");
}
const importIt = (h: Harness, token: string) => call(juniper(h), N.SnapshotImport, { token });

const SETUP = [...SETUP_TOOLS, 'snapshots.create'];

export const uses: BindingFile['uses'] = {
  'snapshots.share.ac1': [...SETUP, 'snapshots.list'],
  'snapshots.share.ac2': SETUP,
  'snapshots.share.ac3': [...SETUP, 'snapshots.apply'],
  'snapshots.share.ac4': [...SETUP, 'snapshots.apply', 'snapshots.get'],
  'snapshots.share.ac5': SETUP,
  'snapshots.share.ac6': [...SETUP, 'snapshots.get'],
  'snapshots.share.ac7': [...SETUP, 'activity-log.undo'],
};

export default {
  'snapshots.share.ac1': async ({ h, expect }) => {
    const shared = await link(h, expect);
    expect.done(await importIt(h, shared.token), "Juniper's Owner importing it");
    const list = await done(expect, juniper(h), N.SnapshotList, {}, "Juniper's Snapshots");
    const copy = list.snapshots.find((s) => s.name === 'Dental starter');
    expect.equal(copy?.source, { kind: 'shared', name: 'Harbor' }, "Juniper lists 'Dental starter' with Harbor as its source");
  },

  'snapshots.share.ac2': async ({ h, expect }) => {
    const shared = await link(h, expect, { expiresAt: new Date(Date.now() + 2_000).toISOString() });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    mentions(expect, refused(expect, await importIt(h, shared.token), 'invalid_input', 'opening an expired link', 'token'), ['expired'], 'saying the link expired');
  },

  'snapshots.share.ac3': async ({ h, expect }) => {
    const shared = await link(h, expect);
    const copy = expect.done<{ id: string }>(await importIt(h, shared.token), 'importing it');
    await done(expect, account(h), N.ShareLinkRevoke, { id: shared.id }, 'Harbor revoking the link');
    expect.done(await call(juniper(h), N.SnapshotApply, { id: copy.id, subAccountIds: [juniperSub(h)] }), 'applying their copy to Juniper works');
    expect.ok(!(await importIt(h, shared.token)).ok, 'the link is refused');
  },

  'snapshots.share.ac4': async ({ h, expect }) => {
    const shared = await link(h, expect, { protected: true });
    const copy = expect.done<{ id: string }>(await importIt(h, shared.token), 'importing the protected Snapshot');
    expect.done(await call(juniper(h), N.SnapshotApply, { id: copy.id, subAccountIds: [juniperSub(h)] }), 'applying it works');
    forbidden(expect, await call(juniper(h), N.ShareLinkCreate, { id: copy.id }), 'sharing it on');
    forbidden(expect, await call(juniper(h), N.SnapshotGet, { id: copy.id, files: true }), 'exporting its files');
  },

  'snapshots.share.ac5': async ({ h, expect }) => {
    const snap = await dental(h, expect);
    await withRole(h, HARBOR_ADMIN, lacking('snapshots', ['export']), async () => {
      forbidden(expect, await call(as(h, HARBOR_ADMIN, null), N.ShareLinkCreate, { id: snap.id }), 'creating a share link without export');
    });
  },

  'snapshots.share.ac6': async ({ h, expect }) => {
    await link(h, expect);
    await setupOf(h, expect, 'Acme');
    const other = await done(expect, account(h), N.SnapshotCreate, { name: 'Private one', fromSubAccountId: sub(h, 'Acme'), items: [{ kind: 'pipeline', all: true }] }, "another of Harbor's Snapshots");
    expect.refused(await call(juniper(h), N.SnapshotGet, { id: other.id }), 'not_found', "Juniper's Owner opening it by id");
  },

  'snapshots.share.ac7': async ({ h, expect }) => {
    const shared = await link(h, expect);
    await done(expect, account(h), N.ShareLinkRevoke, { id: shared.id }, 'revoking the link');
    const last = (await entries(h, shared.id)).at(-1);
    await done(expect, account(h), P.ActivityUndo, { entryId: last!.id }, 'undoing it');
    expect.done(await importIt(h, shared.token), 'the same link works again');
  },
} satisfies Bindings;
