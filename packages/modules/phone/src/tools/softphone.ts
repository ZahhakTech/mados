// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { CONVERSATIONS_VIEW, here, phoneTool, userOf, type Deps } from '../common.ts';
import { byKey } from '../store.ts';
import { SOFTPHONE_KEY_PURPOSE, type CarrierAccountData } from './numbers.ts';
import { secrets } from '@mados/db';

export function softphoneTools(deps: Deps): AnyTool[] {
  const token = phoneTool({
    name: 'calls.softphone-token',
    title: "Get the softphone's carrier token",
    description:
      "A token for your own web softphone to the carrier's voice product, so your calls ring in the browser, valid for an hour (expiresAt). available is false, with no token, while the Sub-account has no number with the carrier yet or the carrier has no browser softphone. It rings calls only: calls are placed and changed with the calls tools.",
    input: z.object({}),
    output: z.object({ available: z.boolean(), token: z.string().nullable(), identity: z.string().nullable(), expiresAt: z.string().nullable() }),
    tables: [],
    answersCredential: 'a softphone token that makes and takes calls as the caller',
    actionClass: 'read',
    permission: CONVERSATIONS_VIEW,
    principals: ['user'],
    examples: [{}],
    handler: async (_input, context) => {
      const { db, where } = here(context);
      const user = userOf(context);
      const account = await byKey<CarrierAccountData>(db, where, 'carrier-account', deps.carrier.provider);
      const sign = deps.carrier.softphoneToken?.bind(deps.carrier);
      const key = account?.data.softphoneKey;
      if (user === null || account === null || key === undefined || sign === undefined) return { available: false, token: null, identity: null, expiresAt: null };
      if (key.secretId === undefined) return { available: true, ...(await sign(account.data.account, user, { id: key.id })) };
      const secret = await secrets.get(db, key.secretId, SOFTPHONE_KEY_PURPOSE);
      if (secret === null) return { available: false, token: null, identity: null, expiresAt: null };
      return { available: true, ...(await sign(account.data.account, user, { id: key.id, secret })) };
    },
  });
  return [token];
}
