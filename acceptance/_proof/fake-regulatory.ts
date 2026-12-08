// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolFactory } from '../../tests/src/boot.ts';
import { defineTool } from '../../packages/platform/tools/src/define-tool.ts';
import { ToolError } from '../../packages/platform/tools/src/errors.ts';
import { uuidv7 } from '../../packages/platform/tools/src/ids.ts';
import { P } from '../_support/phone.ts';
import type { Out } from '../contracts/shared.ts';

type Bundle = Out<typeof P.BundleGet>;
type Tool = ReturnType<ToolFactory>[number];

const PRINCIPALS = ['user', 'connected-assistant'] as const;
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A proof fake.' } as const;
const SETTINGS = { module: 'phone', action: 'manage-settings' } as const;

export function fakeRegulatory(flaw: 'none' | 'no-address-check' = 'none'): ToolFactory {
  return () => {
    const bySubAccount = new Map<string, Map<string, Bundle>>();
    const bucket = (subAccountId: string | null) => {
      const key = subAccountId ?? '';
      let found = bySubAccount.get(key);
      if (!found) bySubAccount.set(key, (found = new Map()));
      return found;
    };
    const base = {
      scope: 'sub-account',
      caps: {},
      spends: false,
      principals: PRINCIPALS,
      sensitive: false,
      consent: false,
      exposure: 'all',
      copy: NOT_COPIED,
    } as const;

    const create = defineTool({
      ...base,
      name: P.BundleCreate.name,
      title: 'Submit a regulatory bundle (proof fake)',
      description: 'Keeps a bundle in memory, in review.',
      input: P.BundleCreate.input,
      output: P.BundleCreate.output,
      tables: ['regulatory_bundles'],
      actionClass: 'compensatable',
      undo: { none: 'A proof fake keeps no history.' },
      permission: SETTINGS,
      examples: [{ country: 'GB', numberType: 'local', businessName: 'Acme Ltd' }],
      handler: (input, context) => {
        if (input.country === 'GB' && input.address === undefined && flaw === 'none') {
          throw new ToolError({ code: 'invalid_input', message: 'A UK bundle needs a business address in the UK.', fields: [{ path: 'address', message: 'Give the business address.' }] });
        }
        const bundle: Bundle = {
          id: uuidv7(),
          sendingBusinessId: uuidv7(),
          country: input.country,
          numberType: input.numberType,
          status: 'in-review',
          rejectionReason: null,
          rejectedField: null,
          address: input.address ?? null,
          documents: input.documents.map((d) => ({ id: uuidv7(), kind: d.kind, fileName: d.fileName })),
        };
        bucket(context.tenant.subAccountId).set(bundle.id, bundle);
        context.activity.change({ recordKind: 'regulatory-bundle', recordId: bundle.id, before: null, after: JSON.parse(JSON.stringify(bundle)) as never, versionBefore: null, versionAfter: 1 });
        return Promise.resolve(bundle);
      },
    });

    const update = defineTool({
      ...base,
      name: P.BundleUpdate.name,
      title: 'Change a regulatory bundle (proof fake)',
      description: 'Changes a bundle in memory and puts it back in review.',
      input: P.BundleUpdate.input,
      output: P.BundleUpdate.output,
      tables: ['regulatory_bundles'],
      actionClass: 'compensatable',
      undo: { none: 'A proof fake keeps no history.' },
      permission: SETTINGS,
      examples: [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
      handler: (input, context) => {
        const found = bucket(context.tenant.subAccountId).get(input.id);
        if (!found) throw new ToolError({ code: 'not_found', message: 'Not found.' });
        const next: Bundle = {
          ...found,
          address: input.address ?? found.address,
          documents: input.documents ? input.documents.map((d) => ({ id: uuidv7(), kind: d.kind, fileName: d.fileName })) : found.documents,
          status: input.submit ? 'in-review' : found.status,
        };
        bucket(context.tenant.subAccountId).set(next.id, next);
        context.activity.change({ recordKind: 'regulatory-bundle', recordId: next.id, before: JSON.parse(JSON.stringify(found)) as never, after: JSON.parse(JSON.stringify(next)) as never, versionBefore: 1, versionAfter: 2 });
        return Promise.resolve(next);
      },
    });

    const get = defineTool({
      ...base,
      name: P.BundleGet.name,
      title: 'Read a regulatory bundle (proof fake)',
      description: 'Reads a bundle from memory.',
      input: P.BundleGet.input,
      output: P.BundleGet.output,
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      permission: { module: 'phone', action: 'view' },
      examples: [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
      handler: (input, context) => {
        const found = bucket(context.tenant.subAccountId).get(input.id);
        if (!found) throw new ToolError({ code: 'not_found', message: 'Not found.' });
        return Promise.resolve(found);
      },
    });

    return [create, update, get] as Tool[];
  };
}
