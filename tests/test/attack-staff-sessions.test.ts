// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { signIn } from '../src/sign-in.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const answer = (o: Outcome) => (o.ok ? 'ok' : o.error.code);

async function resetToken(who: string, subAccount: string): Promise<{ token: string; page: ReturnType<ReturnType<typeof signIn>['page']> }> {
  const user = h.world.user(who);
  const host = h.world.brandFor(user, h.world.subAccount(subAccount)).host;
  const page = signIn(h).page(host);
  const mark = h.fakes.email.sent.length;
  const asked = await page.call('auth.password-reset.request', { email: user.email });
  if (!asked.ok) throw new Error(`asking for a reset: ${answer(asked)}`);
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
    const mail = h.fakes.email.sent.slice(mark).find((m) => m.to.includes(user.email));
    const url = /https?:\/\/[^\s"'<>]+/.exec(`${mail?.text ?? ''} ${mail?.html ?? ''}`)?.[0];
    const token = url ? new URL(url.replace(/&amp;/g, '&')).searchParams.get('token') : null;
    if (token) return { token, page };
  }
  throw new Error(`no reset link reached ${who}`);
}

describe('a staff User resets their password', () => {
  it('regression: a staff access token issued before a password reset keeps working after it', async () => {
    const old = signIn(h).setPassword('Kim');
    const kept = h.as('Kim', { subAccount: 'Acme', keepSession: true });
    const before = { rest: answer(await kept.driver('rest').call('contacts.list', {})), cli: answer(await kept.driver('cli').call('contacts.list', {})) };
    expect(before, 'the kept tokens work before the reset').toEqual({ rest: 'ok', cli: 'ok' });
    await h.clock.advance(5_000);
    const { token, page } = await resetToken('Kim', 'Acme');
    const reset = await page.call('auth.password-reset.complete', { token, password: `new ${old} ${Date.now()}` });
    expect(answer(reset), 'finishing the reset').toBe('ok');
    await h.clock.advance(5_000);
    const after = { rest: answer(await kept.driver('rest').call('contacts.list', {})), cli: answer(await kept.driver('cli').call('contacts.list', {})) };
    const fresh = answer(await h.as('Kim', { subAccount: 'Acme' }).driver('rest').call('contacts.list', {}));
    expect({ ...after, fresh }, 'tokens issued before the reset are refused as signed out; one issued after it works').toEqual({ rest: 'unauthenticated', cli: 'unauthenticated', fresh: 'ok' });
  });
});
