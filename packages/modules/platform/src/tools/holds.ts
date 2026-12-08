// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, kept, type AnyTool, type ToolContext } from '@mados/tools';
import type { Pool } from 'pg';
import * as z from 'zod';
import { Instant, derivedId, platformTool } from '../util.ts';

const KIND = z.enum(['read-only', 'no-send', 'no-charge']);
type Kind = z.infer<typeof KIND>;

const holdOf = (kind: Kind) => `kill-switch:${kind}`;

function logged(context: ToolContext, kind: Kind, on: boolean, note: string): void {
  context.activity.change({ recordKind: 'kill-switch', recordId: derivedId('kill-switch', kind), subAccountId: null, before: { kind, on: !on }, after: { kind, on, note }, versionBefore: on ? 0 : 1, versionAfter: on ? 1 : 2 });
}

const Hold = z.object({
  stops: KIND,
  hold: z.string(),
  since: Instant,
  why: z.string(),
});

export function holdTools(deps: { migrator: Pool }): AnyTool[] {
  const by = (id: string) => `operator:${id}`;

  const list = platformTool({
    name: 'operations.holds.list',
    title: "List the cell's kill switches",
    description:
      "Operators only, in the install's own Account: every hold standing on the cell's writes (read-only), sending (no-send) and charging (no-charge), whoever put it (an Operator's kill switch, a restore, a journal outage), with when and why.",
    input: z.object({}),
    output: z.object({ holds: z.array(Hold) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'operations', action: 'view' },
    principals: ['operator'],
    operatorOwn: true,
    examples: [{}],
    handler: async () => {
      const { rows } = await deps.migrator.query<{ stops: Kind; hold: string; since: Date; why: string }>(
        `SELECT 'read-only' AS stops, hold, since, why FROM engine.write_holds
         UNION ALL SELECT 'no-send', hold, since, why FROM engine.send_holds
         UNION ALL SELECT 'no-charge', hold, since, why FROM engine.charge_holds
         ORDER BY since, hold`,
      );
      return { holds: rows.map((r) => ({ stops: r.stops, hold: r.hold, since: r.since.toISOString(), why: r.why })) };
    },
  });

  const put = platformTool({
    name: 'operations.holds.put',
    title: 'Turn a kill switch on',
    description:
      "Operators only, in the install's own Account, with no deploy: turns on read-only (every call that is not a read from a person, an agent or an App is refused; the platform's own jobs, signed provider events and Operators go on), no-send (no queued send of any kind leaves; each waits and goes once it is off) or no-charge (no charge, refund or payout reaches a payment provider; each is asked again once it is off) for the whole cell, at once. Kept with why in the hold's log. Already on, it stays as it was.",
    input: z.object({ kind: KIND, why: z.string().trim().min(1).max(2000) }),
    output: z.object({ kind: KIND, on: z.literal(true), already: z.boolean() }),
    tables: ['write_holds', 'send_holds', 'charge_holds'],
    actionClass: 'irreversible',
    undo: { none: 'Turned off by operations.holds.clear, with the evidence it may go.' },
    permission: { module: 'operations', action: 'edit' },
    principals: ['operator'],
    operatorOwn: true,
    examples: [{ kind: 'no-send', why: 'A provider is sending duplicates; holding every send while it is looked at.' }],
    handler: async (input, context) => {
      const who = by(context.tenant.principal.id);
      const hold = holdOf(input.kind);
      const { rows } =
        input.kind === 'read-only'
          ? await deps.migrator.query<{ made: boolean }>('SELECT engine.write_hold_put($1, $2, $3) AS made', [hold, input.why, who])
          : input.kind === 'no-send'
            ? await deps.migrator.query<{ made: boolean }>("SELECT engine.send_hold_put($1, ARRAY['*'], $2, $3) AS made", [hold, input.why, who])
            : await deps.migrator.query<{ made: boolean }>('SELECT engine.charge_hold_put($1, $2, $3) AS made', [hold, input.why, who]);
      const already = rows[0]?.made !== true;
      if (already) return kept(context, { kind: input.kind, on: true as const, already });
      logged(context, input.kind, true, input.why);
      return { kind: input.kind, on: true as const, already };
    },
  });

  const clear = platformTool({
    name: 'operations.holds.clear',
    title: 'Turn a kill switch off',
    description:
      "Operators only, in the install's own Account: turns off the kill switch an Operator put (kill-switch:<kind>), on the evidence that it may go, kept in the hold's log. A hold a restore or a journal outage put is left to its own step. Already off, nothing changes.",
    input: z.object({ kind: KIND, evidence: z.string().trim().min(1).max(2000) }),
    output: z.object({ kind: KIND, on: z.literal(false), was: z.boolean() }),
    tables: ['write_holds', 'send_holds', 'charge_holds'],
    actionClass: 'irreversible',
    undo: { none: 'Turned on again by operations.holds.put.' },
    permission: { module: 'operations', action: 'edit' },
    principals: ['operator'],
    operatorOwn: true,
    examples: [{ kind: 'no-send', evidence: 'The provider fixed the duplicates (their incident note); the test send went once.' }],
    handler: async (input, context) => {
      const fn = input.kind === 'read-only' ? 'write_hold_clear' : input.kind === 'no-send' ? 'send_hold_clear' : 'charge_hold_clear';
      const { rows } = await deps.migrator.query<{ gone: boolean }>(`SELECT engine.${fn}($1, $2, $3) AS gone`, [holdOf(input.kind), input.evidence, by(context.tenant.principal.id)]);
      if (rows[0] === undefined) throw new ToolError({ code: 'internal', message: 'The hold could not be read back; nothing is known to have changed.' });
      const was = rows[0].gone === true;
      if (!was) return kept(context, { kind: input.kind, on: false as const, was });
      logged(context, input.kind, false, input.evidence);
      return { kind: input.kind, on: false as const, was };
    },
  });

  return [list, put, clear];
}
