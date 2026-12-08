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

const check = (name: string) => attackCheck('editor-part3.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe("a part's look through the tools", () => {
  it('saves through sites.pages.update and sites.files.write, and the published page draws it as a class rule', () => check("a part's look saves through sites.pages.update and sites.files.write and the published page draws it as a class rule"), T);
  it('a bad look is refused at <part>.props.look by both tools', () => check('a bad look is refused at <part>.props.look, through sites.pages.update and sites.files.write'), T);
});

describe("the editor's picture tools", () => {
  it('upload puts a picture in the media library with its public address, listed and served, and the published page shows it', () => check("the editor's upload puts a picture in the media library and answers its public address, which the library lists and serves"), T);
  it('refused: another project, files that are not pictures, a read-only session; the token never reaches media.files.*', () => check("the editor's media tools are refused on another project, for a file that is not a picture, and for a read-only session; the token never reaches media.files.*"), T);
  it('regression: a Role that may not view the media library gets an empty list, not an error', () => check('a Role that may not view the media library gets an empty list from the editor, not an error, where the Admin sees pictures'), T);
  it('regression: a Role that may not add to the media library cannot add through the editor either', () => check('a Role that may not add to the media library cannot add to it through the editor'), T);
});

describe('the page editor in the app', () => {
  it("inner pick: a section's button shows only its words and link; Whole hero and another part clear it", () => check('a click inside a section picks its button, the settings show only its words and link, Whole hero goes back, and another part clears the pick'), T);
  it("regression: inner pick: a split hero's picture on the canvas shows only Picture and its words", () => check("a click on a split hero's picture on the canvas picks it: the settings show only Picture and its words"), T);
  it('the link picker saves each kind and the published link goes there', () => check("the link picker offers each kind of link, each saves its value, and the published page's link goes there"), T);
  it('Upload and Media library in a picture setting', () => check("a picture setting's Upload puts the file in the media library and on the canvas and the published page; Media library places a picture of the library"), T);
  it("the Styles tab's spacing box, border and corners change the canvas and save", () => check("the Styles tab's spacing box, border and corners change the part on the canvas and save"), T);
  it('regression: a line height typed as a person types it saves', () => check('a line height typed into the Styles tab as a person types it (1.4) saves as 1.4'), T);
  it('the Pages drawer copies, moves, deletes, sets details and adds; the editor still saves', () => check("the Pages drawer copies, moves, deletes, sets a page's details and adds a page that opens, and the editor still saves the open page"), T);
  it("regression: after a change saved on the canvas the drawer's Move up still applies", () => check("after a change saved on the canvas, the Pages drawer's Move up still applies"), T);
  it('regression: after the open page is moved down in the drawer the editor stays on it', () => check('after the open page is moved down in the Pages drawer, the editor stays on that page and still saves it'), T);
  it('the Add panel draws previews in shadow roots', () => check('the Add panel draws each section and simple element small, in a shadow root holding its rendered markup'), T);
  it('regression: a Heading added with a section selected goes inside it and saves', () => check('a Heading added with a section selected goes inside that section and saves'), T);
  it('a section added with a section selected goes after it and saves', () => check('a section added with a section selected goes after it and saves'), T);
  it('regression: an element added with nothing selected gets a section of its own and saves', () => check('an element added with nothing selected gets a new section of its own and saves'), T);
});
