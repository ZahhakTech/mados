// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { Driver } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const OWNER = 'Owner of Harbor';

async function keptWith(text: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ tool: string }>("SELECT tool FROM tool_operations WHERE result::text LIKE '%' || $1 || '%'", [text]);
  return rows.map((r) => r.tool);
}

describe('answers shown once', () => {
  it("a key's secret is kept in no replay row in the clear, and the same operation id from another principal never answers it", async () => {
    const operationId = `shown-once-${Date.now()}`;
    const made = ok<{ secret: string }>(await rest(h, OWNER, null).call('keys.create', { name: `once ${Date.now()}`, kind: 'scoped', rights: { contacts: ['view'] } }, { operationId }), 'the Owner making a key');
    expect(await keptWith(made.secret), 'replay rows holding the secret').toEqual([]);
    const other = await rest(h, 'Admin of Harbor', null).call('keys.create', { name: `once ${Date.now()}`, kind: 'scoped', rights: { contacts: ['view'] } }, { operationId });
    expect(JSON.stringify(other).includes(made.secret), "the Admin's call with the Owner's operation id answers the Owner's secret").toBe(false);
  });

  it("regression: apps.workflow-steps.register's signing secret, answered once, stays in the clear in the replay store: the tool is not marked shownOnce", async () => {
    const app = await attackCheck<Driver>('shown-once.ts', 'an installed App', { h, expect: acceptanceExpect });
    const registered = ok<{ signingSecret?: string }>(
      await app.call('apps.workflow-steps.register', { triggers: [], actions: [{ key: 'add-row', name: 'Add row', url: 'https://sheets-once.example/rows', fields: ['email'] }] }),
      'the App registering its first action',
    );
    const secret = registered.signingSecret ?? '';
    expect(secret, 'the signing secret is answered').not.toBe('');
    expect(await keptWith(secret), 'replay rows holding the signing secret').toEqual([]);
  });
});
