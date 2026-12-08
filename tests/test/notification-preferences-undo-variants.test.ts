// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { checkTool } from '../src/invariants/index.ts';
import { entryOf, ok, rest, OWNER } from './attack-account.ts';

const preferenceTool = 'notifications.preferences.set';
const seed = { seed: 1971929834, runs: 2 };

async function choosePushOnly(h: Harness) {
  ok(await rest(h, OWNER, 'Acme').call(preferenceTool, { choices: [{ kind: 'mention', push: false }] }), 'turn off push for mentions');
}

async function mention(h: Harness, who: string, business: string) {
  const { choices } = ok<{ choices: { kind: string; inApp: boolean; email: boolean; push: boolean; sms: boolean; own: boolean }[] }>(
    await rest(h, who, business).call('notifications.preferences.get', {}), 'read current notification preferences',
  );
  return choices.find(choice => choice.kind === 'mention');
}

it('round-trips a sparse personal preference when the generated save equals the effective defaults', async () => {
  const h = await boot();
  try {
    await choosePushOnly(h);
    await checkTool(h, 'undo', preferenceTool, seed);
  } finally { await h.close(); }
}, 120_000);

it('restores which notification channels the person inherits when the business later changes its defaults', async () => {
  const h = await boot();
  try {
    const owner = rest(h, OWNER, 'Acme');
    const other = rest(h, 'Kim', 'Acme');
    const defaults = { kind: 'mention', inApp: true, email: true, push: true, sms: true };
    ok(await owner.call('notifications.defaults.set', { choices: [defaults] }), 'set Acme defaults');
    ok(await rest(h, OWNER, 'Birch').call('notifications.defaults.set', { choices: [defaults] }), 'set independent Birch defaults');
    await choosePushOnly(h);
    ok(await other.call(preferenceTool, { choices: [{ kind: 'mention', email: true }] }), 'Kim explicitly chooses email');

    const before = await mention(h, OWNER, 'Acme');
    const explicit = await owner.call(preferenceTool, { choices: [{ ...defaults, push: false }] });
    const undoId = entryOf(explicit, 'explicitly choose all four displayed values');
    expect(await mention(h, OWNER, 'Acme')).toEqual(before);
    ok(await owner.call('activity-log.undo', { entryId: undoId }), 'undo the explicit choices');

    ok(await owner.call('notifications.defaults.set', { choices: [{ ...defaults, inApp: false, email: false, sms: false }] }), 'change Acme defaults after Undo');
    expect(await mention(h, OWNER, 'Acme')).toEqual({ kind: 'mention', inApp: false, email: false, push: false, sms: false, own: true });
    expect(await mention(h, OWNER, 'Birch')).toEqual({ ...defaults, push: false, own: true });
    expect(await mention(h, 'Kim', 'Acme')).toEqual({ ...defaults, inApp: false, sms: false, own: true });
  } finally { await h.close(); }
}, 120_000);

it('rejects a partially broken Undo that leaves an inherited email channel pinned to its current default', async () => {
  let brokenRestores = 0;
  const h = await boot({
    tools: deps => defaultTools(deps).map(tool => tool.name !== 'activity-log.undo' ? tool : {
      ...tool,
      handler: async (input, context) => {
        const result = await tool.handler(input, context);
        if (!context.db || context.tenant.principal.kind !== 'user') return result;
        const pinned = await context.db.query(
          `SELECT changed.id FROM platform_objects own
           CROSS JOIN LATERAL platform_user_object_put(own.id, own.kind, own.user_id,
             jsonb_set(own.data, '{choices,mention,email}', 'true'::jsonb), false, false) changed
           WHERE own.account_id = $1 AND own.user_id = $2 AND own.sub_account_id IS NULL
             AND own.kind = 'notification-choices' AND own.deleted_at IS NULL AND own.data->'choices'->'mention' = '{"push":false}'::jsonb`,
          [context.tenant.accountId, context.tenant.principal.id],
        );
        brokenRestores += pinned.rowCount ?? 0;
        return result;
      },
    }),
  });
  try {
    await choosePushOnly(h);
    let failure: unknown;
    try { await checkTool(h, 'undo', preferenceTool, seed); } catch (error) { failure = error; }
    expect(brokenRestores).toBeGreaterThan(0);
    const messages: string[] = [];
    while (failure instanceof Error) {
      messages.push(failure.message);
      failure = failure.cause;
    }
    expect(messages.join('\n')).toMatch(/must restore the visible and stored settings|must leave the object as it was/);
  } finally { await h.close(); }
}, 120_000);
