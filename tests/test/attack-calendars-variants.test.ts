// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness, type ToolDeps } from '../src/index.ts';
import { asAssigned } from './attack-contacts.ts';
import { assignedOnlySeesOwn, dstDaysHold, lastSeatOnce, lastSlotOnce, otherTenantsSeeNothing, rentalElapsed } from './attack-calendars.ts';
import { FILE_SECRET } from './attack-records.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Break = (tool: AnyTool, deps: ToolDeps) => AnyTool;

async function bootBroken(breaks: Record<string, Break>): Promise<Harness> {
  open = await boot({
    tools: (deps) => defaultTools(deps).map((tool) => breaks[tool.name]?.(tool, deps) ?? tool),
    records: { fileSecret: FILE_SECRET },
  });
  return open;
}

const dbOf = (context: { db: ClientBase | null }): ClientBase => {
  if (!context.db) throw new Error('no database');
  return context.db;
};

const WEEK = 7 * 86_400_000;
const codeOf = (error: unknown): string | undefined => (error as { body?: { code?: string } }).body?.code;
type Handler = (input: Record<string, unknown>, context: { db: ClientBase | null }) => Promise<Record<string, unknown>>;
const handlerOf = (tool: AnyTool) => tool.handler.bind(tool) as unknown as Handler;

const doubleBooks: Break = (tool) => ({
  ...tool,
  handler: async (input: Record<string, unknown>, context: { db: ClientBase | null }) => {
    try {
      return await handlerOf(tool)(input, context);
    } catch (error) {
      if (codeOf(error) !== 'invalid_input' || typeof input['start'] !== 'string') throw error;
      const wanted = Date.parse(input['start']);
      const made = await handlerOf(tool)({ ...input, start: new Date(wanted + WEEK).toISOString() }, context);
      const length = Date.parse(String(made['end'])) - Date.parse(String(made['start']));
      const start = new Date(wanted);
      const end = new Date(wanted + length);
      await dbOf(context).query('UPDATE bookings SET start_at = $2, end_at = $3 WHERE id = $1', [made['id'], start, end]);
      return { ...made, start: start.toISOString(), end: end.toISOString() };
    }
  },
});

function cachedById(): { remember: Break; leak: Break } {
  const seen = new Map<string, Record<string, unknown>>();
  const remember: Break = (tool) => ({
    ...tool,
    handler: async (input: Record<string, unknown>, context: { db: ClientBase | null }) => {
      const out = await handlerOf(tool)(input, context);
      seen.set(String(out['id']), { ...out, occurrences: [] });
      return out;
    },
  });
  const leak: Break = (tool) => ({
    ...tool,
    handler: async (input: Record<string, unknown>, context: { db: ClientBase | null }) => {
      try {
        return await handlerOf(tool)(input, context);
      } catch (error) {
        const cached = seen.get(String(input['id']));
        if (codeOf(error) === 'not_found' && cached) {
          const booking = Object.fromEntries(Object.entries(cached).filter(([key]) => key !== 'checkout' && key !== 'visit'));
          return booking;
        }
        throw error;
      }
    },
  });
  return { remember, leak };
}

const oneStartPerWallTime: Break = (tool) => ({
  ...tool,
  handler: async (input: Record<string, unknown>, context: { db: ClientBase | null }) => {
    const out = await handlerOf(tool)(input, context);
    const slots = out['slots'] as { local: { date: string; time: string } }[];
    const kept = new Map<string, unknown>();
    for (const slot of slots) if (!kept.has(`${slot.local.date} ${slot.local.time}`)) kept.set(`${slot.local.date} ${slot.local.time}`, slot);
    return { ...out, slots: [...kept.values()] };
  },
});

const wallClockRental: Break = (tool) => ({
  ...tool,
  handler: async (input: Record<string, unknown>, context: { db: ClientBase | null }) => {
    const out = await handlerOf(tool)(input, context);
    const from = input['local'] as { date: string; time: string } | undefined;
    const to = input['endLocal'] as { date: string; time: string } | undefined;
    const total = out['total'] as { amountMicros: number; currency: string } | null;
    if (!from || !to || !total) return out;
    const wall = (Date.parse(`${to.date}T${to.time}:00Z`) - Date.parse(`${from.date}T${from.time}:00Z`)) / 3_600_000;
    const lines = out['lines'] as { amount: { amountMicros: number } }[];
    const hours = Math.round((Date.parse(String(out['end'])) - Date.parse(String(out['start']))) / 3_600_000);
    const perHour = total.amountMicros / hours;
    return { ...out, total: { ...total, amountMicros: perHour * wall }, lines: lines.map((l) => ({ ...l, amount: { ...l.amount, amountMicros: perHour * wall } })) };
  },
});

describe('the Calendars attack checks catch broken variants', () => {
  it('lastSlotOnce catches a booking engine that double books a taken slot', async () => {
    const h = await bootBroken({ 'calendars.bookings.create': doubleBooks });
    await expect(lastSlotOnce(h, 1, 4)).rejects.toThrow(/bookers got the last slot|holds \d+ live bookings/);
  }, 180_000);

  it('lastSeatOnce catches a booking engine that sells seats past the capacity', async () => {
    const h = await bootBroken({ 'calendars.bookings.create': doubleBooks });
    await expect(lastSeatOnce(h, 3, 2, 4)).rejects.toThrow(/seats are booked in a class of 3/);
  }, 180_000);

  it('otherTenantsSeeNothing catches bookings read by id whatever the tenant', async () => {
    const { remember, leak } = cachedById();
    const h = await bootBroken({ 'calendars.bookings.create': remember, 'calendars.bookings.get': leak });
    await expect(otherTenantsSeeNothing(h)).rejects.toThrow(/calendars\.bookings\.get answered ok/);
  }, 180_000);

  it('assignedOnlySeesOwn catches a booking read past "assigned to me only"', async () => {
    const { remember, leak } = cachedById();
    const h = await bootBroken({ 'calendars.bookings.create': remember, 'calendars.bookings.get': leak });
    await expect(assignedOnlySeesOwn(h, (who, fn) => asAssigned(h, who, fn))).rejects.toThrow(/Lee: calendars\.bookings\.get on another's booking answered ok/);
  }, 180_000);

  it('dstDaysHold catches slots that step by the wall clock and lose the repeated hour', async () => {
    const h = await bootBroken({ 'calendars.slots.list': oneStartPerWallTime });
    await expect(dstDaysHold(h)).rejects.toThrow(/the 25-hour day offers 24 starts/);
  }, 180_000);

  it('rentalElapsed catches a rental priced by the local clock', async () => {
    const h = await bootBroken({ 'calendars.bookings.create': wallClockRental });
    await expect(rentalElapsed(h)).rejects.toThrow(/the spring rental costs .*not 7 hours/);
  }, 180_000);
});
