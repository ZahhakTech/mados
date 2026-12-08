// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Source, WorkflowIdentity } from '@mados/roles';
import type { Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import { databaseNow } from '@mados/db';

const PLAN_PRINCIPAL = /^client-plan:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const CONSUMER = 'account.plan-setup';
const SET_UP_TOOL = 'client-plans.signups.set-up';
const STUCK_TOOL = 'client-plans.signups.stuck';

export const planPrincipalId = (planId: string): string => `client-plan:${planId}`;

interface Queryable {
  query<R extends object>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export function createPlanPrincipals(db: Queryable): Source<WorkflowIdentity> {
  return {
    async find(tenant) {
      const match = tenant.principal.kind === 'workflow' ? PLAN_PRINCIPAL.exec(tenant.principal.id) : null;
      if (!match?.[1]) return null;
      const { rows } = await db.query<{ built_in: 'owner' | 'admin' | 'user' | null; role_id: string | null }>(
        'SELECT set_up_built_in AS built_in, set_up_role_id::text AS role_id FROM client_plans WHERE account_id = $1 AND id = $2',
        [tenant.accountId, match[1]],
      );
      const row = rows[0];
      if (!row) return null;
      const publisherRole = row.built_in !== null ? { builtIn: row.built_in } : row.role_id !== null ? { roleId: row.role_id } : null;
      return publisherRole === null ? null : { publisherRole, subAccountId: tenant.subAccountId };
    },
  };
}

export interface PlanSetupOptions {
  migrator: Pool;
  runtime: () => Runtime;
  pollMs?: number;
  onError?: (error: unknown) => void;
}

export interface PlanSetup {
  stop(): Promise<void>;
  settle(): Promise<void>;
}

interface SetupEvent {
  event_id: string;
  setup_event_id: string;
  account_id: string;
  sub_account_id: string | null;
  data: { signupId?: string; clientPlanId?: string };
}

const OLD_PRICE_CONFLICT = 'This call met another changing the same things at once and gave way; nothing was changed. Send it again with the same operation id. The payment is kept. Give the plan a set-up Role by saving it again as an Admin, or retry once that Role is fixed.';

async function legacyCheckoutFailures(options: PlanSetupOptions): Promise<SetupEvent[]> {
  const { rows } = await options.migrator.query<SetupEvent>(
    `SELECT stuck.event_id, paid.event_id AS setup_event_id, stuck.account_id, stuck.sub_account_id, paid.data
       FROM outbox_events stuck
       JOIN plan_signups s ON s.account_id = stuck.account_id AND s.id::text = stuck.data->>'signupId'
       JOIN client_plans p ON p.account_id = s.account_id AND p.id = s.client_plan_id
       JOIN outbox_events paid ON paid.account_id = s.account_id AND paid.kind = 'business'
        AND paid.event_type = 'client-plans.signup.paid' AND paid.data->>'setUp' = 'true'
        AND paid.data->>'signupId' = s.id::text AND paid.data->>'clientPlanId' = p.id::text
       JOIN outbox_receipts original ON original.consumer = $1 AND original.event_id = paid.event_id
      WHERE stuck.kind = 'business' AND stuck.event_type = 'client-plans.signup.stuck'
        AND NOT (stuck.data ? 'reason') AND right(stuck.data->'attention'->>'detail', length($2)) = $2
        AND s.paid_at IS NOT NULL AND s.set_up_at IS NULL AND s.sub_account_id IS NULL
        AND s.checkout_terms IS NOT NULL AND s.checkout_plan_version IS DISTINCT FROM p.version
        AND p.snapshot_id IS NOT NULL AND NOT p.approve_signups AND p.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM outbox_receipts r WHERE r.consumer = $1 AND r.event_id = stuck.event_id)
      ORDER BY stuck.created_at, stuck.seq LIMIT 50`,
    [CONSUMER, OLD_PRICE_CONFLICT],
  );
  return rows;
}

async function runOnce(options: PlanSetupOptions, startedAt: Date, lookForLegacyFailures: boolean): Promise<void> {
  const { rows } = await options.migrator.query<SetupEvent>(
    `SELECT e.event_id, e.event_id AS setup_event_id, e.account_id, e.sub_account_id, e.data FROM outbox_events e
      WHERE e.kind = 'business' AND e.event_type IN ('client-plans.signup.paid', 'client-plans.signup.retried') AND e.data->>'setUp' = 'true' AND e.created_at >= $1
        AND NOT EXISTS (SELECT 1 FROM outbox_receipts r WHERE r.consumer = $2 AND r.event_id = e.event_id)
      ORDER BY e.created_at, e.seq LIMIT 50`,
    [startedAt, CONSUMER],
  );
  if (lookForLegacyFailures) {
    for (const failure of await legacyCheckoutFailures(options)) rows.push(failure);
  }
  for (const event of rows) {
    const { signupId, clientPlanId } = event.data;
    if (typeof signupId === 'string' && typeof clientPlanId === 'string') {
      const version = await options.migrator.query<{ v: string | null }>(
        `SELECT CASE WHEN p.set_up_built_in IS NOT NULL THEN 1 ELSE r.version END::text AS v
           FROM client_plans p LEFT JOIN roles r ON r.account_id = p.account_id AND r.id = p.set_up_role_id
          WHERE p.account_id = $1 AND p.id = $2`,
        [event.account_id, clientPlanId],
      );
      const result = await options
        .runtime()
        .run(
          SET_UP_TOOL,
          { signupId },
          {
            tenant: { accountId: event.account_id, subAccountId: null, principal: { kind: 'workflow', id: planPrincipalId(clientPlanId) }, permissionVersion: Number(version.rows[0]?.v ?? 1) },
            surface: 'workflow',
            operationId: `plan-setup-${event.setup_event_id}`,
          },
        );
      if (!result.ok) {
        if (event.setup_event_id !== event.event_id && result.error.code === 'operation_in_progress') continue;
        const reported = await options
          .runtime()
          .run(
            STUCK_TOOL,
            { signupId, reason: `${result.error.message}`.slice(0, 500) },
            { tenant: { accountId: event.account_id, subAccountId: null, principal: { kind: 'system', id: 'due-events' }, permissionVersion: 1 }, surface: 'workflow', operationId: `plan-stuck-${event.event_id}` },
          );
        if (!reported.ok) options.onError?.(new Error(`${STUCK_TOOL} for sign-up ${signupId}: ${reported.error.code}: ${reported.error.message}`));
      }
    }
    await options.migrator.query('INSERT INTO outbox_receipts (consumer, event_id, account_id, sub_account_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [
      CONSUMER,
      event.event_id,
      event.account_id,
      event.sub_account_id,
    ]);
  }
}

async function resumeFrom(migrator: Pool): Promise<Date> {
  const { rows } = await migrator.query<{ at: Date | null }>(
    `SELECT max(e.created_at) AS at FROM outbox_receipts r JOIN outbox_events e ON e.event_id = r.event_id
      WHERE r.consumer = $1 AND e.kind = 'business' AND e.event_type IN ('client-plans.signup.paid', 'client-plans.signup.retried')`,
    [CONSUMER],
  );
  const from = rows[0]?.at ?? (await databaseNow(migrator));
  return new Date(new Date(from).getTime() - 10 * 60_000);
}

export function startPlanSetup(options: PlanSetupOptions): PlanSetup {
  let started: Promise<Date> | null = null;
  const startedAt = (): Promise<Date> =>
    (started ??= resumeFrom(options.migrator).catch((error: unknown) => {
      started = null;
      throw error;
    }));
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  let nextLegacyCheck = 0;
  const pass = (): Promise<void> =>
    startedAt().then((at) => {
      const now = performance.now();
      const lookForLegacyFailures = now >= nextLegacyCheck;
      if (lookForLegacyFailures) nextLegacyCheck = now + 10_000;
      return runOnce(options, at, lookForLegacyFailures);
    }).catch((error: unknown) => {
      if (!stopped) options.onError?.(error);
    });
  const tick = (): void => {
    if (stopped) return;
    if (running) {
      timer = setTimeout(tick, options.pollMs ?? 250);
      return;
    }
    running = pass().finally(() => {
      running = null;
      if (!stopped) timer = setTimeout(tick, options.pollMs ?? 250);
    });
  };
  timer = setTimeout(tick, options.pollMs ?? 250);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
    async settle() {
      while (running) await running;
      running = pass();
      await running;
      running = null;
    },
  };
}
