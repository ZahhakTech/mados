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

const check = (name: string) => attackCheck('dictation.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;


describe('the reply boxes', () => {
  it('the Conversations reply: appends, Done leaves the words, the model replaces them, Cancel and Esc put the box back, nothing is sent', () => check('the Conversations reply: dictation appends, Done leaves the words, the model replaces them, Cancel puts the box back, nothing is sent'), T);
  it('the review reply: the same, and nothing is posted', () => check('the review reply: dictation appends, Done leaves the words, the model replaces them, Cancel puts the box back, nothing is posted'), T);
  it('the review reply and the editor: nothing heard and a blocked microphone each say so, the box kept, nothing written down', () => check('the review reply and the editor: nothing heard and a blocked microphone each say so, with the box kept and nothing written down'), T);
  it('regression: the Conversations reply at 1440px: Done and Cancel can be pressed while recording', () => check('the Conversations reply at 1440px: while recording, Done and Cancel can be pressed (nothing covers them)'), T);
  it('regression: the Conversations reply on a phone: the mic, Done and Cancel can be tapped', () => check('the Conversations reply on a phone (390px): the mic, Done and Cancel can be tapped (nothing covers them)'), T);
  it('regression: their recording shows a level meter and the time', () => check("the reply boxes' recording shows a level meter and the time"), T);
  it('regression: words typed while listening are not lost to the next live words', () => check('the reply box: words typed while listening are not lost to the next live words'), T);
});

describe("the site editor's Ask AI", () => {
  it('the words show as the person talks, Done leaves them, sites.editor.transcribe replaces them, Cancel and Esc put the box back', () => check("the site editor's Ask AI: the words show as the person talks, Done leaves them, its own transcription replaces them, Cancel and Esc put the box back"), T);
});

describe('after Done', () => {
  it('regression: the review reply: the cursor waits after the words', () => check('the review reply: after Done the cursor waits after the words'), T);
  it("regression: the editor's Ask AI: the cursor waits after the words", () => check("the site editor's Ask AI: after Done the cursor waits after the words"), T);
});
