// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS, isSensitive, type AnyTool } from '@mados/tools';
import { newId } from '@mados/shared';
import type { Harness } from '../boot.ts';
import { arrange, giveRole, property, restoreRole, withReferences, type CheckContext } from './checks.ts';
import { inputArbitrary } from './arbitrary.ts';
import { CheckFailure, describe, must } from './probe.ts';

async function roleFor(h: Harness, place: string | null, tool: AnyTool, module: string, action: string): Promise<string> {
  const owner = await h.tenant('Owner of Harbor', place);
  const rights: Record<string, string[]> = { [tool.permission.module]: [...ROLE_ACTIONS] };
  rights[module] = ROLE_ACTIONS.filter((a) => a !== action);
  if (module === tool.permission.module && action === tool.permission.action) throw new CheckFailure(`${tool.name} needs ${action} in ${module} itself`);
  const role = await h.roles.create(owner, { name: `${tool.name} without ${action} in ${module} ${newId().slice(-12)}`, rights });
  if (role.id === null) throw new CheckFailure('a custom Role came back without an id');
  return role.id;
}

export const compound = (tool: AnyTool): boolean => tool.performs !== undefined && tool.principals.includes('user');

export async function compoundCall(ctx: CheckContext): Promise<void> {
  const { h, probe, plan } = ctx;
  const { tool } = plan;
  const place = plan.place === 'sub-account' ? 'Acme' : null;
  await property(ctx, inputArbitrary(tool), async (raw) => {
    let object: Record<string, unknown> | null;
    try {
      object = await arrange(probe, plan, [], raw);
    } catch (error) {
      if (error instanceof CheckFailure) object = null;
      else throw error;
    }
    const input = withReferences(raw, plan, object);
    const parsed = tool.input.safeParse(input);
    if (!parsed.success) return;
    for (const action of tool.performs?.(parsed.data) ?? []) {
      const inner = h.registry.get(action.tool);
      must(inner !== undefined, `${tool.name} declares it performs ${action.tool}, which is not registered`);
      const { module, action: right } = inner.permission;
      await giveRole(h, place, 'Kim', { roleId: await roleFor(h, place, tool, module, right) });
      try {
        const outcome = await h.as('Kim', { subAccount: place }).driver('rest').call(tool.name, input);
        must(!outcome.ok, `${tool.name} succeeded for Kim, whose Role lacks ${right} in ${module}, which ${inner.name} needs: ${describe(outcome)}`);
      } finally {
        await restoreRole(h, place, 'Kim');
      }
      const innerInput = inner.input.safeParse(action.input ?? {});
      if (innerInput.success && isSensitive(inner, innerInput.data) && tool.principals.includes('connected-assistant')) {
        const outcome = await h.assistant('Owner of Harbor', { subAccount: place }).driver('mcp').call(tool.name, input);
        must(
          !outcome.ok && ['approval_required', 'forbidden'].includes(outcome.error.code),
          `${tool.name} by an assistant takes ${inner.name}'s sensitive action, so it must ask for a person's approval: ${describe(outcome)}`,
        );
      }
    }
  });
}
