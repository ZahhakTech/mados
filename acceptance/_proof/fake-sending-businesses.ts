// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolFactory } from '../../tests/src/boot.ts';
import { defineTool } from '../../packages/platform/tools/src/define-tool.ts';
import { ToolError } from '../../packages/platform/tools/src/errors.ts';
import { uuidv7 } from '../../packages/platform/tools/src/ids.ts';
import { K } from '../consent/support.ts';
import type { Out } from '../contracts/shared.ts';

type Business = Out<typeof K.SendingBusinessCreate>;
type Tool = ReturnType<ToolFactory>[number];

const PRINCIPALS = ['user', 'connected-assistant'] as const;
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A proof fake.' } as const;
const SETTINGS = { module: 'conversations', action: 'manage-settings' } as const;
const EXAMPLE = { name: 'Acme Ltd', companyNumber: '07001234', country: 'US', postalAddress: { lines: ['1 Harbor Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' } };

export function fakeSendingBusinesses(flaw: 'none' | 'no-number-check' = 'none'): ToolFactory {
  return () => {
    const bySubAccount = new Map<string, Business>();
    const ownOf = (subAccountId: string | null): Business => {
      const key = subAccountId ?? '';
      let found = bySubAccount.get(key);
      if (!found) {
        found = { id: uuidv7(), name: 'Draft', setUp: false, companyNumber: null, taxId: null, country: null, postalAddress: null, subAccountIds: subAccountId ? [subAccountId] : [], trashedSubAccountIds: [], version: 1 };
        bySubAccount.set(key, found);
      }
      return found;
    };
    const base = { scope: 'sub-account', caps: {}, spends: false, principals: PRINCIPALS, sensitive: false, consent: false, exposure: 'all', copy: NOT_COPIED } as const;
    const log = (context: { activity: { change: (c: never) => void } }, before: Business, after: Business) =>
      context.activity.change({ recordKind: 'sending-business', recordId: after.id, before: JSON.parse(JSON.stringify(before)), after: JSON.parse(JSON.stringify(after)), versionBefore: before.version, versionAfter: after.version } as never);

    const create = defineTool({
      ...base,
      name: K.SendingBusinessCreate.name,
      title: 'Set up a Sending business (proof fake)',
      description: "Sets up the Sub-account's draft in memory.",
      input: K.SendingBusinessCreate.input,
      output: K.SendingBusinessCreate.output,
      tables: ['sending_businesses'],
      actionClass: 'compensatable',
      undo: { none: 'A proof fake keeps no history.' },
      permission: SETTINGS,
      examples: [EXAMPLE],
      handler: (input, context) => {
        const draft = ownOf(context.tenant.subAccountId);
        if (draft.setUp) throw new ToolError({ code: 'invalid_input', message: 'Already set up; change it with sending-businesses.update.', fields: [{ path: 'name', message: 'Already set up.' }] });
        if (flaw === 'none' && input.companyNumber === undefined && input.taxId === undefined) {
          throw new ToolError({ code: 'invalid_input', message: 'Give a company number or a tax id.', fields: [{ path: 'companyNumber', message: 'Give a company number or a tax id.' }] });
        }
        const next: Business = {
          ...draft,
          name: input.name,
          setUp: true,
          companyNumber: input.companyNumber ?? null,
          taxId: input.taxId ?? null,
          country: input.country,
          postalAddress: input.postalAddress,
          version: draft.version + 1,
        };
        bySubAccount.set(context.tenant.subAccountId ?? '', next);
        log(context as never, draft, next);
        return Promise.resolve(next);
      },
    });

    const update = defineTool({
      ...base,
      name: K.SendingBusinessUpdate.name,
      title: 'Change a Sending business (proof fake)',
      description: 'Changes the Sub-account\'s Sending business in memory.',
      input: K.SendingBusinessUpdate.input,
      output: K.SendingBusinessUpdate.output,
      tables: ['sending_businesses'],
      actionClass: 'compensatable',
      undo: { none: 'A proof fake keeps no history.' },
      permission: SETTINGS,
      examples: [{ postalAddress: EXAMPLE.postalAddress }],
      handler: (input, context) => {
        const now = ownOf(context.tenant.subAccountId);
        if (input.id !== undefined && input.id !== now.id) throw new ToolError({ code: 'not_found', message: 'Not found.' });
        const next: Business = { ...now, ...(input.postalAddress ? { postalAddress: input.postalAddress } : {}), ...(input.country ? { country: input.country } : {}), version: now.version + 1 };
        bySubAccount.set(context.tenant.subAccountId ?? '', next);
        log(context as never, now, next);
        return Promise.resolve(next);
      },
    });

    const list = defineTool({
      ...base,
      name: K.SendingBusinessList.name,
      title: 'List Sending businesses (proof fake)',
      description: "Reads the Sub-account's Sending business from memory.",
      input: K.SendingBusinessList.input,
      output: K.SendingBusinessList.output,
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      permission: { module: 'conversations', action: 'view' },
      examples: [{}],
      handler: (_input, context) => Promise.resolve({ sendingBusinesses: [ownOf(context.tenant.subAccountId)], cursor: null }),
    });

    return [create, update, list] as Tool[];
  };
}
