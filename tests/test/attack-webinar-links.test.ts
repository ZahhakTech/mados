// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Harness } from '../src/index.ts';
import { bootShared } from './attack-shared.ts';
import { aRecordingsLinkLastsUntilItsBroadcastEnds, nothingMintsTwoHoursAfterTheEnd, theLinkGoesAgainToHerAloneThreeAnHour } from './attack-webinar-links.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootShared({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 4 * 60_000;

describe("a webinar registrant's watch link", () => {
  it("registering again with Priya's address, five times within the hour, answers no link and emails her own link three times, to her alone; Tom's count is his own, and an hour on hers goes again", () => theLinkGoesAgainToHerAloneThreeAnHour(h), SLOW);

  it("two hours and a minute after a 45-minute session's scheduled end the link mints no room token, the host's room still live, and no recording stream; at an hour and 59 it mints both", () => nothingMintsTwoHoursAfterTheEnd(h), SLOW);

  it("a recording's stream link lasts until the broadcast's end and 15 minutes after, a visit after the end gets 15 minutes, and the media server refuses each once past", () => aRecordingsLinkLastsUntilItsBroadcastEnds(h), SLOW);
});
