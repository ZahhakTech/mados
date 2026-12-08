// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { withEmptyWallet } from '../src/modules/wallet.ts';
import type { Harness } from '../src/index.ts';
import { bootBulk } from './attack-bulk-send.ts';
import { ok, OWNER, rest } from './attack-records.ts';

let h: Harness;
let path: string;
const subject = 'Time for the first consultation';
const recipient = 'front-desk@spring-clinic.example';

beforeAll(async () => {
  h = await bootBulk();
  const staff = rest(h, 'Sam', 'Acme');
  const contact = ok<{ id: string }>(await staff.call('contacts.create', { firstName: 'Blair', lastName: 'Harris', email: recipient }), 'create the customer');
  const source = await withEmptyWallet(h.pools.migrator, h.world.account('Harbor').id, async () =>
    ok<{ conversationId: string }>(await staff.call('conversations.send', { contactId: contact.id, channel: 'email', subject, body: 'Is Tuesday at ten convenient?' }), 'save the held email'),
  );
  path = (await h.browser()).path('Acme', 'conversations/' + source.conversationId);
}, 180_000);
afterAll(async () => { await h?.close(); });

it('tells an ordinary teammate who can fund sending while preserving their original email and retry action', async () => {
  const scope = rest(h, 'Sam', null);
  const wallet = await scope.call('wallet.get', {});
  expect(wallet.ok, 'the fixture teammate cannot see agency billing').toBe(false);
  const page = await (await h.browser()).page({ as: 'Sam', subAccount: 'Acme', phone: { width: 390, height: 844 } });
  try {
    await page.goto(path);
    const message = page.getByTestId('message').filter({ hasText: subject });
    await message.getByTestId('message-send-again').waitFor();
    await expect.poll(async () => (await message.innerText()).toLowerCase()).toMatch(/(ask|contact|notify).*(owner|admin|agency|billing)/s);
    expect(await message.getByTestId('message-top-up').count()).toBe(0);
    expect(h.fakes.email.sent.filter(m => m.to.includes(recipient))).toHaveLength(0);
  } finally {
    await page.context().close();
  }
}, 90_000);

it('takes the agency Owner from that same held email to a usable funding dialog with a route back to the message', async () => {
  const page = await (await h.browser()).page({ as: OWNER, subAccount: 'Acme' });
  try {
    await page.goto(path);
    const message = page.getByTestId('message').filter({ hasText: subject });
    await message.getByTestId('message-top-up').click();
    await page.getByTestId('top-up').waitFor();
    expect(new URL(page.url()).searchParams.get('back')).toBe(path);
    expect(h.fakes.email.sent.filter(m => m.to.includes(recipient))).toHaveLength(0);
  } finally {
    await page.context().close();
  }
}, 90_000);
