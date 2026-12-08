// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { ok } from './attack-records.ts';

it('delivers one owner invitation pointing at the newly provisioned Brand when its host appears during delivery', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  const connection = await h.pools.admin.connect();
  const original = Object.getOwnPropertyDescriptor(pg.Client.prototype, 'query');
  const query = original?.value as (this: pg.Client, ...args: unknown[]) => unknown;
  const resume = Promise.withResolvers<void>();
  const recipient = 'dara@orchard-clinic.example';
  let firstRead: { account: string; brand: string } | undefined;
  let creating: Promise<unknown> | undefined;
  try {
    await connection.query('BEGIN');
    await connection.query('LOCK TABLE identity.hosts IN SHARE MODE');
    function holdInitialRead(this: pg.Client, ...args: unknown[]): unknown {
      const result = Reflect.apply(query, this, args);
      const sql = args[0];
      const values = args[1];
      if (!firstRead && typeof sql === 'string' && sql.includes('FROM identity.hosts h WHERE h.account_id = $1') && sql.includes('ORDER BY') && Array.isArray(values)) {
        return Promise.resolve(result as Promise<{ rows: unknown[] }>).then(async (found) => {
          if (found.rows.length === 0) {
            firstRead = { account: String(values[0]), brand: String(values[1]) };
            await resume.promise;
          }
          return found;
        });
      }
      return result;
    }
    Object.defineProperty(pg.Client.prototype, 'query', { ...original, value: holdInitialRead });

    creating = h.staffOperator().driver('internal').call('accounts.create', { name: 'Orchard Clinic', ownerEmail: recipient }).then((answer) => ok(answer, 'create the new Account'));
    await expect.poll(() => firstRead !== undefined, { timeout: 25_000 }).toBe(true);
    if (!firstRead) throw new Error('The invitation worker did not read the new Brand');
    const place = [firstRead.account, firstRead.brand];
    await connection.query('COMMIT');
    const currentHost = async () => (await connection.query<{ host: string }>(
      "SELECT host FROM identity.hosts WHERE account_id = $1 AND brand_id = $2 AND kind = 'app' AND removed_at IS NULL",
      place,
    )).rows;
    await expect.poll(async () => (await currentHost()).length, { timeout: 25_000 }).toBe(1);
    const [host] = await currentHost();
    resume.resolve();
    await creating;
    const received = () => h.fakes.email.sent.filter((mail) => mail.to.includes(recipient));
    await expect.poll(() => received().length, { timeout: 10_000 }).toBe(1);
    const mail = received()[0];
    const link = /https?:\/\/[^\s"'<>]+/.exec(mail?.text ?? '')?.[0];
    if (!link) throw new Error('The owner invitation should contain a link');
    const target = new URL(link);
    expect(target.protocol).toBe('https:');
    expect(target.hostname).toBe(host?.host);
    expect(target.pathname).toMatch(/invit/);
  } finally {
    resume.resolve();
    if (original) Object.defineProperty(pg.Client.prototype, 'query', original);
    await connection.query('ROLLBACK');
    connection.release();
    await creating?.catch(() => undefined);
    await h.close();
  }
}, 180_000);
