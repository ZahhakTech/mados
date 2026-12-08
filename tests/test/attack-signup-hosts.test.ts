// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { NEUTRAL_HOST, boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { signUpInput } from '../src/sign-up.ts';

const MINUTE = 60_000;

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const visitor = (x: Harness, host: string): Driver =>
  restDriver({ registry: x.registry, client: x.client, fetch: (url, init) => x.fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': '203.0.113.77' } }), host, subAccountId: null, token: () => Promise.resolve(null) });

const said = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 300)}` : `${outcome.error.code}: ${outcome.error.message}`);

async function strangerSignsUp(x: Harness, host: string, email: string): Promise<{ outcome: Outcome; emailed: number }> {
  const mark = x.fakes.email.sent.length;
  const outcome = await visitor(x, host).call('accounts.signup.create', signUpInput({ name: 'Stranger', accountName: 'Not Invited Digital', email, kind: 'agency' }));
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const emailed = x.fakes.email.sent.slice(mark).filter((m) => m.to.some((to) => to.toLowerCase() === email)).length;
  return { outcome, emailed };
}

describe('accounts.signup.create takes sign-ups only on the install sign-up hosts', () => {
  it('regression: on a fresh install that names no sign-up host, a stranger cannot sign up an Account on its own host', async () => {
    h = await boot({ empty: true });
    const { outcome, emailed } = await strangerSignsUp(h, NEUTRAL_HOST, 'stranger.fresh@elsewhere.example');
    const made = Number((await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM accounts WHERE name = 'Not Invited Digital'")).rows[0]?.n);
    expect({ code: outcome.ok ? 'ok' : outcome.error.code, message: outcome.ok ? null : outcome.error.message, emailed, made }, `a stranger's sign-up on a fresh install: ${said(outcome)}`).toEqual({ code: 'unauthenticated', message: "Sign-up isn't open here.", emailed: 0, made: 0 });
  }, 10 * MINUTE);

  it("a stranger cannot sign up an Account on an Agency's Brand app host, which is not a sign-up host, and nothing is emailed", async () => {
    h = await boot({ template: await acceptanceTemplate() });
    const host = h.world.brand('Harbor Digital').host;
    expect(host, 'Harbor Digital answers on a host of its own').not.toBe(NEUTRAL_HOST);
    const { outcome, emailed } = await strangerSignsUp(h, host, 'stranger.brand@elsewhere.example');
    expect({ code: outcome.ok ? 'ok' : outcome.error.code, message: outcome.ok ? null : outcome.error.message, emailed }, `a stranger's sign-up on ${host}: ${said(outcome)}`).toEqual({ code: 'unauthenticated', message: "Sign-up isn't open here.", emailed: 0 });
  }, 10 * MINUTE);
});
