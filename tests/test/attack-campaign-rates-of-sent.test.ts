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
  h.currentStep = 'attack-campaign-rates-of-sent';
  await check('the sender is ready');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T = void>(name: string) => attackCheck<T>('campaign-rates-of-sent.ts', name, { h, expect: acceptanceExpect });

interface Read {
  results: { emails: number; sent: unknown; delivered: { count: number; rate: number | null }; bounced: { count: number; rate: number | null; hard: number; soft: number } };
  summary: { emails: number; sent: unknown; delivered: number; bounced: number };
}
type Figures = Record<'emails' | 'sent' | 'delivered' | 'bounced' | 'deliveryRate' | 'bounceRate', number | null>;
interface Scene {
  went: number;
  statuses: Record<'part' | 'whole', { before: string[]; after: string[] }>;
  part: Read;
  whole: Read;
  statistics: { before: Figures; after: Figures };
}

let scene: Scene | undefined;
async function made(): Promise<Scene> {
  if (scene) return scene;
  scene = await check<Scene>('a Campaign partly sent, then cancelled, and one cancelled whole');
  console.log(`CAMPAIGN-RATES-OF-SENT scene ${JSON.stringify(scene)}`);
  expect(
    { went: scene.went, statuses: scene.statuses },
    'guard: two of the first Campaign went (one delivered, one bounced) and its other two were held, then cancelled; the second\'s two were held, then cancelled',
  ).toEqual({
    went: 2,
    statuses: {
      part: { before: ['bounced', 'delivered', 'held', 'held'], after: ['bounced', 'delivered', 'failed', 'failed'] },
      whole: { before: ['held', 'held'], after: ['failed', 'failed'] },
    },
  });
  return scene;
}

describe("a Campaign's delivered and bounced rates are taken of the emails that went", () => {
  it('a Campaign two of whose four emails went (one delivered, one bounced) and two were cancelled: emails 4, sent 2, delivered and bounced rates 0.5 each', async () => {
    const { part } = await made();
    expect(part.results.emails, 'emails still counts every email made, the cancelled ones too').toBe(4);
    expect(part.results.sent, 'results.get answers sent: the two that went').toBe(2);
    expect(part.results.delivered, 'delivered: one of the two that went').toEqual({ count: 1, rate: 0.5 });
    expect(part.results.bounced, 'bounced: one of the two that went, a hard bounce').toEqual({ count: 1, rate: 0.5, hard: 1, soft: 0 });
  }, 6 * 60_000);

  it("its send's summary (email-logs.summary) answers sent 2 beside emails 4", async () => {
    const { part } = await made();
    expect(part.summary).toEqual({ emails: 4, sent: 2, delivered: 1, bounced: 1 });
  }, 6 * 60_000);

  it('a Campaign none of whose emails went (both held, then cancelled): sent 0, and its delivered and bounced rates are null, not 0', async () => {
    const { whole } = await made();
    expect({ emails: whole.results.emails, sent: whole.results.sent }).toEqual({ emails: 2, sent: 0 });
    expect(whole.results.delivered, 'nothing went, so there is no delivery rate').toEqual({ count: 0, rate: null });
    expect(whole.results.bounced, 'nothing went, so there is no bounce rate').toEqual({ count: 0, rate: null, hard: 0, soft: 0 });
    expect(whole.summary).toEqual({ emails: 2, sent: 0, delivered: 0, bounced: 0 });
  }, 6 * 60_000);

  it("the Campaign's rates and sent agree with the Statistics over the same emails: sent grew by 2, delivery and bounce rates 0.5", async () => {
    const { part, whole, statistics } = await made();
    const { before, after } = statistics;
    expect(before.emails ?? 0, 'guard: the harness sent no one-off Campaign before the scene').toBe(0);
    const grew = (k: 'emails' | 'sent' | 'delivered' | 'bounced') => (after[k] ?? 0) - (before[k] ?? 0);
    expect({ emails: grew('emails'), sent: grew('sent'), delivered: grew('delivered'), bounced: grew('bounced') }, "the Statistics count the scene's six emails, two of them sent").toEqual({
      emails: 6,
      sent: 2,
      delivered: 1,
      bounced: 1,
    });
    expect({ deliveryRate: after.deliveryRate, bounceRate: after.bounceRate }, "the Statistics' rates over the scene's emails").toEqual({ deliveryRate: 0.5, bounceRate: 0.5 });
    expect(
      { sent: (part.results.sent as number) + (whole.results.sent as number), deliveryRate: part.results.delivered.rate, bounceRate: part.results.bounced.rate },
      "the Campaign's results take their rates as the Statistics do",
    ).toEqual({ sent: after.sent, deliveryRate: after.deliveryRate, bounceRate: after.bounceRate });
  }, 6 * 60_000);
});
