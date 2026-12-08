// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;

beforeAll(async () => {
  h = await boot();
});

afterAll(async () => {
  await h.close();
});

describe('boot', () => {
  it('seeds the boot part of acceptance/seed.json', () => {
    expect(h.world.accounts.map((a) => [a.name, a.kind])).toEqual([
      ['Harbor', 'agency'],
      ['Juniper', 'single-business'],
      ['Kestrel', 'agency'],
    ]);
    expect(h.world.subAccounts.map((s) => s.name)).toEqual(['Acme', 'Birch', 'Cedar', 'Juniper', 'Kestrel']);
    expect(h.world.user('Sam').reaches).toEqual(['Acme']);
    expect(h.world.user('Lee').reaches).toEqual(['Birch', 'Cedar']);
    expect(h.world.user('Owner of Harbor').reaches).toEqual(['Acme', 'Birch', 'Cedar']);
    expect(h.world.user('Birch Admin').reaches).toEqual(['Birch']);
    expect(h.world.brand('Harbor Digital').host).toBe('app.harbor-digital.example');
  });

  it('signs a staff User in on REST and the CLI, and acts as them', async () => {
    const sam = h.as('Sam', { subAccount: 'Acme' });
    for (const driver of sam.drivers) {
      const outcome = await driver.call('notes.add', { body: `From ${driver.surface}` });
      expect(outcome).toMatchObject({ ok: true, data: { body: `From ${driver.surface}`, createdBy: { kind: 'user', id: h.world.user('Sam').id } } });
    }
  });

  it('signs a Connected assistant in on MCP with its Grant, acting for its User', async () => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const outcome = await assistant.driver('mcp').call('notes.add', { body: 'From MCP' }, { operationId: 'boot-test-0001' });
    expect(outcome).toMatchObject({ ok: true, data: { createdBy: { kind: 'connected-assistant', id: assistant.grant.id } } });
    const read = await assistant.driver('mcp').call('notes.get', { id: (outcome.ok && (outcome.data as { id: string }).id) || '' });
    expect(read).toMatchObject({ ok: true, data: { body: 'From MCP' } });
  });

  it('answers the same refusal on every surface', async () => {
    const lee = h.as('Lee', { subAccount: 'Acme' });
    for (const driver of lee.drivers) {
      expect(await driver.call('notes.add', { body: 'x' })).toEqual({ ok: false, status: 404, error: { code: 'not_found', message: 'Not found.' } });
    }
    const nobody = h.anonymous('Harbor Digital', 'Acme');
    for (const driver of nobody.drivers) {
      const outcome = await driver.call('notes.add', { body: 'x' });
      expect(outcome).toMatchObject({ ok: false, status: 401, error: { code: 'unauthenticated' } });
    }
  });

  it('captures what the fake providers would have sent', async () => {
    await h.fakes.sms.send({ from: '+12025550100', to: '+12025550143', body: 'Table ready' });
    h.fakes.email.failNext({ code: 'bounced', message: 'Mailbox full.' });
    await expect(h.fakes.email.send({ from: 'hello@acme.example', to: ['ada@example.com'], subject: 'Hi' })).rejects.toThrow('Mailbox full.');
    expect(h.fakes.captured().sms).toMatchObject([{ to: '+12025550143', body: 'Table ready' }]);
    expect(h.fakes.captured().email).toEqual([]);
  });
});
