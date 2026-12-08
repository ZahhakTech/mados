// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isRecordVisible, ROLE_ACTIONS, type AnyTool } from '@mados/tools';
import { newId } from '@mados/shared';
import fc from 'fast-check';
import type { Harness } from '../boot.ts';
import type { Driver, Outcome } from '../drivers.ts';
import { examplesOf, inputArbitrary, knownRecords, referenceFields, referenceListFields, requiredInputFields } from './arbitrary.ts';
import { arrange, giveRole, property, restoreRole, withReferences, type CheckContext } from './checks.ts';
import { fieldsFor, groupMakers, planTool, recordReader, type ToolPlan } from './plan.ts';
import { CheckFailure, describe, mustEqual, normalise, operatorsOwn, type Probe } from './probe.ts';

type Input = Record<string, unknown>;

const VIEWER = 'Kim';
const PLACE = 'Acme';
const FILLERS = 2;
const TRIES = 4;

export const showsRecords = (tool: AnyTool): boolean =>
  tool.principals.includes('user') &&
  tool.nestedIn === undefined &&
  tool.scope !== 'account' &&
  !operatorsOwn(tool) &&
  (tool.actionClass === 'read' || referenceFields(tool).length + referenceListFields(tool).length > 0);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function idsIn(value: unknown): Set<string> {
  const out = new Set<string>();
  for (const match of JSON.stringify(value ?? null).matchAll(UUID)) out.add(match[0].toLowerCase());
  return out;
}

const roles = new WeakMap<Harness, Promise<string>>();

function assignedOnly(h: Harness): Promise<string> {
  let made = roles.get(h);
  if (!made) {
    made = (async () => {
      const modules = [...new Set(h.registry.tools.map((tool) => tool.permission.module))].sort();
      const owner = await h.tenant('Owner of Harbor', PLACE);
      const role = await h.roles.create(owner, {
        name: `Assigned only, every right ${newId().slice(-12)}`,
        rights: Object.fromEntries(modules.map((module) => [module, [...ROLE_ACTIONS]])),
        onlyAssigned: true,
      });
      if (role.id === null) throw new CheckFailure('a custom Role came back without an id');
      return role.id;
    })();
    roles.set(h, made);
  }
  return made;
}

interface Hidden {
  id: string;
  kind: string;
}

async function unseen(h: Harness, ids: Iterable<string>, kind: string | null, reader: { tool: AnyTool; as: Driver } | null): Promise<Hidden[]> {
  const asked = [...ids];
  if (asked.length === 0) return [];
  const viewerId = h.world.user(VIEWER).id;
  const { rows } = await h.pools.admin.query<{ id: string; kind: string; owner_id: string | null; followers: string[] }>(
    `SELECT r.id::text, r.kind, s.owner_id::text,
            coalesce(array_agg(f.user_id::text) FILTER (WHERE f.user_id IS NOT NULL), '{}') AS followers
       FROM records r
       LEFT JOIN record_state s ON s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id
       LEFT JOIN record_followers f ON f.sub_account_id = r.sub_account_id AND f.account_id = r.account_id AND f.record_id = r.id
      WHERE r.sub_account_id = $1 AND r.id = ANY($2::uuid[]) AND r.deleted_at IS NULL AND ($3::text IS NULL OR r.kind = $3)
      GROUP BY r.id, r.kind, s.owner_id`,
    [h.world.subAccount(PLACE).id, asked, kind],
  );
  const out: Hidden[] = [];
  for (const row of rows) {
    const assignment = { id: row.id, ownerIds: row.owner_id === null ? [] : [row.owner_id], followerIds: row.followers };
    if (isRecordVisible({ viewerId, onlyAssigned: true, hiddenFields: [] }, assignment)) continue;
    if (reader && (await reader.as.call(reader.tool.name, { id: row.id })).ok) continue;
    out.push({ id: row.id, kind: row.kind });
  }
  return out;
}

async function liveRecords(h: Harness): Promise<Set<string>> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM records WHERE sub_account_id = $1 AND deleted_at IS NULL', [h.world.subAccount(PLACE).id]);
  return new Set(rows.map((row) => row.id.toLowerCase()));
}

async function producedKind(h: Harness): Promise<string | null> {
  const [first] = knownRecords;
  if (first === undefined) return null;
  const { rows } = await h.pools.admin.query<{ kind: string }>('SELECT kind FROM records WHERE id = $1', [first]);
  return rows[0]?.kind ?? null;
}

