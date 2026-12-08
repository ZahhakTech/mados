// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolFactory } from '../../tests/src/boot.ts';
import { defineTool } from '../../packages/platform/tools/src/define-tool.ts';
import { ToolError } from '../../packages/platform/tools/src/errors.ts';
import { uuidv7 } from '../../packages/platform/tools/src/ids.ts';
import { P } from '../_support/platform.ts';
import type { Out } from '../contracts/shared.ts';

type Value = Out<typeof P.CustomValueGet> & { subAccountId: string };
type Tool = ReturnType<ToolFactory>[number];

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A proof fake.' } as const;
const COMMON = { caps: {}, spends: false, principals: ['user', 'connected-assistant'], sensitive: false, consent: false, exposure: 'all', copy: NOT_COPIED, scope: 'sub-account' } as const;
const READ = { ...COMMON, tables: [], actionClass: 'read', undo: { none: 'Reads change nothing.' }, permission: { module: 'settings', action: 'view' } } as const;
const WRITE = { ...COMMON, tables: ['custom_values'], actionClass: 'compensatable', undo: { none: 'A proof fake keeps no undo.' }, permission: { module: 'settings', action: 'manage-settings' } } as const;
const EXAMPLE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

const notFound = () => new ToolError({ code: 'not_found', message: 'Not found.' });
const shown = ({ subAccountId: _, ...value }: Value) => value;

export function fakeCustomValues(flaw: 'none' | 'ignores-sub-account' = 'none'): ToolFactory {
  return () => {
    const values = new Map<string, Value>();
    const find = (id: string, subAccountId: string | null) => {
      const found = values.get(id);
      if (!found || (flaw === 'none' && found.subAccountId !== subAccountId)) throw notFound();
      return found;
    };
    const log = (context: Parameters<Parameters<typeof defineTool>[0]['handler']>[1], before: Value | null, after: Value) =>
      context.activity.change({ recordKind: 'custom-value', recordId: after.id, before: before ? (JSON.parse(JSON.stringify(shown(before))) as never) : null, after: JSON.parse(JSON.stringify(shown(after))) as never, versionBefore: before ? 1 : null, versionAfter: 1 });

    const create = defineTool({
      ...WRITE,
      name: P.CustomValueCreate.name,
      title: 'Add a custom value (proof fake)',
      description: 'Adds a custom value in memory.',
      input: P.CustomValueCreate.input,
      output: P.CustomValueCreate.output,
      examples: [{ name: 'opening hours', value: '9 to 17' }],
      handler: (input, context) => {
        const id = uuidv7();
        const value: Value = { id, name: input.name, value: input.value, reference: `{{custom_value.${id}}}`, source: 'sub-account', locked: false, subAccountId: context.tenant.subAccountId ?? '' };
        values.set(id, value);
        log(context, null, value);
        return Promise.resolve(shown(value));
      },
    });

    const update = defineTool({
      ...WRITE,
      name: P.CustomValueUpdate.name,
      title: 'Change a custom value (proof fake)',
      description: 'Changes a custom value in memory.',
      input: P.CustomValueUpdate.input,
      output: P.CustomValueUpdate.output,
      examples: [{ id: EXAMPLE, value: '8 to 16' }],
      handler: (input, context) => {
        const found = find(input.id, context.tenant.subAccountId);
        const before = { ...found };
        if (input.name !== undefined) found.name = input.name;
        if (input.value !== undefined) found.value = input.value;
        log(context, before, found);
        return Promise.resolve(shown(found));
      },
    });

    const remove = defineTool({
      ...WRITE,
      name: P.CustomValueDelete.name,
      title: 'Delete a custom value (proof fake)',
      description: 'Deletes a custom value from memory.',
      input: P.CustomValueDelete.input,
      output: P.CustomValueDelete.output,
      examples: [{ id: EXAMPLE }],
      handler: (input, context) => {
        const found = find(input.id, context.tenant.subAccountId);
        values.delete(found.id);
        log(context, found, found);
        return Promise.resolve(shown(found));
      },
    });

    const get = defineTool({
      ...READ,
      name: P.CustomValueGet.name,
      title: 'Read a custom value (proof fake)',
      description: 'Reads a custom value from memory.',
      input: P.CustomValueGet.input,
      output: P.CustomValueGet.output,
      examples: [{ id: EXAMPLE }],
      handler: (input, context) => Promise.resolve(shown(find(input.id, context.tenant.subAccountId))),
    });

    const list = defineTool({
      ...READ,
      name: P.CustomValueList.name,
      title: 'List custom values (proof fake)',
      description: 'Lists custom values from memory.',
      input: P.CustomValueList.input,
      output: P.CustomValueList.output,
      examples: [{}],
      handler: (_input, context) => Promise.resolve({ customValues: [...values.values()].filter((v) => v.subAccountId === context.tenant.subAccountId).map(shown), businessHours: null }),
    });

    return [create, update, remove, get, list] as Tool[];
  };
}
