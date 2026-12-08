// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { lacking } from '../_support/platform.ts';
import {
  BIRCH_ADMIN, MISSING, call, checkLink, downloads, entries, forbidden, loggedBy, loggedByAssistant, mentions, refused, rest, sameRefusal, shaped, userId, withRole,
} from '../_support/crm.ts';
import { LOGO, M, PDF_BYTES, PROGRAM, b64, fetchBytes, get, inFolder, library, tooBigImage, upload } from './helpers.ts';

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>');

export const uses: BindingFile['uses'] = {
  'media.file.upload.ac2': ['media.files.search'],
  'media.file.upload.ac3': ['media.files.search'],
  'media.file.upload.ac4': ['media.files.search'],
  'media.file.upload.ac7': ['media.files.search'],
};

export const pending: BindingFile['pending'] = {
  'media.file.upload.ac6': 'takes a photo with the mobile app\'s camera, and the harness has no mobile session or camera yet',
};

export default {
  'media.file.upload.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const file = await upload(expect, d, 'logo.png');
      expect.equal([file.kind, file.contentType, file.size, file.width, file.height], ['image', 'image/png', LOGO.length, 4, 2], `its type, size and dimensions over ${d.surface}`);
      const row = (await inFolder(h, expect, null, 'Sam')).find((f) => f.id === file.id);
      expect.ok(row !== undefined, `logo.png is listed over ${d.surface}`);
      expect.ok(row?.thumbnail !== null && row?.thumbnail !== undefined, 'with a thumbnail');
      if (row?.thumbnail) {
        const thumb = await checkLink(h, expect, row.thumbnail, 'the thumbnail');
        expect.ok((thumb.headers.get('content-type') ?? '').startsWith('image/'), 'the thumbnail is an image');
      }
      const detail = await get(h, expect, file.id, 'Sam');
      const response = await checkLink(h, expect, detail.link, 'logo.png');
      expect.equal(Buffer.from(await response.arrayBuffer()).toString('base64'), b64(LOGO), 'the link serves logo.png');
      await loggedBy(h, expect, file.id, 'Sam', 'the upload');
      expect.equal((await entries(h, file.id)).length, 1, 'in one Activity log entry');
    }
  },
  'media.file.upload.ac2': async ({ h, expect }) => {
    const before = (await library(h, expect)).length;
    await withRole(h, 'Kim', lacking('media', ['create']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, M.MediaUpload, { name: 'logo.png', contentType: 'image/png', contentBase64: b64(LOGO) }), `uploading over ${d.surface}`);
      }
    });
    expect.equal((await library(h, expect)).length, before, 'nothing is stored');
  },
  'media.file.upload.ac3': async ({ h, expect }) => {
    const before = (await library(h, expect)).length;
    const message = refused(
      expect,
      await call(rest(h, 'Sam'), M.MediaUpload, { name: 'huge.png', contentType: 'image/png', contentBase64: tooBigImage() }),
      'invalid_input',
      'an image above the image limit',
      'contentBase64',
    );
    mentions(expect, message, ['25 MB'], 'the error names the limit');
    expect.equal((await library(h, expect)).length, before, 'nothing is stored');
  },
  'media.file.upload.ac4': async ({ h, expect }) => {
    const before = (await library(h, expect)).length;
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const message = refused(
        expect,
        await call(d, M.MediaUpload, { name: 'photo.jpg', contentType: 'image/jpeg', contentBase64: b64(PROGRAM) }),
        'invalid_input',
        `a program named photo.jpg over ${d.surface}`,
        'contentBase64',
      );
      mentions(expect, message, ['not an image'], 'it says the content is not an image');
    }
    expect.equal((await library(h, expect)).length, before, 'nothing is stored');
  },
  'media.file.upload.ac5': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    for (const [name, type, bytes] of [['icon.svg', 'image/svg+xml', SVG], ['page.html', 'text/html', HTML]] as const) {
      const file = await upload(expect, sam, name, bytes, type);
      const detail = await get(h, expect, file.id, 'Sam');
      downloads(expect, await checkLink(h, expect, detail.link, name), `${name} opened from the library`);
      const { response } = await fetchBytes(h, file.publicUrl);
      downloads(expect, response, `${name} opened from its public address`);
    }
  },
  'media.file.upload.ac7': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const outcome = await call(assistant.driver('mcp'), M.MediaUpload, { name: 'price-list.pdf', contentType: 'application/pdf', contentBase64: b64(PDF_BYTES) }, { operationId: randomUUID() });
    const file = shaped(expect, M.MediaUpload, outcome, 'the assistant uploading price-list.pdf');
    expect.equal([file.kind, file.uploadedBy], ['document', userId(h, 'Sam')], "a document, owned by the assistant's User");
    expect.ok((await library(h, expect)).some((f) => f.id === file.id && f.name === 'price-list.pdf'), 'price-list.pdf is listed');
    await loggedByAssistant(h, expect, file.id, assistant.grant.id, 'Sam', 'the upload');
  },
  'media.file.upload.ac8': async ({ h, expect }) => {
    const logo = await upload(expect, rest(h, 'Sam'), 'logo.png');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, M.MediaGet, { id: logo.id }), await call(birch, M.MediaGet, { id: MISSING }), "the Admin of Birch asks for Acme's logo.png");
  },
} satisfies Bindings;
