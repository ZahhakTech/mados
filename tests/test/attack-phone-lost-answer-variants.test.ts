// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { OWNER, established, hmac, topUp } from './attack-phone.ts';
import { hiddenElsewhere, otherPlaceRefused } from './attack-phone-lost-answer.ts';

let h: Harness;

function appliedWhereTheCallIs(tool: AnyTool): AnyTool {
  const ingress = tool.ingress;
  if (!ingress) throw new Error(`${tool.name} takes no signed events`);
  return {
    ...tool,
    ingress: {
      ...ingress,
      async verify(input, request) {
        const verified = await ingress.verify(input, request);
        if (verified === null) return null;
        const event = input as unknown as { payload: string };
        let callId: unknown;
        try {
          callId = (JSON.parse(event.payload) as { data?: { callId?: unknown } }).data?.callId;
        } catch {
          return verified;
        }
        if (typeof callId !== 'string') return verified;
        const { rows } = await h.pools.admin.query<{ sub: string | null }>("SELECT sub_account_id::text AS sub FROM phone.objects WHERE kind = 'call' AND id = $1", [callId]);
        const sub = rows[0]?.sub;
        if (typeof sub !== 'string') return verified;
        const theirs = await h.fakes.carrierProvider.openAccount(sub);
        return ingress.verify({ ...(input as object), connection: theirs.account, signature: hmac(theirs.secret, event.payload) }, request);
      },
    },
  };
}

beforeAll(async () => {
  h = await topUp(await established(await boot({ tools: (deps) => defaultTools(deps).map((tool) => (tool.name === 'phone.events.receive' ? appliedWhereTheCallIs(tool) : tool)) })));
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe("with a carrier's event applied in the place of the call it names, whoever signed it", () => {
  it("a report signed for Acme's carrier account naming a waiting call of Birch is taken, and the check says so: both reports answered 200, the call changed", async () => {
    const seen = await otherPlaceRefused(h, { subAccount: 'Birch', owner: OWNER });
    expect({ refused: seen['refused'], unchanged: seen['unchanged'] === true }).toEqual({ refused: ['200', '200', 401], unchanged: false });
  }, 300_000);

  it("Birch's and Juniper's carrier accounts' reports naming a waiting call of Acme are taken, and the check says so; their staff's own calls are still refused", async () => {
    const seen = await hiddenElsewhere(h);
    const from = seen['from'] as Record<string, Record<string, unknown>>;
    expect({ birch: from['Birch']?.['ringing'], hangupFromBirch: from['Birch']?.['hangup'], unchanged: seen['unchanged'] === true }).toEqual({ birch: '200', hangupFromBirch: 'not_found', unchanged: false });
  }, 300_000);
});
