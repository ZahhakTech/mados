// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as MD from '../contracts/media.ts';
import * as S from '../contracts/shared-items.ts';
import { LOGO, b64 } from '../../tests/src/images.ts';
import { account as accountScope } from '../_support/platform.ts';
import { copyIn, waitPush } from '../_support/setup.ts';
import { BIRCH_ADMIN, M, SAM, asLacking, call, done, draft, mentions, page, refused, rest, undoLast } from './helpers.ts';

const HARBOR_ADMIN = 'Admin of Harbor';
let n = 0;
const tip = () => `weekly tip ${Date.now().toString(36)}${++n}`;

const SHARED = ['shared-items.create', 'shared-items.link', 'shared-items.get', 'shared-items.publish', 'shared-items.pushes.get', 'campaign-templates.get'];

export const uses: BindingFile['uses'] = {
  'marketing.campaign.template.ac1': ['social-accounts.connect', 'social.posts.create'],
  'marketing.campaign.template.ac2': ['social-accounts.connect', 'social.posts.create'],
  'marketing.campaign.template.ac3': ['social-accounts.connect', 'social.posts.create', 'social.posts.list', 'media.files.upload', 'media.files.delete'],
  'marketing.campaign.template.ac4': SHARED,
  'marketing.campaign.template.ac5': [...SHARED, 'shared-items.override'],
  'marketing.campaign.template.ac6': [...SHARED, 'shared-items.lock', 'shared-items.override'],
  'marketing.campaign.template.ac7': ['campaign-templates.get'],
  'marketing.campaign.template.ac8': ['campaign-templates.get', 'activity-log.undo'],
};

async function sharedTip(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], text: string) {
  const name = tip();
  const made = await done(expect, accountScope(h, HARBOR_ADMIN), S.SharedItemCreate, { kind: 'campaign-template', name, definition: { text } }, `Harbor's template '${name}'`);
  const linked = await done(expect, accountScope(h, HARBOR_ADMIN), S.SharedItemLink, { id: made.id, subAccountIds: [h.world.subAccount('Acme').id, h.world.subAccount('Birch').id] }, 'linking it to Acme and Birch');
  return linked.item;
}

const textOf = async (h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], subAccount: string, id: string, who: string) =>
  (await done(expect, rest(h, who, subAccount), M.TemplateGet, { id }, `reading ${subAccount}'s copy`)).definition.text;

