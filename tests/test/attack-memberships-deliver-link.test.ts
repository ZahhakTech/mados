// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, it, type TestContext } from 'vitest';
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
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-memberships-deliver-link.${++tests}`;
});

const SLOW = 240_000;

function needs(ctx: TestContext, ...tools: string[]): void {
  const missing = tools.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

const SIGN_IN = ['memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.links.send', 'memberships.links.resend', 'memberships.auth.sign-in', 'conversations.send'];

const check = (name: string) => attackCheck('memberships-deliver-link.ts', name, { h, expect: acceptanceExpect });

describe('a portal link is marked sent only once conversations.send took it', () => {
  it('link delivery waits for its Member before taking its link', async (ctx) => {
    needs(ctx, ...SIGN_IN);
    await check('link delivery waits for its Member before taking its link');
  }, SLOW);

  it("a Member whose Contact has no email and no phone: the link keeps sent_at and link_sha256 NULL, nothing is kept, and the job answers sent:false with conversations.send's refusal", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'contacts.update', 'contacts.get');
    await check("a link whose send conversations.send refuses stays unsent, and the job answers the refusal's words");
  }, SLOW);

  it("a send that met another call: the job answers the send's operation_in_progress (not internal), the link stays unsent and nothing is emailed, and the engine's run after sends one email whose link signs in once", async (ctx) => {
    needs(ctx, ...SIGN_IN);
    await check("a link whose send met another call: the job answers operation_in_progress, the link stays unsent, and the engine's run after sends it once");
  }, SLOW);

  it('through the relay: the job whose send met another call fails with no fault logged, the engine runs it again by itself (the link unsent meanwhile), and that run sends one email whose link signs in once', async (ctx) => {
    needs(ctx, ...SIGN_IN);
    await check('the engine runs a job whose send met another call again by itself, logging no fault, and that run sends the link once');
  }, SLOW);

  it("a Member with email Do Not Disturb: her invite and her sign-in link, each kept blocked by conversations.send, keep sent_at and link_sha256 NULL and the job answers sent:false with the block's words; a fresh one after it is lifted goes and signs in once", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'contacts.dnd.set');
    await check('a link whose message conversations.send keeps blocked (email Do Not Disturb) stays unsent, and a fresh one after it is lifted goes and signs in once');
  }, SLOW);

  it('a link that goes is marked sent under the SHA-256 of the secret its email carries, and signs in once', async (ctx) => {
    needs(ctx, ...SIGN_IN);
    await check('a link that goes is marked sent under its emailed secret and signs in once');
  }, SLOW);
});
