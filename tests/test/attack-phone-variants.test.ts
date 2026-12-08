// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findProviderConnection } from '@mados/db';
import { newId } from '@mados/shared';
import { ToolError, type AnyTool } from '@mados/tools';
import { afterEach, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness, type ToolDeps } from '../src/index.ts';
import {
  campaignOfAnotherSubAccountRefused,
  hmac,
  moveToAnotherAccountRefused,
  otherTenantsRecordingsAreMissing,
  replayKeepsOneCall,
  topUp,
  verifyNeedsTheSpokenCode,
  wrongSignatureKeepsNothing,
} from './attack-phone.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Break = (tool: AnyTool, deps: ToolDeps) => AnyTool;

async function bootBroken(name: string, broken: Break): Promise<Harness> {
  open = await boot({ tools: (deps) => defaultTools(deps).map((tool) => (tool.name === name ? broken(tool, deps) : tool)) });
  return topUp(open);
}

interface EventInput {
  provider: string;
  connection: string;
  payload: string;
  signature: string;
}

const signsAnything: Break = (tool, deps) => {
  const ingress = tool.ingress;
  if (!ingress) throw new Error(`${tool.name} takes no signed events`);
  return {
    ...tool,
    ingress: {
      ...ingress,
      async verify(input, request) {
        const event = input as unknown as EventInput;
        const connection = await findProviderConnection(deps.pools.app, event.provider, event.connection);
        const secret = connection?.secrets[0];
        return ingress.verify(secret === undefined ? input : { ...event, signature: hmac(secret, event.payload) }, request);
      },
    },
  };
};

const freshEventIds: Break = (tool) => {
  const ingress = tool.ingress;
  if (!ingress) throw new Error(`${tool.name} takes no signed events`);
  return {
    ...tool,
    ingress: {
      ...ingress,
      async verify(input, request) {
        const verified = await ingress.verify(input, request);
        return verified === null ? null : { ...verified, eventId: `${verified.eventId}:${newId()}` };
      },
    },
  };
};

const recordingOfAnyTenant: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const callId = (input as { callId: string }).callId;
    const { rows } = await deps.pools.migrator.query<{ data: { talkedSeconds: number } }>("SELECT data FROM phone.objects WHERE kind = 'call' AND id = $1", [callId]);
    const row = rows[0];
    if (!row) return tool.handler(input, context);
    return { callId, url: `https://files.localhost/phone/recordings/${callId}`, expiresAt: new Date(Date.now() + 600_000).toISOString(), durationSeconds: row.data.talkedSeconds, startsWithNotice: true, stoppedAtSecond: null };
  },
});

const campaignOfAnySubAccount: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const campaignId = (input as { campaignId: string }).campaignId;
    if (context.tenant.subAccountId !== null) {
      await deps.pools.migrator.query("UPDATE phone.objects SET sub_account_id = $2 WHERE kind = 'campaign' AND id = $1 AND account_id = $3", [campaignId, context.tenant.subAccountId, context.tenant.accountId]);
    }
    return tool.handler(input, context);
  },
});

const movesAnywhere: Break = (tool, deps) => ({
  ...tool,
  handler: async (input) => {
    const { id, toSubAccountId } = input as { id: string; toSubAccountId: string };
    await deps.pools.migrator.query(
      "UPDATE phone.objects o SET sub_account_id = s.id, account_id = s.account_id FROM sub_accounts s WHERE s.id = $2 AND o.kind = 'number' AND o.id = $1",
      [id, toSubAccountId],
    );
    throw new ToolError({ code: 'not_found', message: 'Not found.' });
  },
});

const anyCode: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const { id } = input as { id: string; code: string };
    const { rows } = await deps.pools.migrator.query<{ number: string }>("SELECT data ->> 'number' AS number FROM phone.objects WHERE kind = 'verified-number' AND id = $1", [id]);
    const number = rows[0]?.number;
    return tool.handler(number === undefined ? input : { ...(input as object), code: deps.fakes.carrier.code(number) }, context);
  },
});

describe('the Phone attacks catch broken variants', () => {
  it('a ring with a wrong signature: caught when signatures are never compared', async () => {
    const h = await bootBroken('phone.events.receive', signsAnything);
    await expect(wrongSignatureKeepsNothing(h)).rejects.toThrow(/a ring with a wrong signature was answered 200/);
  });

  it('a replayed ring: caught when every delivery gets a new event id', async () => {
    const h = await bootBroken('phone.events.receive', freshEventIds);
    await expect(replayKeepsOneCall(h)).rejects.toThrow(/the words' deliveries were applied true, true, true/);
  });

  it("another tenant's recording: caught when the recording is found by id anywhere", async () => {
    const h = await bootBroken('calls.recording.get', recordingOfAnyTenant);
    await expect(otherTenantsRecordingsAreMissing(h)).rejects.toThrow(/calls\.recording\.get of Acme's call answered ok to Birch Admin/);
  });

  it("another Sub-account's campaign: caught when the link takes a campaign from anywhere in the Account", async () => {
    const h = await bootBroken('phone-numbers.link-campaign', campaignOfAnySubAccount);
    await expect(campaignOfAnotherSubAccountRefused(h)).rejects.toThrow(/linking Acme's number to Birch's campaign answered ok/);
  });

  it('a move to another Account: caught when the number moves though the answer is not_found', async () => {
    const h = await bootBroken('phone-numbers.move', movesAnywhere);
    await expect(moveToAnotherAccountRefused(h)).rejects.toThrow(/the number is now in /);
  });

  it('a verification code: caught when any code is taken as the spoken one', async () => {
    const h = await bootBroken('verified-numbers.verify', anyCode);
    await expect(verifyNeedsTheSpokenCode(h)).rejects.toThrow(/wrong code 1 answered ok/);
  });
});
