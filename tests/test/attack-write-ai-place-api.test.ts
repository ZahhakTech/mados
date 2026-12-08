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

const check = (name: string) => attackCheck('write-ai-place-api.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('what the model is told', () => {
  it("each of the 24 kinds: the brief, then the place's sentence as its box once said it, over REST, the CLI and MCP; page-section its own; the system message unchanged", () =>
    check("each kind of place gives the model its sentence after the brief, the boxes' own words, alike over REST, the CLI and MCP; page-section its own; the system message is unchanged"), T);
  it('a limit is told on a draft, every rewrite and both summaries; a text keeps 160 or takes the one given; maxCharacters answers it (null with none); 1, 100,000 and 63,206 taken; past it the answer comes back whole', () =>
    check('a length limit reaches the model on a draft, every rewrite and a summary; a text keeps 160 when none is given and takes the one given; the answer says the limit kept; it is told, never cut'), T);
  it("a Record's summary comes from the cache only for the same place and limit", () =>
    check("a Record's summary is answered from the cache only for the same place: another place, or none, asks the model again and tells it that place"), T);
  it('with no place every ask is word for word as before, over REST, the CLI and MCP, and maxCharacters is null', () =>
    check('with no place the model is asked exactly as before, on a draft, every rewrite and a summary, alike over REST, the CLI and MCP, and the answer keeps no limit'), T);
});

describe('what is refused', () => {
  it('a network on any of the other 23 kinds is invalid_input on place.network, no model, no charge; on a social post each name up to 60 characters is told as written', () =>
    check('a network is taken only on a social post, told to the model in its own words; on any other kind it is refused on place.network, before any model call or charge'), T);
  it('a blank network, a line break or control character, markup, a brace or 61 characters: invalid_input on place.network, no model, no charge', () =>
    check('a network that is blank, holds a line break or other control character, markup or a brace, or is past 60 characters is refused on place.network, before any model call or charge'), T);
  it('regression: a network holding U+2028 or U+2029 (a line break that is not a control character) is refused on place.network', () =>
    check('a network holding a line or paragraph separator (U+2028, U+2029) is refused on place.network as a line break'), T);
  it('an unknown kind is invalid_input on place.kind naming all 24; no kind, a place not an object, a key it does not take, a length outside 1 to 100,000: refused, no model, no charge', () =>
    check('an unknown kind is refused on place.kind naming all 24 kinds; a place that is not an object, has no kind or a key it does not take, and a length out of bounds are refused, before any model call or charge'), T);
  it('REST, the CLI and MCP answer each place alike: the same ask and limit, the same refusal, field and words', () =>
    check('REST, the CLI and MCP answer every place alike: the same ask of the model and limit answered, the same refusal with the same field and words'), T);
});
