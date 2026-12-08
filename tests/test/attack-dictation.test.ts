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

describe('while recording', () => {
  it('the words show as the person talks, still-heard words replaced, with the level meter and the time', () => check('the AI image box: the words show as the person talks, with the level meter and the time'), T);
});

describe('Done', () => {
  it("leaves the live words, editable, the cursor after them, sends only ai.speech.transcribe, and the model's words replace them", () => check("the AI image box: Done leaves the live words and sends only the transcription, whose words then replace them"), T);
  it("does not let the model's words replace live words the person changed first", () => check("the AI image box: live words the person changed after Done are not replaced by the model's"), T);
  it('with no speech recognition, "Writing what you said" shows until the model\'s words come, appended to typed text', () => check('with no speech recognition: "Writing what you said" shows until the model\'s words come, after the typed text'), T);
  it('regression: with no speech recognition, words typed while it is written down are kept and what was said is written', () => check('with no speech recognition, words typed while "Writing what you said" shows are kept and what was said is still written'), T);
});

describe('Cancel and Esc', () => {
  it('Cancel puts back exactly what was there; nothing is sent, asked or held', () => check('the AI image box: Cancel puts back exactly what the box held, and nothing is written down'), T);
  it('regression: Esc in the AI image dialog puts back the text and the dialog stays open', () => check('the AI image dialog: Esc while recording puts back the text, and the dialog stays open'), T);
});

describe('the assistant panel', () => {
  it('dictates into its box; Esc puts back the text with the panel open; nothing is sent until Send, which sends text', () => check("the assistant panel: its mic dictates into the box, Esc puts back the text with the panel open, and nothing is sent until Send"), T);
});

describe('what cannot be dictated', () => {
  it('nothing heard says so, puts the box back, asks no model and holds nothing (AI image box and panel)', () => check('nothing heard: the box says so and is put back, with no model asked and nothing held'), T);
  it('a blocked microphone and no microphone each say so (AI image box and panel)', () => check('a blocked microphone, or none, each says so and the box is kept'), T);
});

describe('on a phone, 390 by 844', () => {
  it('the panel and the AI image box dictate by touch', () => check('on a phone: the panel and the AI image box dictate by touch'), T);
});
