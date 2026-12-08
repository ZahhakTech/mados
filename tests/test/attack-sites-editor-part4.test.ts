// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => attackCheck('editor-part4.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe("the Add panel's previews", () => {
  it("each tile's drawing is visible inside its tile: a size, inside the tile, its words there, not one blank colour", () => check("each Add panel preview's drawing is visible inside its tile: a size, inside the tile, its words there, and not one blank colour"), T);
});

describe("a section's button and picture styled on their own", () => {
  it("the hero's button: Fill and Corners save in look.parts.button and change only that button on the canvas and the published page", () => check("a hero's button picked on the canvas takes Fill and Corners from the Styles tab: look.parts.button saves, and only that button changes on the canvas and the published page"), T);
  it("the hero's picture: Corners and Border save in look.parts.image and change only the picture on the canvas and the published page", () => check("a hero's picture picked on the canvas takes Corners and Border from the Styles tab: look.parts.image saves, and only the picture changes on the canvas and the published page"), T);
  it("a Size typed for the hero's button does not follow to a button picked in another section", () => check("a Size typed for the hero's button does not follow to a button picked in another section: its Size field is empty and its look.parts.button gets no 20"), T);
});

describe('adding with nothing selected', () => {
  it('a Button, a section and an Image go before the footer and save; the Image with its placeholder, 640 wide', () => check('with nothing selected, a Button, a section and an Image added from the Add panel each land before the footer and save; the Image with its placeholder, 640 wide'), T);
});
