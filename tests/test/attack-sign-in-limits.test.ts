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

const answer = (o: Outcome) => (o.ok ? `ok ${String((o.data as { needs?: string }).needs)}` : o.error.code);
const retryAfter = (o: Outcome) => (o.ok ? null : ((o.error as { retryAfterSeconds?: number }).retryAfterSeconds ?? null));

function page(who: string, subAccount: string) {
  const user = h.world.user(who);
  const password = signIn(h).setPassword(who);
  const on = signIn(h).page(h.world.brandFor(user, h.world.subAccount(subAccount)).host);
  return { password, attempt: (p: string) => on.call('auth.sessions.create', { email: user.email, password: p }) };
}

describe('guessing a staff password', () => {
  it('regression: wrong passwords one after another are slowed, the right one waits too, and signs in once the pause is over', async () => {
    const lee = page('Lee', 'Birch');
    const tries: Outcome[] = [];
    for (let i = 0; i < 12; i++) tries.push(await lee.attempt(`wrong-${i}-${lee.password}`));
    const slowed = tries.filter((t) => !t.ok && t.error.code === 'quota_exceeded');
    const right = await lee.attempt(lee.password);
    await h.clock.advance(16 * 60_000);
    const later = await lee.attempt(lee.password);
    expect(
      { slowed: slowed.length > 0, saysWhen: slowed.every((t) => (retryAfter(t) ?? 0) > 0), rightDuringPause: answer(right), rightAfter: answer(later) },
      `tries: ${tries.map(answer).join(', ')}`,
    ).toEqual({ slowed: true, saysWhen: true, rightDuringPause: 'quota_exceeded', rightAfter: 'ok nothing' });
  });

  it('regression: ten wrong passwords at once reach the password check at most five times, and none waits forever', async () => {
    const sam = page('Sam', 'Acme');
    const tries = await Promise.all(Array.from({ length: 10 }, (_, i) => sam.attempt(`at-once-${i}-${sam.password}`)));
    const checked = tries.filter((t) => !t.ok && t.error.code === 'unauthenticated').length;
    expect(checked, `answers: ${tries.map(answer).join(', ')}`).toBeLessThanOrEqual(5);
  });
});

describe('password reset emails', () => {
  it('regression: asked for five times in a row for one address, at most three emails go, and every answer is the same', async () => {
    const kim = h.world.user('Kim');
    const visitor = h.anonymous('Harbor Digital').driver('rest');
    const mark = h.fakes.email.sent.length;
    const answers: string[] = [];
    for (let i = 0; i < 5; i++) {
      const out = await visitor.call('auth.password-reset.request', { email: kim.email });
      answers.push(JSON.stringify(out.ok ? out.data : out.error));
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const sent = h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(kim.email)).length;
    expect({ atMostThree: sent <= 3, oneAnswer: new Set(answers).size }, `${sent} emails; answers ${[...new Set(answers)].join(' | ')}`).toEqual({ atMostThree: true, oneAnswer: 1 });
  });
});

describe('finishing a password reset', () => {
  async function resetLink(who: string) {
    const user = h.world.user(who);
    const host = h.world.brandFor(user, h.world.subAccount(who === 'Lee' ? 'Birch' : 'Acme')).host;
    const mark = h.fakes.email.sent.length;
    const asked = await signIn(h).page(host).call('auth.password-reset.request', { email: user.email });
    expect(asked.ok, `asking for a reset: ${answer(asked)}`).toBe(true);
    let token: string | null = null;
    for (const end = Date.now() + 15_000; token === null && Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
      const mail = h.fakes.email.sent.slice(mark).find((m) => m.to.includes(user.email));
      const url = /https?:\/\/[^\s"'<>]+/.exec(`${mail?.text ?? ''} ${mail?.html ?? ''}`)?.[0];
      token = url ? new URL(url.replace(/&amp;/g, '&')).searchParams.get('token') : null;
    }
    if (token === null) throw new Error(`no reset link reached ${who}`);
    return { user, host, token, page: signIn(h).page(host) };
  }

  it('holds: the link sets the new password once, the old password stops working, and the link then answers as a missing one', async () => {
    const old = signIn(h).setPassword('Owner of Harbor');
    const { user, token, page: on } = await resetLink('Owner of Harbor');
    const fresh = `new ${old} ${Date.now()}`;
    const done = await on.call('auth.password-reset.complete', { token, password: fresh });
    const again = await on.call('auth.password-reset.complete', { token, password: `${fresh} again` });
    const withNew = await on.call('auth.sessions.create', { email: user.email, password: fresh });
    const withOld = await on.call('auth.sessions.create', { email: user.email, password: old });
    expect({ done: answer(done), again: answer(again), withNew: answer(withNew), withOld: answer(withOld) }).toEqual({ done: 'ok undefined', again: 'not_found', withNew: 'ok nothing', withOld: 'unauthenticated' });
  });

  it("holds: a link is refused on another Brand's host, and once its hour is over", async () => {
    const lee = await resetLink('Lee');
    const elsewhere = h.world.brands.find((b) => b.host !== lee.host && b.accountId === h.world.account('Harbor').id) ?? h.world.brands.find((b) => b.host !== lee.host);
    const moved = elsewhere ? await signIn(h).page(elsewhere.host).call('auth.password-reset.complete', { token: lee.token, password: `moved ${Date.now()}` }) : null;
    await h.clock.advance(61 * 60_000);
    const late = await lee.page.call('auth.password-reset.complete', { token: lee.token, password: `late ${Date.now()}` });
    expect({ moved: moved === null ? 'no other host' : answer(moved), late: answer(late) }).toEqual({ moved: 'not_found', late: 'not_found' });
  });
});
