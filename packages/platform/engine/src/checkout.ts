// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type pg from 'pg';

export function checkout(pool: pg.Pool): Promise<{ client: pg.PoolClient; done: () => void }> {
  return new Promise((resolve, reject) => {
    pool.connect((err, client) => {
      if (err || !client) {
        reject(err ?? new Error('the pool handed over no client'));
        return;
      }
      let broken = false;
      const dropped = (): void => {
        broken = true;
      };
      client.on('error', dropped);
      const done = (): void => {
        client.off('error', dropped);
        client.release(broken);
      };
      resolve({ client, done });
    });
  });
}
