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

const check = (name: string) => attackCheck('contact-glance.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('both rows on both surfaces', () => {
  it("beside Priya's conversation the Appointment row is her next booking (not the past, cancelled or later one) and the Opportunity row her open one, with its stage and value", async () => {
    await check('the inbox panel shows the next booking and the open Opportunity');
  }, T);

  it('on her record page the same two rows show the same booking and Opportunity', async () => {
    await check('the record page shows the next booking and the open Opportunity');
  }, T);
});

describe('rights', () => {
  it('a Role with no Calendars right sees no Appointment row, on both surfaces, and still the Opportunity row', async () => {
    await check('a Role with no Calendars right sees no Appointment row');
  }, T);

  it('a Role with no Opportunities right sees no Opportunity row, on both surfaces, and still the Appointment row', async () => {
    await check('a Role with no Opportunities right sees no Opportunity row');
  }, T);

  it('a Role with neither right sees no rows and no empty strip', async () => {
    await check('a Role with neither right sees no strip');
  }, T);
});

describe('another Sub-account', () => {
  it("a same-named Contact's booking and Opportunity in Birch never show for Acme's Contact, nor by Birch's Contact or booking id opened in Acme", async () => {
    await check("another Sub-account's bookings and Opportunities never show");
  }, T);
});

describe('which booking is next', () => {
  it('a Contact with only a past and a cancelled booking reads None', async () => {
    await check('past and cancelled bookings leave None');
  }, T);

  it('a booking under way comes before one days later', async () => {
    await check('a booking under way is the next appointment');
  }, T);

  it('a weekly series whose first start is past counts by its next occurrence, and by the one after once that is cancelled', async () => {
    await check('a series from the past counts by its next occurrence');
  }, T);

  it('regression: of two series, the one whose next occurrence comes first is the next appointment, though it started later', async () => {
    await check('of two series the one coming round first is next');
  }, T);
});

describe('which Opportunity is open', () => {
  it("won, lost and abandoned read None; three open in separate pipelines show the newest and '2 more open', then '1 more open' once it is won", async () => {
    await check('won, lost and abandoned do not count; several open count');
  }, T);
});

describe('the links', () => {
  it("regression: a series' Appointment link opens the series' sheet, which reads the occurrence the row named", async () => {
    await check("a series' link opens its sheet at the occurrence the row named");
  }, T);

  it("the Appointment link opens the appointment list with that booking's sheet, from the record page and the inbox panel, and the Opportunity link its page", async () => {
    await check("the links open the booking's sheet and the Opportunity");
  }, T);
});

describe('message search shows the searched words in bold', () => {
  it("'wALNUT DRESSER' bolds 'Walnut' and 'Dresser' as the message writes them", async () => {
    await check('search bolds each word without regard to case');
  }, T);

  it("'(ref', '4471.B' and 'Friday?' are bold as themselves, Femi's '4471-B' and plain 'Friday' are not, and '.', '(' and '.*' throw nothing and bold nothing", async () => {
    await check('search matches regex characters as themselves');
  }, T);

  it("regression: 'deliver delivery' bolds 'deliver' and 'Delivery' each whole", async () => {
    await check('search bolds overlapping words whole');
  }, T);
});
