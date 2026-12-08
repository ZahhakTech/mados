// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { signIn } from '../../tests/src/sign-in.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { P } from './platform.ts';
import { call, done } from './steps.ts';

export async function attempt(h: Harness, host: string, email: string, password: string): Promise<{ outcome: Outcome; ms: number }> {
  const started = performance.now();
  const outcome = await call(signIn(h).page(host), P.SessionCreate, { email, password });
  return { outcome, ms: performance.now() - started };
}

export const reply = (outcome: Outcome) => (outcome.ok ? { ok: true } : { code: outcome.error.code, message: outcome.error.message });

export async function signsIn(h: Harness, expect: Expect, who: string, password: string, what: string) {
  const user = h.world.user(who);
  const host = h.world.brandFor(user, h.world.subAccount('Acme')).host;
  const { outcome } = await attempt(h, host, user.email, password);
  const session = expect.done<{ userId: string; subAccountIds: string[]; needs: string }>(outcome, `${what} (auth.sessions.create on ${host})`);
  expect.equal(session.userId, user.id, `${what}: the session is ${who}'s`);
  return session;
}

export async function likeWrong(h: Harness, expect: Expect, host: string, email: string, password: string, what: string): Promise<void> {
  const wrong: { outcome: Outcome; ms: number }[] = [];
  const tried: { outcome: Outcome; ms: number }[] = [];
  for (let i = 0; i < 3; i++) {
    wrong.push(await attempt(h, host, email, `wrong-${i}-${password}`));
    tried.push(await attempt(h, host, email, password));
  }
  for (const t of tried) expect.ok(!t.outcome.ok, `${what}: no session is made, got ${JSON.stringify(t.outcome).slice(0, 300)}`);
  expect.equal(reply(tried[0]?.outcome as Outcome), reply(wrong[0]?.outcome as Outcome), `${what}: the reply matches a wrong password's`);
  const median = (xs: { ms: number }[]) => xs.map((x) => x.ms).sort((a, b) => a - b)[1] ?? 0;
  const [a, b] = [median(tried), median(wrong)];
  expect.ok(Math.abs(a - b) <= Math.max(100, 0.5 * Math.max(a, b)), `${what}: its timing matches a wrong password's (${Math.round(a)} ms against ${Math.round(b)} ms)`);
}

const secrets = new WeakMap<Harness, Map<string, string>>();

export async function enrolFactor(h: Harness, expect: Expect, who: string, input: { method: 'authenticator' | 'passkey'; passkey?: unknown }, what: string) {
  const known = secrets.get(h) ?? new Map<string, string>();
  secrets.set(h, known);
  const earlier = known.get(who);
  const out = await done(expect, h.as(who, { subAccount: 'Acme' }).driver('rest'), P.MfaEnrol, { ...input, ...(earlier === undefined ? {} : { proof: signIn(h).codeFor(earlier) }) }, what);
  if (out.secret) known.set(who, out.secret);
  return out;
}
