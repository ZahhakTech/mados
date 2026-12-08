// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { readClaims, signClaims } from '@mados/tools';
import { boot } from '../src/index.ts';
import { b64, LOGO } from '../src/images.ts';
import { ok } from './attack-phone.ts';

it('serves the same image through its opaque public address, an existing public link and a temporary link through trash and restore', async () => {
  const fileSecret = randomBytes(32);
  const h = await boot({ records: { fileSecret } });
  try {
    const user = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    const file = ok<{ id: string; publicUrl: string }>(await user.call('media.files.upload', {
      name: 'open-day.png', contentType: 'image/png', contentBase64: b64(LOGO),
    }), 'upload the open day image');
    const get = async () => ok<{ publicUrl: string; link: { url: string }; usedIn: { id: string }[] }>(
      await user.call('media.files.get', { id: file.id }), 'read the library image',
    );
    const first = await get();
    expect(first.publicUrl).toBe(file.publicUrl);
    const temporary = new URL(first.link.url);
    const claims = readClaims(fileSecret, temporary.pathname.slice('/files/'.length))?.claims as { a: string; s: string; f: string; e: number };
    expect(claims.e).toBeGreaterThan(h.clock.now() / 1000);
    const previous = new URL('/files/' + signClaims(fileSecret, { a: claims.a, s: claims.s, f: claims.f, p: 1 }), temporary).href;
    const template = ok<{ id: string }>(await user.call('email-templates.create', {
      name: 'Open day reminder', subject: 'See you there',
      document: [{ type: 'image', props: { src: previous, alt: 'Open day' } }],
    }), 'save the template with the earlier public link');
    const urls = [file.publicUrl, previous, temporary.href];
    expect(new Set(urls).size).toBe(3);
    for (const part of new URL(file.publicUrl).pathname.slice('/files/'.length).split('.')) {
      const decoded = Buffer.from(part, 'base64url').toString();
      for (const id of [claims.a, claims.s, claims.f, file.id]) {
        expect(decoded).not.toContain(id);
        expect(part).not.toContain(id);
      }
    }
    expect((await get()).usedIn.map(ref => ref.id)).toContain(template.id);
    const verifyBytes = async () => {
      for (const url of urls) {
        const response = await h.fetch(url, { method: 'GET', headers: {} });
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(LOGO);
      }
    };
    await verifyBytes();
    ok(await user.call('media.files.delete', { ids: [file.id] }), 'move the image to trash');
    for (const url of urls) expect((await h.fetch(url, { method: 'GET', headers: {} })).status).toBe(404);
    ok(await user.call('media.files.restore', { ids: [file.id] }), 'restore the image');
    expect((await get()).publicUrl).toBe(file.publicUrl);
    await verifyBytes();
  } finally { await h.close(); }
});