async function fillGroup(probe: Probe, plan: ToolPlan): Promise<void> {
  for (const write of groupMakers(probe.catalog, plan.tool).slice(0, FILLERS)) {
    const made = planTool(probe.catalog, write);
    if (made.place !== plan.place) continue;
    const inputs: (() => Promise<Input>)[] = [
      ...fc.sample(inputArbitrary(write), TRIES).map((raw) => () => Promise.resolve(raw)),
      ...examplesOf(write).map((example) => () => probe.example(made, example)),
    ];
    for (const next of inputs) {
      try {
        const raw = await next();
        const object = await arrange(probe, made, [], raw);
        if ((await probe.owner(made).driver('rest').call(write.name, withReferences(raw, made, object))).ok) break;
      } catch (error) {
        if (error instanceof CheckFailure) break;
        throw error;
      }
    }
  }
}

function asMissing(outcome: Outcome): unknown {
  const text = JSON.stringify(outcome.ok ? { ok: true, data: outcome.data } : { ok: false, code: outcome.error.code, message: outcome.error.message });
  return normalise(JSON.parse(text.replace(UUID, '<id>')));
}

function readerOf(plan: ToolPlan, object: Input | null): { tool: AnyTool; input: Input } | null {
  const reader = plan.observer.reader;
  if (!reader || reader.tool === plan.tool || object === null || requiredInputFields(reader.tool).length === 0) return null;
  if (!fieldsFor(requiredInputFields(reader.tool), object)) return null;
  return { tool: reader.tool, input: Object.fromEntries(Object.entries(reader.input).flatMap(([to, from]) => (from in object ? [[to, object[from]]] : []))) };
}

const named = (records: readonly Hidden[]) => records.map((record) => `${record.kind} ${record.id}`).join(', ');

export async function recordVisibility(ctx: CheckContext): Promise<void> {
  const { h, probe, plan } = ctx;
  const { tool } = plan;
  const role = await assignedOnly(h);
  const viewer = h.as(VIEWER, { subAccount: PLACE }).driver('rest');
  const kind = await producedKind(h);
  const readerTool = recordReader(probe.catalog);
  const reader = readerTool && kind !== null ? { tool: readerTool, as: viewer } : null;
  const read = tool.actionClass === 'read';
  const who = `${VIEWER}, whose Role shows only the Records assigned to her,`;
  if (plan.references.length + plan.referenceLists.length === 0) await fillGroup(probe, plan);
  const run = async (raw: Input) => {
    let object: Input | null;
    try {
      object = await arrange(probe, plan, [], raw);
    } catch (error) {
      if (error instanceof CheckFailure) return;
      throw error;
    }
    const input = withReferences(raw, plan, object);
    const before = read ? null : await liveRecords(h);
    const sent = idsIn(input);
    const reads = readerOf(plan, object);
    const ownerReads = reads !== null && (await probe.owner(plan).driver('rest').call(reads.tool.name, reads.input)).ok;
    await giveRole(h, PLACE, VIEWER, { roleId: role });
    try {
      const herRead = reads !== null && ownerReads ? await viewer.call(reads.tool.name, reads.input) : null;
      const outcome = await viewer.call(tool.name, input);
      if (reads !== null && herRead !== null && !herRead.ok && herRead.error.code === 'not_found' && outcome.ok) {
        throw new CheckFailure(
          `${tool.name} answered ${who} about an object ${reads.tool.name} does not show her (not found for her, shown to Owner of Harbor): a tool of the group must hide what its reader hides\n  input:  ${describe(input)}\n  answer: ${describe(outcome.data)}`,
        );
      }
      if (outcome.ok) {
        const answered = [...idsIn(outcome.data)].filter((id) => !sent.has(id) && (before === null || before.has(id)));
        const shown = await unseen(h, answered, kind, reader);
        if (shown.length > 0) {
          throw new CheckFailure(`${tool.name} answered ${who} a Record she does not see: ${named(shown)}\n  input:  ${describe(input)}\n  answer: ${describe(outcome.data)}`);
        }
      }
      if (!read) return;
      const hiddenSent = await unseen(h, sent, kind, reader);
      if (hiddenSent.length === 0) return;
      const swapped = new Map(hiddenSent.map((record) => [record.id, newId()]));
      const fresh = JSON.parse(JSON.stringify(input).replace(UUID, (id) => swapped.get(id.toLowerCase()) ?? id)) as Input;
      const missing = await viewer.call(tool.name, fresh);
      mustEqual(
        asMissing(outcome),
        asMissing(missing),
        `${tool.name} was sent by ${who} a Record she does not see (${named(hiddenSent)}): it must answer exactly as for one that does not exist`,
      );
    } finally {
      await restoreRole(h, PLACE, VIEWER);
    }
  };
  await property(ctx, inputArbitrary(tool), run);
  for (const example of examplesOf(tool)) await run(await probe.example(plan, example));
}
