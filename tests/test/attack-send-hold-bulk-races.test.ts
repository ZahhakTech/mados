// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { holdJob, holdWrite } from '../src/hold.ts';
import type { Harness, Outcome } from '../src/index.ts';
import { LONG, TAG, bootSendHold, code, deadlockWindow, inFlight, lockWaits, merge, newTally, offsets, ok, pause, patient, rest, said, type Patient } from './attack-send-hold.ts';

const tally = newTally();
let h: Harness;
beforeAll(async () => {
  h = await bootSendHold();
}, 10 * 60_000);
afterAll(async () => {
  console.log(`SEND-HOLD-BULK ${JSON.stringify(tally)}`);
  await h?.close();
});

const STARTER = 'Sam';

interface Job {
  id: string;
  status: string;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  results?: { recordId: string; outcome: string; reason: string | null }[];
}

let sends = 0;
async function two(): Promise<{ lo: Patient; hi: Patient }> {
  const [a, b] = [await patient(h), await patient(h)];
  return a.id < b.id ? { lo: a, hi: b } : { lo: b, hi: a };
}

async function heldSend(to: readonly Patient[]): Promise<{ job: Job; order: string[]; go: () => Promise<void> }> {
  const queued = await holdJob(h, 'records.bulk', h.world.subAccount('Acme').id);
  const mark = `spring-${TAG}-${++sends}`;
  let job: Job;
  try {
    job = ok<Job>(
      await rest(h, STARTER).call('records.bulk.start', { kind: 'contact', selection: { ids: to.map((p) => p.id) }, action: { type: 'send', channel: 'email', subject: `Spring check-ups (${mark})`, body: `Book your spring check-up this week (${mark}).` } }),
      'Sam starting the bulk email',
    );
  } catch (error) {
    await queued.release();
    throw error;
  }
  const order = (await h.pools.admin.query<{ record_id: string }>('SELECT record_id FROM bulk_job_items WHERE job_id = $1 ORDER BY position', [job.id])).rows.map((r) => r.record_id);
  return { job, order, go: () => queued.release() };
}

async function finished(id: string): Promise<Job> {
  const until = Date.now() + 90_000;
  for (;;) {
    const job = ok<Job>(await rest(h, STARTER).call('records.bulk.get', { id, results: true }), 'reading the bulk job');
    if (job.status === 'finished' || job.status === 'cancelled') return job;
    if (Date.now() > until) throw new Error(`the bulk job ${id} did not finish: ${JSON.stringify(job).slice(0, 400)}`);
    await pause(100);
  }
}

async function messagesOf(jobId: string): Promise<{ contactId: string; to: string }[]> {
  return (await h.pools.admin.query<{ contact_id: string; to: string }>("SELECT contact_id, array_to_string(to_addresses, ',') AS to FROM messages WHERE bulk_job_id = $1 ORDER BY to_addresses", [jobId])).rows.map((r) => ({
    contactId: r.contact_id,
    to: r.to,
  }));
}

async function shapeOf(job: Job, keep: Patient, gone: Patient) {
  const sent = await messagesOf(job.id);
  const outcome = (p: Patient) => job.results?.find((r) => r.recordId === p.id)?.outcome ?? 'none';
  return {
    status: job.status,
    failed: job.failed,
    kept: outcome(keep),
    merged: outcome(gone),
    to: sent.map((m) => (m.to === keep.email ? 'kept' : m.to === gone.email ? 'merged' : m.to)).sort(),
    on: [...new Set(sent.map((m) => (m.contactId === keep.id ? 'kept' : m.contactId === gone.id ? 'merged away' : m.contactId)))],
  };
}

const SENT_BEFORE = { status: 'finished', failed: 0, kept: 'done', merged: 'done', to: ['kept', 'merged'], on: ['kept'] };
const MERGED_BEFORE = { status: 'finished', failed: 0, kept: 'done', merged: 'skipped', to: ['kept'], on: ['kept'] };

