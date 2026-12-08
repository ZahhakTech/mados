// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

const check = <T>(name: string) => attackCheck<T>('live-chat.ts', name, { h, expect: acceptanceExpect });

describe("a chat that only typed a Contact's email", () => {
  it("regression: the Contact's own text joins a stranger's chat that typed their email, and the answer to it goes to the stranger", async () => {
    expect(await check("a reply to the Contact's own text after a chat typed their email")).toEqual({ strangerSees: false, reachedAda: true });
  }, 5 * 60_000);

  it("regression: staff texting a Contact write in a stranger's chat thread that typed their email", async () => {
    expect(await check('a text to the Contact after a chat typed their email')).toEqual({ inHerOwnThread: true });
  }, 5 * 60_000);

  it("regression: staff writing to a Member on the chat widget reach a stranger who typed the Member's email", async () => {
    expect(await check('a chat message to the Contact after a stranger typed their email')).toEqual({ strangerSees: false, adaSees: true });
  }, 5 * 60_000);
});

describe("undoing a Sites chat widget's change", () => {
  it("regression: its Channel account keeps settings the widget no longer has", async () => {
    expect(await check("undoing a chat widget's change gives its Channel account the widget's settings again")).toEqual({ greeting: 'A', visitorOpens: 'ok' });
  }, 5 * 60_000);
});
