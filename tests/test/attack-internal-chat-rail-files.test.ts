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

const check = (name: string) => attackCheck('internal-chat-rail-files.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('Inbox rail and Internal chat settings and files', () => {
  it('the rail shows on the inbox and on Internal chat, marks the current one, and switches between them', async () => {
    await check('the rail shows on the inbox and on Internal chat and switches between them');
  }, T);

  it('regression: on Internal chat the rail marks only Internal chat as the current page, not Team inbox too', async () => {
    await check('on Internal chat the rail marks only Internal chat as the current page');
  }, T);

  it("Kim's message to Sam shows on his rail's badge on the inbox without opening Internal chat, and clears once he reads it", async () => {
    await check("Kim's message shows on Sam's rail badge on the inbox and clears once he reads it");
  }, T);

  it('renaming the chat shows the new name in the list and the header', async () => {
    await check('a rename shows in the list and the header');
  }, T);

  it('adding a teammate counts three members in the header, and the teammate lists the chat', async () => {
    await check('an added teammate is counted and lists the chat');
  }, T);

  it("taking a member out is refused in a toast, in the server's words, for who did not start the chat, and done by who did", async () => {
    await check('taking a member out is refused in a toast for a non-starter and done by the starter');
  }, T);

  it('regression: a file attached and sent with words makes one message with both', async () => {
    await check('a file sent with words');
  }, T);

  it('regression: a file sent with no words makes a message of the file alone, and the list reads Sent a file', async () => {
    await check('a file sent alone');
  }, T);

  it('the other member opens the file in a new tab', async () => {
    await check('the other member opens the file');
  }, T);

  it('leaving takes the chat off the list and the page goes back to no chat open', async () => {
    await check('leaving takes the chat off the list and closes it');
  }, T);
});
