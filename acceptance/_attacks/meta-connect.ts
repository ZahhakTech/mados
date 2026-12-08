// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as V from '../contracts/conversations.ts';
import { fake } from '../_support/fakes.ts';
import { OWNER, call, done, poll, refused, rest } from '../_support/steps.ts';

type Meta = 'whatsapp' | 'facebook' | 'instagram';

async function stateFor(h: Harness, expect: Expect, channel: Meta, subAccount = 'Acme'): Promise<{ url: string; state: string }> {
  const link = await done(expect, rest(h, OWNER, subAccount), V.ChannelAccountSignInLink, { channel }, `the ${channel} sign-in link in ${subAccount}`);
  expect.ok(link.available && link.url !== null, `the link is available: ${JSON.stringify(link)}`);
  const state = new URL(link.url ?? '', 'https://invalid').searchParams.get('state') ?? '';
  expect.ok(state.length > 0, `the link carries a state: ${link.url}`);
  return { url: link.url ?? '', state };
}

function codeFor(h: Harness, channel: Meta, name: string): string {
  const key = channel === 'whatsapp' ? 'whatsapp' : channel === 'facebook' ? 'facebook' : 'instagram';
  return fake(h, key).signIn(channel === 'whatsapp' ? { name, address: `+1202555${String(Date.now() % 10_000).padStart(4, '0')}` } : { name });
}

async function refusedWith(h: Harness, expect: Expect, input: { channel: Meta; state: string; subAccount?: string }, what: string): Promise<void> {
  const subAccount = input.subAccount ?? 'Acme';
  const name = `Meta pin ${Date.now().toString(36)}`;
  const d = rest(h, OWNER, subAccount);
  const outcome = await call(d, V.ChannelAccountConnect, { channel: input.channel, name, credentials: { code: codeFor(h, input.channel, name), state: input.state } });
  refused(expect, outcome, 'invalid_input', what, 'credentials');
  const list = await done(expect, d, V.ChannelAccountList, {}, `${subAccount}'s Channel accounts`);
  expect.ok(!list.channelAccounts.some((a) => a.name === name), `${what}: nothing is connected`);
}

const checks: AttackChecks = {
  'a state made for another Sub-account is refused': async ({ h, expect }) => {
    const { state } = await stateFor(h, expect, 'whatsapp', 'Acme');
    await refusedWith(h, expect, { channel: 'whatsapp', state, subAccount: 'Birch' }, "Acme's WhatsApp state used in Birch");
  },

  'a state made for another Channel is refused': async ({ h, expect }) => {
    const { state } = await stateFor(h, expect, 'whatsapp');
    await refusedWith(h, expect, { channel: 'facebook', state }, "Acme's WhatsApp state used to connect a Facebook Page");
  },

  'a state past its hour is refused': async ({ h, expect }) => {
    const { state } = await stateFor(h, expect, 'whatsapp');
    await h.clock.advance(61 * 60_000);
    await refusedWith(h, expect, { channel: 'whatsapp', state }, 'a WhatsApp state used 61 minutes after its link was made');
  },

  'a state whose signature was changed is refused': async ({ h, expect }) => {
    const { state } = await stateFor(h, expect, 'whatsapp');
    const [body = '', signature = ''] = state.split('.');
    const last = signature.slice(-1);
    const changed = `${body}.${signature.slice(0, -1)}${last === 'A' ? 'B' : 'A'}`;
    await refusedWith(h, expect, { channel: 'whatsapp', state: changed }, 'a WhatsApp state with one character of its signature changed');
    const forged = `${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), n: 'facebook' }), 'utf8').toString('base64url')}.${signature}`;
    await refusedWith(h, expect, { channel: 'facebook', state: forged }, 'a state body changed to name Facebook, under the WhatsApp signature');
  },

  'the right state connects': async ({ h, expect }) => {
    const { state } = await stateFor(h, expect, 'whatsapp');
    const name = `Meta pin ok ${Date.now().toString(36)}`;
    const out = await done(expect, rest(h, OWNER, 'Acme'), V.ChannelAccountConnect, { channel: 'whatsapp', name, credentials: { code: codeFor(h, 'whatsapp', name), state } }, 'connecting WhatsApp with its own state');
    expect.ok(out.connected.some((a) => a.channel === 'whatsapp'), `it connects: ${JSON.stringify(out.connected.map((a) => a.name))}`);
  },

  'the connect page hands its code only to the window on the state origin': async ({ h, expect }) => {
    const { state } = await stateFor(h, expect, 'whatsapp');
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', 'contacts'));
    await page.evaluate(() => {
      const w = globalThis as unknown as { __got: unknown[]; addEventListener(t: 'message', f: (e: { data: unknown }) => void): void };
      w.__got = [];
      w.addEventListener('message', (e) => w.__got.push(e.data));
    });
    const before = h.fakes.metaConnect.signedIn.length;
    await Promise.all([
      page.waitForEvent('popup', { timeout: 15_000 }),
      page.evaluate((path) => (globalThis as unknown as { open(url: string): unknown }).open(path), `/__dev/sign-in/meta/connect/whatsapp?state=${encodeURIComponent(state)}`),
    ]);
    const signed = await poll(async () => (h.fakes.metaConnect.signedIn.length > before ? true : null), 'the page signing an account in', 15_000).catch(() => false);
    expect.ok(signed, 'the page signed an account in at the fake network');
    await page.waitForTimeout(2_000);
    const got = await page.evaluate(() => (globalThis as unknown as { __got: unknown[] }).__got);
    expect.equal(got.filter((m) => JSON.stringify(m).includes('meta-sign-in')), [], "the window on another origin gets nothing from the page");
  },
};

export default checks;
