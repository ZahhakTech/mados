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

const check = (name: string) => attackCheck('assistant-part4.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe("the assistant's change list", () => {
  it('a send is folded with the reads with no Undo; the change beside it keeps its Undo', () => check('a send the answer made is folded with the reads, with no Undo, and the change beside it keeps its Undo'), T);
});

describe('words typed and not sent', () => {
  it('survive Esc, the close button and Ctrl/Cmd+J, until sent', () => check('words typed and not sent survive Esc and the close button, reopened by the button or Ctrl/Cmd+J, until sent'), T);
  it("survive an Ask AI opening with no words of its own", () => check('an Ask AI opening with no words of its own keeps the words typed, its chip added'), T);
  it("regression: a Design idea's words closed unsent do not follow to another screen without their chip", () => check("a Design idea's words closed unsent do not follow to another screen without their chip"), T);
  it("regression: a form's chip closed with Ctrl/Cmd+J does not come back on another screen", () => check("a form's chip closed with Ctrl/Cmd+J does not come back on another screen"), T);
});

describe('on a phone, 390 by 844', () => {
  it('the panel empty with its suggestions', () => check('on a phone: the panel empty with its suggestions'), T);
  it("the panel with a form's chip and several lines", () => check("on a phone: the panel with a form's chip and several lines"), T);
  it("an answer's change rows with Undo, and the model menu open", () => check("on a phone: an answer's change row with its Undo, and the model menu open"), T);
  it("the AI image dialog's box and mic", () => check("on a phone: the AI image dialog's box and its mic"), T);
});
