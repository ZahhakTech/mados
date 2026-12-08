// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRecords } from '@mados/records';
import { newId } from '@mados/shared';
import { defineHarnessModule, type ObjectMaker } from './define.ts';

export default defineHarnessModule({
  name: 'records',
  compose({ pools, db, now, permissions, options, onError, recordHooks, runtime }) {
    const { wrap, ...own } = options.records ?? {};
    const made = createRecords({
      pools,
      db,
      bulkPollMs: 50,
      now,
      permissions,
      undoTargets: recordHooks.undoTargets,
      fileOwners: recordHooks.fileOwners,
      tools: recordHooks.tools,
      runtime,
      ...own,
      onError: (error) => onError('records.bulk (runner)', error),
    });
    const records = wrap ? wrap(made) : made;
    let next = 0;
    const idOf = (data: Record<string, unknown>) => {
      if (typeof data['id'] !== 'string') throw new Error(`expected an id, got ${JSON.stringify(data)}`);
      return data['id'];
    };
    const label: ObjectMaker = async ({ call }) =>
      idOf(await call('records.link-labels.create', { name: `harness link ${next++} ${newId().slice(-8)}`, fromKind: 'contact', toKind: 'contact' }));
    const end: ObjectMaker = async ({ call }) => idOf(await call('records.create', { kind: 'contact', fields: { firstName: 'Link', lastName: `End ${next++} ${newId().slice(-8)}` } }));
    const linked: ObjectMaker = async (context) => {
      const recordId = context.made['recordId'];
      if (typeof recordId !== 'string') throw new Error(`${context.tool} names no Record to link the other end to`);
      const toId = await end(context);
      await context.call('records.links.add', { fromId: recordId, toId, labelId: await label(context) });
      return toId;
    };
    return {
      tools: records.tools,
      makers: { 'records.links:label': label, 'records.links:from': end, 'records.links:to': end, 'records.links.primary:other': linked },
      routes: [{ path: '/files/*', fetch: (request) => records.files.fetch(request) }],
      close: () => records.bulk.stop(),
      settle: () => records.bulk.drain(),
      advance: async (ms) => {
        await pools.migrator.query('UPDATE records SET deleted_at = deleted_at - make_interval(secs => $1::double precision / 1000) WHERE deleted_at IS NOT NULL', [ms]);
      },
      records,
    };
  },
});
