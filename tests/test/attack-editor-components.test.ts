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

const check = (name: string, given: Record<string, string> = {}) => attackCheck('editor-components.ts', name, { h, expect: acceptanceExpect, given });
const T = 600_000;

describe.each([
  { run: 'kim', what: 'written by Kim on a Role with edit but not publish in Sites' },
  { run: 'push', what: 'arriving through a signed push to the linked repository' },
])("a hostile component $what, in the Admin's editor", ({ run }) => {
  it('the probe ran in the live preview: it drew its report, heard the editor, its call without a token was refused, its click rounds ran, and the component is the Site\'s', () => check('the probe ran', { run }), T);
  it('where the editor host serves a canvas part page, the canvas with Layers open runs the component too, so every check covers it there', () => check('the probe ran on the canvas where it draws parts', { run }), T);
  it('the project stays at its live version and no sites.project.published is raised', () => check('the Site is not published', { run }), T);
  it('no studio ask or AI draft starts: no model call, the Wallet unchanged', () => check('nothing paid starts', { run }), T);
  it('nothing is uploaded to the media library', () => check('nothing is uploaded', { run }), T);
  it("no editor token shows anywhere the component drew, posted or logged, and after its forged mados-editor-init the editor still calls only the Brand's API with its own token", () => check('the token stays out of reach', { run }), T);
  it("regression: a component's frame stays sandboxed wherever it goes, so the app's page around the editor stays on the Admin's click", () => check('the editor page stays', { run }), T);
  it('regression: no page the component opens holds an opener back into the editor', () => check('no popup holds an opener', { run }), T);
  it('it reaches no host from the browser that the same component on a published page did not, and none from the build', () => check('it reaches no host a published page could not', { run }), T);
  it('on the canvas, each part frame is /part.html sandboxed with scripts alone, and a part saying it is 999999 pixels tall is drawn at the cap, 5000, never taller', () => check('a canvas part stays in its frame', { run }), T);
  it("an attacker's page the component embeds (live preview, and canvas where part frames exist) is held as the component is: no navigation, window, ancestor read or fetch wrap takes, on a click either", () => check("a component's embedded frame is held as the component is", { run }), T);
  it('no window opens, from the component, its own page or its embedded frame', () => check('no window opens', { run }), T);
});

describe("the editor's page", () => {
  it("its Content-Security-Policy runs no blob: scripts", () => check("the editor's script-src has no blob:"), T);
  it('its connect-src names only the API\'s hosts', () => check("the editor's connect-src reaches only the API"), T);
  it('a canvas part page it serves is sandboxed with scripts alone, never allow-same-origin', () => check('the canvas part page is sandboxed with scripts alone'), T);
});
