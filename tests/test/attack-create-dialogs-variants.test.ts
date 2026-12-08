// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HarnessBrowser } from '../src/browser.ts';
import type { Harness } from '../src/index.ts';
import { bootShared } from './attack-shared.ts';
import { LOOKS, addDialogsSaveInView, sitesNewOffersBothWays, socialImportEndsOnTheFooter, webinarRegisteredAndWatched, type Break, type Ctx } from './attack-create-dialogs.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await bootShared();
  browser = await h.browser({ source: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const DESKTOP = LOOKS.slice(0, 1);
const SITES_DIALOG = /\/src\/sites\/projects\/create-dialog\.tsx/;
const CREATE_FOOTER = /\/src\/shared\/create-dialog\.tsx/;

interface Variant {
  check: string;
  run: (ctx: Ctx) => Promise<unknown>;
  broken: string;
  breaks: Break[];
  caught: RegExp;
}

const VARIANTS: Variant[] = [
  {
    check: 'Sites › New offers both ways',
    run: (ctx) => sitesNewOffersBothWays(ctx, DESKTOP, false),
    broken: 'a dialog that opens on its details, with no Create manually or Create with AI',
    breaks: [{ name: 'opens on details', module: SITES_DIALOG, find: /(useState|setStep)\((['"])way\2\)/g, put: '$1("details")' }],
    caught: /New opens on no Create manually and Create with AI/,
  },
  {
    check: 'Sites › New offers both ways',
    run: (ctx) => sitesNewOffersBothWays(ctx, DESKTOP, false),
    broken: "a type's own list that shows every type rather than its type as one chosen row",
    breaks: [{ name: 'every type always', module: SITES_DIALOG, find: '(initialType === null)', put: '(true)' }],
    caught: /Funnels: Create manually shows no chosen type/,
  },
  {
    check: 'Add Contact and Add Company save in view',
    run: (ctx) => addDialogsSaveInView(ctx, DESKTOP),
    broken: 'a create footer that scrolls away with the form',
    breaks: [{ name: 'footer not kept at the bottom', module: /\/src\/shared\/create-dialog\.tsx/, find: 'sticky -bottom-6', put: 'relative' }],
    caught: /Add Contact .*: Save is not in view to press as the dialog opens/,
  },
  {
    check: 'Import posts ends on the create footer',
    run: (ctx) => socialImportEndsOnTheFooter(ctx, DESKTOP),
    broken: 'a create footer that scrolls away with the rows',
    breaks: [{ name: 'footer not kept at the bottom', module: CREATE_FOOTER, find: 'sticky -bottom-6', put: 'relative' }],
    caught: /desktop-light, the import dialog checked: the footer is not (in the window|at the dialog's bottom)/,
  },
  {
    check: 'Import posts ends on the create footer',
    run: (ctx) => socialImportEndsOnTheFooter(ctx, DESKTOP),
    broken: 'a footer that keeps Cancel beside Done once imported',
    breaks: [{ name: 'Cancel always', module: CREATE_FOOTER, find: 'noCancel === true', put: 'false' }],
    caught: /the import dialog imported: the footer holds \["create-cancel","import-done"\]/,
  },
  {
    check: "the webinar's visitor watches with no media buttons",
    run: (ctx) => webinarRegisteredAndWatched(ctx, DESKTOP, null),
    broken: "a live room that gives the watch page's registrant the microphone, camera and screen-sharing buttons",
    breaks: [{ name: 'watch only ignored', module: /\/src\/shared\/live-room\.tsx/, find: /watchOnly \? null :/g, put: 'false ? null :' }],
    caught: /the attendee's room shows Microphone, Camera, Share your screen/,
  },
];

describe('the create dialog checks catch their broken variants', () => {
  for (const variant of VARIANTS) {
    it(`${variant.check} catches ${variant.broken}`, async () => {
      const failure = await variant.run({ h, browser, breaks: variant.breaks }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure, `${variant.check} passed on ${variant.broken}`).toBeInstanceOf(Error);
      expect(String(failure), String(failure).slice(0, 2000)).toMatch(variant.caught);
    }, 15 * 60_000);
  }
});