describe('4. a Records bulk send to two patients against a merge of one into the other, each way round', () => {
  it('with no race, in either order: the send then the merge sends to both and the merge moves the message; the merge then the send skips the merged-away patient (the shapes every round reads against)', async () => {
    const out: Record<string, unknown> = {};
    {
      const { lo, hi } = await two();
      const { job, go } = await heldSend([lo, hi]);
      await go();
      const done = await finished(job.id);
      ok(await merge(h, lo.id, hi.id)(), 'then the merge');
      out['send first'] = await shapeOf(done, lo, hi);
    }
    {
      const { lo, hi } = await two();
      const { job, go } = await heldSend([lo, hi]);
      ok(await merge(h, hi.id, lo.id)(), 'the merge first');
      await go();
      out['merge first'] = await shapeOf(await finished(job.id), hi, lo);
    }
    expect(out).toEqual({ 'send first': SENT_BEFORE, 'merge first': MERGED_BEFORE });
  }, LONG);

  it('driven: the lane parked at its first message, the merge (later into earlier, then earlier into later) sent and seen waiting, the lane let go: both apply; each patient gets one message, kept on the kept Contact; no deadlock broken', async () => {
    const closed = await deadlockWindow(h);
    const out: Record<string, unknown> = {};
    for (const way of ['later into earlier', 'earlier into later'] as const) {
      const { lo, hi } = await two();
      const [keep, gone] = way === 'later into earlier' ? [lo, hi] : [hi, lo];
      const { job, order, go } = await heldSend([lo, hi]);
      const parkedAt = await holdWrite(h, 'messages', { bulk_job_id: job.id });
      let merging: ReturnType<typeof inFlight> | undefined;
      let waited = false;
      try {
        await go();
        await parkedAt.reached("the lane's first message");
        const base = await lockWaits(h);
        merging = inFlight(merge(h, keep.id, gone.id)());
        const until = Date.now() + 10_000;
        while (!merging.answered() && Date.now() < until) {
          if ((await lockWaits(h)) > base) {
            waited = !merging.answered();
            break;
          }
          await pause(20);
        }
      } finally {
        await parkedAt.release();
      }
      const merged = merging === undefined ? 'not sent' : code(await merging.call);
      tally.calls += 2;
      out[way] = { laneOrder: order[0] === hi.id ? 'later id first' : 'earlier id first', waited, merged, shape: await shapeOf(await finished(job.id), keep, gone) };
    }
    const done = { laneOrder: 'later id first', waited: true, merged: 'ok', shape: SENT_BEFORE };
    expect({ ...out, deadlocks: await closed() }).toEqual({ 'later into earlier': done, 'earlier into later': done, deadlocks: 0 });
  }, LONG);

  it('fired at once (the runner let go and the merge sent a few milliseconds apart), over rounds and each way round: the merge applies; the send ends as with no race in one order or the other, never a message twice nor one left on the merged-away patient; no deadlock broken', async () => {
    const closed = await deadlockWindow(h);
    const seen: string[] = [];
    for (let round = 0; round < 6; round++) {
      const { lo, hi } = await two();
      const [keep, gone] = round % 2 === 0 ? [lo, hi] : [hi, lo];
      const { job, go } = await heldSend([lo, hi]);
      const [a = 0, b = 0] = offsets(round);
      const [merged] = await Promise.all<[Promise<Outcome>, Promise<void>]>([pause(a).then(merge(h, keep.id, gone.id)), pause(b).then(go)]);
      tally.calls += 2;
      const shape = await shapeOf(await finished(job.id), keep, gone);
      const as = JSON.stringify(shape) === JSON.stringify(SENT_BEFORE) ? 'sent first' : JSON.stringify(shape) === JSON.stringify(MERGED_BEFORE) ? 'merged first' : JSON.stringify(shape);
      seen.push(as);
      expect({ round, merged: code(merged), shape: as === 'sent first' || as === 'merged first' ? 'as with no race' : as }, said(merged)).toEqual({ round, merged: 'ok', shape: 'as with no race' });
    }
    tally.natural['bulk send fired with a merge'] = JSON.stringify(seen);
    expect({ deadlocks: await closed() }).toEqual({ deadlocks: 0 });
  }, LONG);
});
