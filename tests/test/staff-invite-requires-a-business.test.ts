// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { code, ok, OWNER, rest } from './attack-account.ts';

it('an agency invitation requires a business choice and an invalid repeat keeps the working invitation', async () => {
  const h = await boot();
  try {
    const owner = rest(h, OWNER);
    const email = 'rowan@agency-team.example';
    const person = { email, role: { builtIn: 'user' } };
    const reach = { subAccountIds: [h.world.subAccount('Acme').id] };
    const first = ok<{ id: string }>(await owner.call('users.invite', { ...person, reach }), 'invite Rowan to Acme');
    const outcomes = [];
    for (const selection of [{}, { reach: { none: true } }, { reach: { subAccountIds: [] } }]) {
      outcomes.push(code(await owner.call('users.invite', { ...person, ...selection })));
    }
    await h.engine?.settle();
    const pending = ok<{ invitations: { id: string; email: string; reach: unknown }[] }>(
      await owner.call('users.invitations.list', {}), 'list waiting invitations',
    ).invitations.filter(invite => invite.email === email);
    expect({
      outcomes,
      invitations: pending.map(invite => ({ id: invite.id, reach: invite.reach })),
      deliveries: h.fakes.email.sent.filter(mail => mail.to.includes(email)).length,
    }).toEqual({
      outcomes: ['invalid_input', 'invalid_input', 'invalid_input'],
      invitations: [{ id: first.id, reach }],
      deliveries: 1,
    });
  } finally {
    await h.close();
  }
}, 90_000);

it('the agency Team form lets the inviter choose every business or named businesses and cannot send an empty selection', async () => {
  const h = await boot();
  try {
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    await page.goto('/agency/settings/staff');
    await page.getByTestId('invite-open').click();
    const form = page.getByTestId('invite');
    await form.locator('#invite-email').fill('ruth@agency-team.example');
    const submit = form.getByTestId('invite-submit');
    expect(await submit.isDisabled()).toBe(true);
    await form.getByTestId('invite-reach').click();
    await page.getByRole('option', { name: 'Every Sub-account', exact: true }).waitFor();
    expect(await page.getByRole('option', { name: 'No Sub-account yet', exact: true }).count()).toBe(0);
    await page.getByRole('option', { name: 'Every Sub-account', exact: true }).click();
    await submit.click();
    await page.getByTestId('invited-ruth@agency-team.example').waitFor();
    const pending = ok<{ invitations: { email: string; reach: unknown }[] }>(
      await rest(h, OWNER).call('users.invitations.list', {}), 'read the explicit choice',
    ).invitations.find(invite => invite.email === 'ruth@agency-team.example');
    expect(pending?.reach).toEqual({ all: true });
  } finally {
    await h.close();
  }
}, 90_000);
