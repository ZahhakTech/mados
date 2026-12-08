// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot, type Driver } from '../src/index.ts';
import { entryOf, ok, rest } from './attack-account.ts';

const ICON = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAwPCfAUIBABvyA/3MQfc+AAAAAElFTkSuQmCC';

it('an Account owner selects a client’s uploaded image as its logo, clears it, and undoes each change', async () => {
  const h = await boot();
  try {
    const id = h.world.subAccount('Birch').id;
    const owner = rest(h, 'Owner of Harbor', null);
    const manager = rest(h, 'Birch Admin', 'Birch');
    const logo = async (driver: Driver) => ok<{ logoFileId: string | null }>(await driver.call('clients.get', { id }), 'read Birch’s business profile').logoFileId;
    const initial = await logo(manager);
    const uploaded = ok<{ id: string }>(await manager.call('media.files.upload', {
      name: 'Library icon.png', contentType: 'image/png', contentBase64: ICON,
    }), 'upload the business’s image');
    const selected = await owner.call('clients.update', { id, logoFileId: uploaded.id });
    ok(selected, 'select the image from Account settings');
    expect(await logo(owner)).toBe(uploaded.id);
    expect(await logo(manager)).toBe(uploaded.id);
    const cleared = await manager.call('clients.update', { id, logoFileId: null });
    ok(cleared, 'clear the logo in the business profile');
    expect(await logo(owner)).toBeNull();
    ok(await manager.call('activity-log.undo', { entryId: entryOf(cleared, 'clear the logo') }), 'undo clearing the logo');
    expect(await logo(manager)).toBe(uploaded.id);
    ok(await owner.call('activity-log.undo', { entryId: entryOf(selected, 'select the logo') }), 'undo selecting the image');
    expect(await logo(owner)).toBe(initial);
  } finally { await h.close(); }
}, 120_000);

it('a document mistakenly selected as a logo leaves the previously selected image in place', async () => {
  const h = await boot();
  try {
    const id = h.world.subAccount('Cedar').id;
    const owner = rest(h, 'Owner of Harbor', null);
    const manager = rest(h, 'Cedar Admin', 'Cedar');
    const image = ok<{ id: string }>(await manager.call('media.files.upload', { name: 'Logo.png', contentType: 'image/png', contentBase64: ICON }), 'upload the logo');
    const document = ok<{ id: string }>(await manager.call('media.files.upload', {
      name: 'Opening hours.txt', contentType: 'text/plain', contentBase64: Buffer.from('Monday to Friday, 9 am to 5 pm.').toString('base64'),
    }), 'upload the opening hours document');
    ok(await manager.call('clients.update', { id, logoFileId: image.id }), 'select the valid logo from the business');
    const result = await owner.call('clients.update', { id, logoFileId: document.id });
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.error.fields).toContainEqual(expect.objectContaining({ path: 'logoFileId' }));
    expect(ok<{ logoFileId: string }>(await owner.call('clients.get', { id }), 'read Cedar’s active logo').logoFileId).toBe(image.id);
  } finally { await h.close(); }
}, 120_000);