export default {
  'marketing.campaign.template.ac1': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Tip: water your plants on Mondays.', media: [{ url: 'https://cdn.example/plant.jpg', kind: 'image' }], scheduledAt: new Date(h.clock.now() + 86_400_000).toISOString() });
    const template = await done(expect, rest(h, SAM), M.TemplateCreate, { name: tip(), campaignId: p.id }, "saving it as 'weekly tip'");
    const fresh = await done(expect, rest(h, SAM), M.TemplateUse, { id: template.id }, 'starting a new post from it');
    expect.equal(
      { status: fresh.status, text: fresh.text, media: fresh.media.map((m) => [m.url, m.kind]), accounts: fresh.accountIds, at: fresh.scheduledAt },
      { status: 'draft', text: 'Tip: water your plants on Mondays.', media: [['https://cdn.example/plant.jpg', 'image']], accounts: [], at: null },
      'the new post is a draft with the same text and image, no Channel account and no date',
    );
  },

  'marketing.campaign.template.ac2': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'A post to keep.' });
    await asLacking(h, 'marketing', ['create'], async (d) => refused(expect, await call(d, M.TemplateCreate, { name: tip(), campaignId: p.id }), 'forbidden', 'saving it as a template'));
  },

  'marketing.campaign.template.ac3': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const file = await done(expect, rest(h, SAM), MD.MediaUpload, { name: 'weekly-tip-picture.png', contentType: 'image/png', contentBase64: b64(LOGO) }, 'uploading the image');
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Tip with a picture.', media: [{ fileId: file.id }] });
    const template = await done(expect, rest(h, SAM), M.TemplateCreate, { name: tip(), campaignId: p.id }, "saving 'weekly tip'");
    await done(expect, rest(h, SAM), MD.MediaDelete, { ids: [file.id] }, 'deleting the image from the media library');
    const before = (await done(expect, rest(h, SAM), M.PostList, { limit: 200 }, 'listing posts')).posts.length;
    const message = refused(expect, await call(rest(h, SAM), M.TemplateUse, { id: template.id }), 'invalid_input', 'starting a post from it');
    mentions(expect, message, ['weekly-tip-picture.png'], 'the error names the missing image');
    expect.equal((await done(expect, rest(h, SAM), M.PostList, { limit: 200 }, 'listing posts again')).posts.length, before, 'no draft is created');
  },

  'marketing.campaign.template.ac7': async ({ h, expect }) => {
    const template = await done(expect, rest(h, SAM), M.TemplateCreate, { name: tip(), definition: { text: 'Acme only.' } }, "Acme's template");
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.TemplateGet, { id: template.id }), 'not_found', "Birch's Admin fetching it by id");
  },

  'marketing.campaign.template.ac8': async ({ h, expect }) => {
    const template = await done(expect, rest(h, SAM), M.TemplateCreate, { name: tip(), definition: { text: 'Before the change.' } }, 'a template');
    await done(expect, rest(h, SAM), M.TemplateUpdate, { id: template.id, definition: { text: 'After the change.' } }, 'changing its text');
    await undoLast(h, expect, rest(h, SAM), template.id, 'undoing the change');
    expect.equal((await done(expect, rest(h, SAM), M.TemplateGet, { id: template.id }, 'reading it')).definition.text, 'Before the change.', 'the previous text is back');
  },
  'marketing.campaign.template.ac4': async ({ h, expect }) => {
    const item = await sharedTip(h, expect, 'Tip one.');
    const out = await done(expect, accountScope(h, HARBOR_ADMIN), S.SharedItemPublish, { id: item.id, definition: { text: 'Tip one, better.' } }, 'changing its text');
    const push = await waitPush(h, expect, out.push?.id ?? '', HARBOR_ADMIN);
    expect.equal(await textOf(h, expect, 'Acme', copyIn(h, item, 'Acme').objectId, 'Acme Admin'), 'Tip one, better.', "Acme's copy shows the new text");
    expect.equal(await textOf(h, expect, 'Birch', copyIn(h, item, 'Birch').objectId, BIRCH_ADMIN), 'Tip one, better.', "Birch's copy shows the new text");
    expect.ok(push.entryId !== null && push.entryId !== undefined, 'one grouped Activity log entry records the push');
  },

  'marketing.campaign.template.ac5': async ({ h, expect }) => {
    const item = await sharedTip(h, expect, 'Tip two.');
    const birchCopy = copyIn(h, item, 'Birch').objectId;
    await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), S.SharedItemOverride, { id: item.id }, "Birch overriding its copy");
    await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), M.TemplateUpdate, { id: birchCopy, definition: { text: 'Birch says it its way.' } }, "editing Birch's copy");
    const out = await done(expect, accountScope(h, HARBOR_ADMIN), S.SharedItemPublish, { id: item.id, definition: { text: 'Tip two, again.' } }, 'Harbor changing the template again');
    if (out.push) await waitPush(h, expect, out.push.id, HARBOR_ADMIN);
    expect.equal(await textOf(h, expect, 'Birch', birchCopy, BIRCH_ADMIN), 'Birch says it its way.', 'Birch keeps its own text');
    const now = await done(expect, accountScope(h, HARBOR_ADMIN), S.SharedItemGet, { id: item.id }, 'reading the Shared item');
    expect.equal(copyIn(h, now, 'Birch').state, 'overridden', 'and shows as overridden');
    expect.equal(await textOf(h, expect, 'Acme', copyIn(h, item, 'Acme').objectId, 'Acme Admin'), 'Tip two, again.', 'while Acme follows the change');
  },

  'marketing.campaign.template.ac6': async ({ h, expect }) => {
    const item = await sharedTip(h, expect, 'Tip three.');
    await done(expect, accountScope(h, HARBOR_ADMIN), S.SharedItemLock, { id: item.id, locked: true }, 'Harbor locking it');
    const message = refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), S.SharedItemOverride, { id: item.id }), 'forbidden', "Birch's Admin editing its copy");
    mentions(expect, message, ['Harbor'], 'saying Harbor locked it');
    expect.equal(await textOf(h, expect, 'Birch', copyIn(h, item, 'Birch').objectId, BIRCH_ADMIN), 'Tip three.', 'nothing changes');
  },

} satisfies Bindings;

export const failing: Bindings = {};
