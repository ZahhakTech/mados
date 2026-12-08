// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { enrolEvents } from '@mados/engine';
import type { BusinessEvent } from '@mados/outbox';
import { newId } from '@mados/shared';
import pg from 'pg';
import { contactId, type SeedPlan } from './engine.ts';

const num = (key: string, fallback: number): number => Number(process.env[key] ?? fallback);
const RATE = num('LOAD_RATE', 60);
const DURATION = num('LOAD_DURATION', 60);
const TRIGGER = process.env['LOAD_TRIGGER'] ?? 'load.lead';
const EVENTS = process.env['LOAD_EVENTS_FILE'] ?? 'events.txt';
const BROADCAST = num('LOAD_BROADCAST', 0);
const BROADCAST_AT = num('LOAD_BROADCAST_AT', -1);
const plan = JSON.parse(readFileSync(process.env['LOAD_PLAN_FILE'] ?? 'plan.json', 'utf8')) as SeedPlan;
const log = (entry: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ t: Date.now(), ...entry })}\n`);

const system = new pg.Pool({ connectionString: process.env['LOAD_MIGRATOR_URL'], max: 4, statement_timeout: 30_000 });
system.on('error', (e) => log({ ev: 'pool_error', msg: e.message }));

const cumulative: number[] = [];
let sum = 0;
for (let i = 0; i < plan.subs.length; i++) cumulative.push((sum += 1 / (i + 1)));
function pickSub(): number {
  const r = Math.random() * sum;
  let lo = 0;
  let hi = cumulative.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((cumulative[mid] ?? 0) < r) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function event(sub: number, type: string, contact: string): BusinessEvent {
  const s = plan.subs[sub];
  if (!s) throw new Error(`no Sub-account ${sub}`);
  return {
    kind: 'business',
    eventId: newId(),
    accountId: s.accountId,
    subAccountId: s.id,
    orderingKey: s.id,
    activityId: null,
    createdAt: new Date(),
    type,
    schemaVersion: 1,
    recordKind: 'contact',
    recordId: contact,
    data: {},
  };
}

let enrolled = 0;
let failures = 0;
async function deliver(batch: BusinessEvent[]): Promise<boolean> {
  try {
    enrolled += await enrolEvents(system, batch);
    return true;
  } catch (error) {
    failures++;
    if (failures % 20 === 1) log({ ev: 'deliver_failed', msg: (error as Error).message });
    return false;
  }
}

writeFileSync(EVENTS, '');
const all: BusinessEvent[] = [];
let unacked: BusinessEvent[] = [];
const start = Date.now();
let tick = 0;
let broadcastDone = BROADCAST <= 0 || BROADCAST_AT < 0;
const perTick = RATE / 10;
let carry = 0;
while (Date.now() - start < DURATION * 1000) {
  tick++;
  const batch: BusinessEvent[] = [];
  carry += perTick;
  const count = Math.floor(carry);
  carry -= count;
  for (let i = 0; i < count; i++) {
    const sub = pickSub();
    const e = event(sub, TRIGGER, contactId(sub, Math.floor(Math.random() * plan.contactsPerSub)));
    all.push(e);
    batch.push(e);
  }
  if (batch.length) appendFileSync(EVENTS, `${batch.map((e) => `${e.eventId},${e.recordId ?? ''}`).join('\n')}\n`);
  for (let i = 0; i < Math.ceil(count * 0.02); i++) {
    const dup = all[Math.floor(Math.random() * all.length)];
    if (dup) batch.push(dup);
  }
  const retry = unacked;
  unacked = [];
  if (!(await deliver([...retry, ...batch]))) unacked = [...retry, ...batch];
  if (!broadcastDone && Date.now() - start >= BROADCAST_AT * 1000) {
    broadcastDone = true;
    const t0 = Date.now();
    const events = Array.from({ length: BROADCAST }, (_, i) => event(0, 'load.broadcast', contactId(0, i)));
    for (let i = 0; i < events.length; i += 5_000) {
      while (!(await deliver(events.slice(i, i + 5_000)))) await sleep(500);
    }
    log({ ev: 'broadcast', contacts: BROADCAST, ms: Date.now() - t0 });
  }
  if (tick % 50 === 0) log({ ev: 'loadgen', generated: all.length, enrolled, unacked: unacked.length, failures });
  const wait = start + tick * 100 - Date.now();
  if (wait > 0) await sleep(wait);
}
while (unacked.length) {
  const retry = unacked;
  unacked = [];
  if (!(await deliver(retry))) {
    unacked = retry;
    await sleep(500);
  }
}
const enrolledBefore = enrolled;
for (let i = 0; i < all.length; i += 500) {
  while (!(await deliver(all.slice(i, i + 500)))) await sleep(500);
}
log({ ev: 'loadgen_done', generated: all.length, enrolled: enrolledBefore, enrolledOnRedelivery: enrolled - enrolledBefore, failures, seconds: (Date.now() - start) / 1000 });
await system.end();
