// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootShared } from './attack-shared.ts';
import { aLinkIsForItsOccurrenceAlone, aRepeatRegistrationAnswersNoLink, eachLinkOpensOnlyItsOwnRoom, registeringKeepsToItsLimits, tokensGrantWhatEachMay } from './attack-webinar-rooms.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootShared();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 4 * 60_000;

describe("a webinar's live room", () => {
  it("the host's token is full on each start, a registrant's watch only for the host's room under their own id, and none before the room's 10 minutes or once the host ended it", () => tokensGrantWhatEachMay(h), SLOW);

  it("each watch link mints a token for its own occurrence's room alone, with four rooms live at once; a swapped prefix or another Brand's host opens nothing, and another Sub-account's site cannot call the webinar's visitor tools", () => eachLinkOpensOnlyItsOwnRoom(h), SLOW);

  it("a link for today's occurrence of a daily session opens nothing at tomorrow's", () => aLinkIsForItsOccurrenceAlone(h), SLOW);

  it("registering takes only a published webinar's own session at a time yet to end, one seat per address per occurrence", () => registeringKeepsToItsLimits(h), SLOW);

  it("regression: a second registration with Priya's address answers a link that joins the room under her own identity, so it can put her out of the room", () => aRepeatRegistrationAnswersNoLink(h), SLOW);
});
