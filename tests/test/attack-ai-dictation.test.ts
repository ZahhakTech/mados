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

const check = (name: string) => attackCheck('ai-dictation.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe("the editor's token", () => {
  it('transcribes on its own project, taking audio/webm;codecs=opus as Chrome records it', () => check("the editor's token transcribes on its own project, as the browser's recorder hands audio over"), T);
  it('is refused sites.editor.transcribe on another project (Acme\'s other one, Birch\'s), nothing asked or held', () => check("the editor's token is refused sites.editor.transcribe on another project, with nothing asked or held"), T);
  it('is refused ai.speech.transcribe itself over REST and MCP, nothing asked or held', () => check("the editor's token is refused ai.speech.transcribe itself, over REST and MCP"), T);
});

describe('drafting switched off', () => {
  it('refuses both tools on every surface, by the Sub-account and by the Account, nothing asked, held or charged', () => check('with drafting switched off, both are refused with nothing asked, held or charged'), T);
});

describe('what a recording may be', () => {
  it('not audio, not base64 or too large is invalid_input before the model or the Wallet, on both tools', () => check('a recording that is not audio, not base64 or too large is invalid_input before the model or the Wallet'), T);
  it('regression: an empty recording, or base64 of a length no bytes have, is invalid_input before the model or the Wallet', () => check('an empty recording, or base64 of a length no bytes have, is invalid_input before the model or the Wallet'), T);
  it('regression: a long recording within the limit (3.2 MB to 7 MB) is written down', () => check('a long recording within the limit (about 5 MB) is written down'), T);
});

describe('charged once', () => {
  it('ai.speech.transcribe: one hold, one charge; a retry under its operation id asks and charges nothing more', () => check('ai.speech.transcribe is charged once, and a retry under its operation id charges nothing more'), T);
  it('sites.editor.transcribe: one hold, one charge; a retry under its operation id asks and charges nothing more', () => check('sites.editor.transcribe is charged once, and a retry under its operation id charges nothing more'), T);
});

describe('AI usage', () => {
  it("another Sub-account's Admin does not see the call", () => check("another Sub-account's people do not see the call in AI usage"), T);
});
