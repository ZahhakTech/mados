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

const check = (name: string) => attackCheck('chat-editor.ts', name, { h, expect: acceptanceExpect });

describe("the chat widget's editor", () => {
  it("regression: the editor's preview takes no message it then drops: typing and sending do nothing in a preview marked as a sample, or what is sent reaches Conversations (sites.chat-widget.design.ac9)", async () => {
    await check("the editor's preview takes no message it then drops");
  }, 300_000);

  it("regression: the editor offers 'Open test page', and a visitor's message written on that page reaches Conversations as a live chat conversation of the chat widget (sites.chat-widget.design.ac10)", async () => {
    await check("the editor's test page takes a visitor's message into Conversations");
  }, 300_000);

  it("regression: the editor's preview draws the contact form step, its message, the ticked fields and the button text, as they are changed (sites.chat-widget.design.ac11)", async () => {
    await check("the editor's preview draws the contact form step");
  }, 300_000);
});
