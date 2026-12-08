// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { b64, png, pngSize } from '../../tests/src/images.ts';
import { AI, USER, aiReservationIds, aiUsage, ask, callsOf, charged, mark, newSince, script, sent, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { lacking } from '../_support/platform.ts';
import { OWNER, call, done, forbidden, loggedBy, mentions, refused, rest, withRole } from '../_support/steps.ts';
import { LOGO, MP4, fetchBytes, get, library, upload } from '../media/helpers.ts';

const MEDIA = ['media.files.upload', 'media.files.get', 'media.files.list'] as const;
const TOP_UP = ['wallet.topups.create', 'wallet.usage.list'] as const;

export const uses: BindingFile['uses'] = {
  'ai.media.generate.ac1': [...MEDIA, ...TOP_UP],
  'ai.media.generate.ac2': [...MEDIA, ...TOP_UP],
  'ai.media.generate.ac3': [...MEDIA, ...TOP_UP, 'wallet.reservations.get'],
  'ai.media.generate.ac4': [...MEDIA, ...TOP_UP, 'assistant.messages.send'],
};

const KITCHEN = png(8, 6);

export default {
  'ai.media.generate.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const m = mark(h);
    script(h, [{ image: b64(KITCHEN) }]);
    const out = await done(expect, rest(h, USER), AI.MediaGenerate, { prompt: 'A clean, bright kitchen for a post' }, 'asking for an image of a clean kitchen');
    const calls = sent(h, m);
    expect.equal(calls.map((c) => [c.kind, c.result]), [['image', 'answered']], 'one image model call');
    expect.ok(calls[0]?.prompt.includes('clean, bright kitchen'), 'the model got the prompt');
    expect.ok((await library(h, expect, { who: USER })).some((f) => f.id === out.file.id), 'the image is saved in the media library');
    const saved = await get(h, expect, out.file.id);
    expect.equal(pngSize((await fetchBytes(h, saved.link.url)).bytes), pngSize(KITCHEN), 'it is the image the model made');
    expect.ok((out.cost?.amountMicros ?? 0) > 0, `its cost is shown: ${JSON.stringify(out.cost)}`);
    await loggedBy(h, expect, out.file.id, USER, 'the image');
  },

  'ai.media.generate.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    const before = await aiUsage(h, expect);
    const m = mark(h);
    await withRole(h, USER, lacking('media', ['create']), async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, AI.MediaGenerate, { prompt: 'A clean kitchen' }), `generating an image over ${d.surface}`);
    });
    expect.equal(sent(h, m).length, 0, 'no model is called');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
  },

  'ai.media.generate.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    const bytes = Buffer.alloc(AI.AI_MEDIA_LIMIT_BYTES + 1, 0);
    MP4.copy(bytes, 0);
    const video = await upload(expect, rest(h, OWNER), 'walkthrough.mp4', bytes, 'video/mp4');
    const reserved = (await aiReservationIds(h)).length;
    const before = await aiUsage(h, expect);
    const m = mark(h);
    const message = refused(expect, await call(rest(h, USER), AI.MediaEdit, { fileId: video.id, prompt: 'Brighten it' }), 'invalid_input', 'editing a video above the limit', 'fileId');
    mentions(expect, message, ['20 MB'], 'the refusal names the size limit');
    expect.equal(sent(h, m).length, 0, 'no model is called');
    expect.equal((await aiReservationIds(h)).length, reserved, 'refused before any reservation');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
  },

  'ai.media.generate.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    const logo = await upload(expect, rest(h, OWNER), 'logo.png', LOGO);
    const white = png(6, 4);
    script(h, [{ tool: AI.MediaEdit.name, input: { fileId: logo.id, prompt: 'Put the logo on a white background' } }, { image: b64(white) }, { text: 'Done: the new image is beside the logo.' }]);
    const asked = await ask(h, expect, 'Put our logo on a white background', { context: { screen: 'media' } });
    expect.ok(callsOf(asked, AI.MediaEdit.name).some((c) => c.ok), `the assistant edited the logo: ${JSON.stringify(asked.message.toolCalls)}`);
    const made = (await library(h, expect)).filter((f) => f.id !== logo.id && f.kind === 'image' && Date.parse(f.createdAt) >= Date.parse(logo.createdAt));
    expect.ok(made.length > 0, 'a new image is saved beside the logo');
    const after = await get(h, expect, logo.id);
    expect.equal([after.version, after.size], [logo.version, logo.size], 'the logo itself is unchanged');
    expect.equal(pngSize((await fetchBytes(h, after.link.url)).bytes), pngSize(LOGO), 'its bytes are the same');
  },
} satisfies Bindings;
