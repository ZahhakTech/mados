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

const check = <T>(name: string) => attackCheck<T>('documents.ts', name, { h, expect: acceptanceExpect });

describe("a document is read only by a Role that sees its recipients' Contacts", () => {
  it("regression: a Role that sees only its own Contacts reads, lists and downloads another Contact's document, with the link that signs as her", async () => {
    const seen = await check<Record<string, unknown>>("a Role that sees only its own Contacts reading another Contact's document");
    expect(seen).toEqual({ contact: 'not_found', get: 'not_found', sameAsMissing: true, pdf: 'not_found', listed: false, answeredLinks: false });
  }, 5 * 60_000);

  it("regression: a Role that may only view documents is shown each recipient's signing link", async () => {
    const seen = await check<{ recipients: number; urls: (string | null)[]; signed: string }>('a Role that may only view documents reading one it sees');
    expect(seen.recipients, 'the lease has its recipient').toBeGreaterThan(0);
    expect({ urls: seen.urls.filter((u) => u !== null).length, signed: seen.signed }).toEqual({ urls: 0, signed: 'nothing to sign with' });
  }, 5 * 60_000);
});

describe("a recipient's signing link reaches no one who may not send documents", () => {
  it("regression: a Role that may manage settings but not send documents reads a recipient's signing token in the Activity log and signs as them", async () => {
    const seen = await check<{ read: string; tokenInLog: boolean; signed: string }>('a Role that may manage settings but not send documents reading the Activity log after one is sent');
    expect(seen).toEqual({ read: 'ok', tokenInLog: false, signed: 'nothing to sign with' });
  }, 5 * 60_000);

  it("regression: a script approved for payments.view reads a recipient's signing link in the tab of a User who may send documents", async () => {
    const seen = await check<{ got: string; listed: string; linkReached: boolean }>('a script approved for payments.view reading a sent document in the tab of a User who may send documents');
    expect(seen.linkReached, JSON.stringify(seen)).toBe(false);
  }, 5 * 60_000);
});

describe('a sent document charges and shows what its recipient was shown', () => {
  it('regression: a price raised after sending is what the signer pays, and the signed PDF shows values the signer never saw', async () => {
    const seen = await check<{ shown: Record<string, boolean>; charged: number | null; signed: Record<string, boolean> }>('a document signed after its price and Contact changed');
    expect(seen).toEqual({ shown: { has100: true, hasBobby: true }, charged: 100_000_000, signed: { has100: true, has500: false, hasBobby: true, hasMallory: false } });
  }, 8 * 60_000);
});

describe("a later signer's link before their turn", () => {
  it("regression: a later signer has no link before their turn, so they cannot view the document they will sign", async () => {
    await check('a later signer opening their link before their turn');
  }, 8 * 60_000);
});
