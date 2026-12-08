// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addProviderConnection, findProviderConnection, revokeProviderConnection, type ConnectionGate } from '@mados/db';
import type { ClientBase } from 'pg';
import type { Definition, Problem } from './schemas.ts';
import type { WorkflowRow } from './store.ts';

const CONNECTIONS: ConnectionGate = { add: 'public.workflows_connection_add', change: 'public.workflows_connection_change' };

export const HOOK_PROVIDER = 'workflows-hook';
export const UNSIGNED = 'unsigned';
export { HOOK_EVENT as INBOUND_EVENT } from '@mados/engine';

export const takesUnsigned = (secrets: readonly string[]): boolean => secrets.some((secret) => secret.startsWith(`${UNSIGNED}:`));

export async function addressUnsigned(db: ClientBase, token: string): Promise<boolean> {
  const found = await findProviderConnection(db, HOOK_PROVIDER, token);
  return found !== null && takesUnsigned(found.secrets);
}

export async function unsignedAddressProblems(db: ClientBase, inbound: WorkflowRow['inbound'], definition: Pick<Definition, 'triggers'>): Promise<Problem[]> {
  const out: Problem[] = [];
  for (const trigger of definition.triggers) {
    const token = trigger.kind === 'inbound-webhook' && trigger.options['requireSignature'] === true ? inbound[trigger.id]?.token : undefined;
    if (token === undefined || !(await addressUnsigned(db, token))) continue;
    out.push({
      stepId: null,
      triggerId: trigger.id,
      path: `definition.triggers.${trigger.id}`,
      message: `The inbound webhook ${trigger.id} requires a signed request, but its address was made before that and takes unsigned ones. Press "Make a new address" on the trigger (workflows.inbound-webhooks.rotate) to get its signing secret; the old address stops at once.`,
    });
  }
  return out;
}

export async function syncHookConnections(db: ClientBase, before: WorkflowRow['inbound'], after: WorkflowRow['inbound']): Promise<WorkflowRow['inbound']> {
  const out: WorkflowRow['inbound'] = {};
  const kept = new Set<string>();
  for (const [triggerId, hook] of Object.entries(after)) {
    const was = Object.values(before).find((b) => b.token === hook.token && b.connectionId);
    const connectionId = hook.connectionId ?? was?.connectionId ?? (await addProviderConnection(db, { provider: HOOK_PROVIDER, ref: hook.token, secrets: [hook.secret ?? `${UNSIGNED}:${hook.token}`] }, CONNECTIONS));
    kept.add(connectionId);
    out[triggerId] = { token: hook.token, connectionId };
  }
  for (const hook of Object.values(before)) {
    if (hook.connectionId && !kept.has(hook.connectionId)) await revokeProviderConnection(db, hook.connectionId, CONNECTIONS);
  }
  return out;
}
