// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootShared } from './attack-shared.ts';
import {
  documentPreviewShowsThePdf,
  emailFrameIsSandboxed,
  emailPreviewShowsTheRender,
  noEmailOrPaymentsSeesNoPreview,
  previewFixture,
  previewsKeepToTheirSubAccount,
  widgetPreviewOnBothWidths,
} from './attack-template-previews.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootShared();
  await previewFixture(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const LONG = 8 * 60_000;

describe('each type previews its own template', () => {
  it("email: the preview shows the template's render, desktop and phone change the frame and the render, Close goes back, and Use this template starts from it", () => emailPreviewShowsTheRender(h), LONG);
  it("email: the frame is sandboxed with nothing allowed; script in a saved template or slipped into the render never runs, reaches the app's window or sends its cookie", () => emailFrameIsSandboxed(h), LONG);
  it('documents: a saved template previews as its inked PDF pages with no width toggle, Use this template starts the editor and a document from it, and built-in starters offer no Preview', () => documentPreviewShowsThePdf(h), LONG);
  it('review widgets: the preview still draws the widget live, on desktop, on a phone width and back', () => widgetPreviewOnBothWidths(h), LONG);
});

describe('previews keep to their Sub-account', () => {
  it("Acme never previews Birch's email or document template, over REST or from a forged card, and the agency page previews in the client picked", () => previewsKeepToTheirSubAccount(h), LONG);
});

describe('rights', () => {
  it('a Role without Email or Payments sees no preview and a clean screen, and losing the right with the library open gives a clean refusal', () => noEmailOrPaymentsSeesNoPreview(h), LONG);
});
