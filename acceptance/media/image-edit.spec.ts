// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ACTIONS, lacking } from '../_support/platform.ts';
import { BIRCH_ADMIN, MISSING, call, done, forbidden, loggedBy, mentions, refused, rest, sameRefusal, withRole } from '../_support/crm.ts';
import { LOGO, M, MP4, PAGE_TOOLS, b64, fetchBytes, get, library, onAcmeHome, pageShows, pngSize, servesImage, upload } from './helpers.ts';

const VIEW_ONLY_MEDIA = lacking('media', ACTIONS.filter((a) => a !== 'view'));
const SQUARE = [{ op: 'crop', x: 0, y: 0, width: 2, height: 2 }] as const;
const QUARTER_TURN = [{ op: 'rotate', degrees: 90 }] as const;

export const uses: BindingFile['uses'] = {
  'media.image.edit.ac1': ['media.files.upload', 'media.files.get', 'media.files.search'],
  'media.image.edit.ac2': ['media.files.upload', 'media.files.get', ...PAGE_TOOLS],
  'media.image.edit.ac3': ['media.files.upload', 'media.files.get'],
  'media.image.edit.ac4': ['media.files.upload'],
  'media.image.edit.ac5': ['media.files.upload', 'media.files.get'],
  'media.image.edit.ac6': ['media.files.upload', 'media.files.get'],
};


export default {
  'media.image.edit.ac2': async ({ h, expect }) => {
    const logo = await upload(expect, rest(h, 'Sam'), 'logo.png');
    const page = await onAcmeHome(h, expect, logo);
    await pageShows(h, expect, page, logo, { width: 4, height: 2 }, "'Acme home' before");
    const rotated = await done(expect, rest(h, 'Sam'), M.ImageEdit, { id: logo.id, operations: [...QUARTER_TURN], saveAs: 'version' }, 'rotating it and saving a new version');
    expect.equal([rotated.id, rotated.version], [logo.id, logo.version + 1], 'a new version of the same file');
    await pageShows(h, expect, page, logo, { width: 2, height: 4 }, 'the page shows the rotated logo');
    const versions = (await get(h, expect, logo.id)).versions;
    expect.ok(versions.some((v) => !v.current && v.version === logo.version && v.width === 4 && v.height === 2), `the earlier version is listed under the file's versions (${JSON.stringify(versions)})`);
  },
  'media.image.edit.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const logo = await upload(expect, rest(h, 'Owner of Harbor'), 'logo.png');
      const square = await done(expect, d, M.ImageEdit, { id: logo.id, operations: [...SQUARE], saveAs: 'new-file', name: 'logo-square.png' }, `cropping to a square over ${d.surface}`);
      expect.ok(square.id !== logo.id, 'the result is a new file');
      expect.equal([square.name, square.width, square.height], ['logo-square.png', 2, 2], 'logo-square.png is a 2 by 2 square');
      expect.ok((await library(h, expect)).some((f) => f.id === square.id && f.name === 'logo-square.png'), 'logo-square.png is listed');
      await servesImage(h, expect, square, { width: 2, height: 2 }, 'logo-square.png');
      const original = await get(h, expect, logo.id);
      expect.equal([original.version, original.width, original.height, original.versions.length], [1, 4, 2, 1], 'logo.png is unchanged, with one version');
      const { bytes } = await fetchBytes(h, original.publicUrl);
      expect.equal(b64(bytes), b64(LOGO), 'logo.png still serves its own bytes');
      await loggedBy(h, expect, square.id, 'Sam', 'saving logo-square.png');
    }
  },
  'media.image.edit.ac3': async ({ h, expect }) => {
    const logo = await upload(expect, rest(h, 'Owner of Harbor'), 'logo.png');
    await withRole(h, 'Kim', VIEW_ONLY_MEDIA, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, M.ImageEdit, { id: logo.id, operations: [...SQUARE], saveAs: 'version' }), `saving a cropped version over ${d.surface}`);
      }
    });
    const after = await get(h, expect, logo.id);
    expect.equal([after.version, after.width, after.height], [1, 4, 2], 'the file is unchanged');
    await servesImage(h, expect, after, { width: 4, height: 2 }, 'logo.png');
  },
  'media.image.edit.ac4': async ({ h, expect }) => {
    const intro = await upload(expect, rest(h, 'Owner of Harbor'), 'intro.mp4', MP4, 'video/mp4');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const message = refused(expect, await call(d, M.ImageEdit, { id: intro.id, operations: [...QUARTER_TURN], saveAs: 'version' }), 'invalid_input', `editing intro.mp4 over ${d.surface}`, 'id');
      mentions(expect, message, ['only images'], 'only images can be edited here');
    }
  },
  'media.image.edit.ac5': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const logo = await upload(expect, sam, 'logo.png');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const rotated = await done(expect, sam, M.ImageEdit, { id: logo.id, operations: [...QUARTER_TURN], saveAs: 'version' }, 'saving a rotated version');
      expect.equal([rotated.id, rotated.publicUrl, rotated.width, rotated.height], [logo.id, logo.publicUrl, 2, 4], 'the same file, at its address, rotated');
      await servesImage(h, expect, logo, { width: 2, height: 4 }, 'where logo.png is used, after the rotation');
      const detail = await get(h, expect, logo.id);
      const earlier = detail.versions.filter((v) => !v.current && v.width === 4 && v.height === 2).map((v) => v.version);
      const first = earlier[0];
      if (first === undefined) throw new Error(`no earlier unrotated version is listed: ${JSON.stringify(detail.versions)}`);
      const restored = await done(expect, d, M.VersionRestore, { id: logo.id, version: first }, `restoring the earlier version over ${d.surface}`);
      expect.equal([restored.width, restored.height], [4, 2], 'logo.png is the unrotated image again');
      expect.ok(restored.version > rotated.version, 'as a new version, so the rotated one stays listed');
      await servesImage(h, expect, logo, { width: 4, height: 2 }, 'everywhere logo.png is used');
      await loggedBy(h, expect, logo.id, 'Sam', 'the restore');
    }
  },
  'media.image.edit.ac6': async ({ h, expect }) => {
    const logo = await upload(expect, rest(h, 'Owner of Harbor'), 'logo.png');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    for (const saveAs of ['version', 'new-file'] as const) {
      sameRefusal(
        expect,
        await call(birch, M.ImageEdit, { id: logo.id, operations: [...QUARTER_TURN], saveAs, name: 'stolen.png' }),
        await call(birch, M.ImageEdit, { id: MISSING, operations: [...QUARTER_TURN], saveAs, name: 'stolen.png' }),
        `the Admin of Birch editing Acme's logo.png (${saveAs})`,
      );
    }
    const after = await get(h, expect, logo.id);
    expect.equal([after.version, after.width, after.height], [1, 4, 2], 'nothing changes');
    expect.equal(pngSize((await fetchBytes(h, after.publicUrl)).bytes), { width: 4, height: 2 }, 'it still serves the original');
    expect.ok(!(await library(h, expect, { who: BIRCH_ADMIN, subAccount: 'Birch' })).some((f) => f.name === 'stolen.png'), 'and Birch gains no copy');
  },
} satisfies Bindings;
