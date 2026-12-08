// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolFailure, holdCodeReach, type AskPerson, type CodeRuntime, type CodeRunResult } from '@mados/code-runtime';
import { secrets as secretStore } from '@mados/db';
import { filterEnv, findRecords, hiddenKeys, loadFields, queryRecords, type Place } from '@mados/record-core';
import { walletStopped } from '@mados/shared';
import { recordUsage, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { Step } from './schemas.ts';
import { closedToolReason, type WorkflowsDeps } from './tools/common.ts';

type CodeStep = Extract<Step, { kind: 'code' }>;

export const CODE_USAGE_ITEM = 'code.run';

export function codeRunCost(guidePrice: ((item: string, units: number) => number) | undefined, meteredMs: number): number {
  if (guidePrice === undefined) return 0;
  try {
    return guidePrice(CODE_USAGE_ITEM, meteredMs);
  } catch {
    return 0;
  }
}

const UUIDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const CREDENTIAL_PURPOSE = 'workflows.credential';

async function openSecrets(db: ClientBase, place: { accountId: string; subAccountId: string | null }, step: CodeStep): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, credentialId] of Object.entries(step.secrets)) {
    const { rows } = await db.query<{ secret_id: string | null }>(
      'SELECT secret_id FROM workflow_credentials WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3 AND deleted_at IS NULL',
      [place.accountId, place.subAccountId, credentialId],
    );
    const secretId = rows[0]?.secret_id;
    if (!secretId) throw new CodeStepError(`The credential this step names as secrets.${name} is gone; choose another and publish again.`);
    const value = await secretStore.get(db, secretId, CREDENTIAL_PURPOSE);
    if (value === null) throw new CodeStepError(`The credential this step names as secrets.${name} has no secret stored.`);
    out[name] = value;
  }
  return out;
}

export class CodeStepError extends Error {
  walletRefused: { reason: string; subAccountId: string | null } | null = null;
}

export interface CodeOutcome {
  run: CodeRunResult;
  cost: { amountMicros: number; currency: 'USD' } | null;
}

async function hiddenHeld(context: ToolContext, place: Place, recordId: string): Promise<string[]> {
  if (context.visibility.hiddenFields.length === 0) return [];
  const db = context.db as ClientBase;
  const found = (await findRecords(db, place, [recordId])).get(recordId);
  if (!found) return [];
  const hidden = [...hiddenKeys(await loadFields(db, place, found.kind), context.visibility)];
  if (hidden.length === 0) return [];
  const all = { ...context.visibility, hiddenFields: [] };
  const env = await filterEnv(db, place, found.kind, all, { linked: false });
  const held: string[] = [];
  for (const field of hidden) {
    const got = await queryRecords(db, env, all, { filter: { field, op: 'not_empty' }, ids: [recordId], limit: 1 }).catch(() => null);
    if (got?.ids.includes(recordId)) held.push(field);
  }
  return held;
}

export async function runCodeStep(
  context: ToolContext,
  deps: WorkflowsDeps,
  place: { accountId: string; subAccountId: string | null },
  step: CodeStep,
  inputs: Record<string, unknown>,
  options: { onlyRecord?: string | null; record?: { id: string; place: Place }; ask?: AskPerson } = {},
): Promise<CodeOutcome> {
  const runtime: CodeRuntime | undefined = deps.codeRuntime;
  if (!runtime) throw new CodeStepError('The customer code runtime is not connected to this server, so code steps cannot run yet.');
  const reach = await holdCodeReach(context, step.allowHosts, `This code step (${step.id})`, options.ask);
  const db = context.db as ClientBase;
  const values = await openSecrets(db, place, step);
  const closed = closedToolReason(deps.catalogue);
  const testing = options.onlyRecord !== undefined;
  const outsideTest = (name: string, input: unknown): string | null => {
    if (!testing) return null;
    const tool = deps.catalogue().find((t) => t.name === name);
    if (!tool || tool.actionClass === 'read') return null;
    const ids = new Set(JSON.stringify(input ?? null).match(UUIDS) ?? []);
    const chosen = options.onlyRecord;
    if (chosen && ids.has(chosen) && ids.size === 1) return null;
    return chosen
      ? `A test acts only on the Record it runs on; ${name} here names ${ids.size === 0 ? 'no Record' : 'something else'}, so the test does not run it.`
      : `A test with no Record changes nothing; ${name} would, so the test does not run it. Test it on a Record.`;
  };
  const held = await context.reserve({ item: CODE_USAGE_ITEM, units: runtime.maxMeteredMs() });
  if (held?.status === 'refused') {
    const refused = new CodeStepError(walletStopped('This code run did not start', held.reason));
    refused.walletRefused = { reason: held.reason, subAccountId: held.subAccountId };
    throw refused;
  }
  const tenant = context.tenant.subAccountId ?? context.tenant.accountId;
  const record = options.record;
  const hidden = record ? await hiddenHeld(context, record.place, record.id) : [];
  const run = await context.outside((tools) => {
    let queue: Promise<unknown> = Promise.resolve();
    const callTool = (name: string, input: unknown, stopped: AbortSignal): Promise<unknown> => {
      const call = queue.then(async () => {
        if (stopped.aborted) throw new ToolFailure('cancelled', 'The code run ended before this tool call started.');
        const why = name === 'workflows.code.run' ? 'workflows.code.run is not available to code: a code step cannot run another code step.' : closed(name);
        if (why) throw new ToolFailure('forbidden', why);
        const notHere = outsideTest(name, input);
        if (notHere) throw new ToolFailure('forbidden', notHere);
        const result = await tools.call(name, input, { asOwnAction: true });
        if (!result.ok) throw new ToolFailure(result.error.code, result.error.message);
        const answered = result.data !== null && typeof result.data === 'object' ? (result.data as { id?: unknown }).id : undefined;
        if (record && hidden.length > 0 && answered === record.id) {
          throw new ToolFailure('forbidden', `No permission: the publisher's Role keeps ${hidden.map((f) => `the field "${f}"`).join(', ')} of this Record hidden, so code may not read it through ${name}. Someone whose Role sees it must publish the workflow again.`);
        }
        return result.data;
      });
      queue = call.catch(() => undefined);
      return call;
    };
    return runtime.run({ tenant, source: step.source, inputs, secrets: values, reach, callTool });
  }, { again: { never: 'a code step\'s code may send to its hosts, which take no key of ours, so run again it could act twice' } });
  recordUsage(context.activity, {
    key: `workflows:code-run:${uuidv7()}`,
    item: CODE_USAGE_ITEM,
    quantity: run.meteredMs,
    ...(held?.status === 'reserved' ? { reservationId: held.id } : {}),
  });
  const ours = { amountMicros: codeRunCost(deps.guidePrice, run.meteredMs), currency: 'USD' as const };
  const [shown] = (await context.shownPrices?.([{ item: CODE_USAGE_ITEM, units: run.meteredMs }], [ours])) ?? [ours];
  return { run, cost: shown === ours ? ours : null };
}
