// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect as vexpect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect as expect } from './attack-acceptance.ts';
import { buy, carrierAccountOf, eventBody, fresh, signed } from './attack-phone.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const ADMIN = 'Acme Admin';

async function agreeing(): Promise<{ id: string; phone: string }> {
  const phone = fresh();
  const id = ok<{ id: string }>(await rest(h, ADMIN).call('contacts.create', { firstName: 'Dora', phone }), 'adding Dora').id;
  ok(
    await rest(h, ADMIN).call('consent.record', { contactId: id, destination: { phone }, channel: 'call', purpose: 'marketing', source: 'attack', wording: 'Yes, you may leave me recorded messages.' }),
    'recording consent to prerecorded calls',
  );
  return { id, phone };
}

async function dropResult(contactId: string): Promise<string | null> {
  const { rows } = await h.pools.admin.query<{ result: string | null }>("SELECT call->>'result' AS result FROM messages WHERE contact_id = $1 AND call IS NOT NULL ORDER BY at DESC LIMIT 1", [contactId]);
  return rows[0]?.result ?? null;
}

describe("a voicemail drop step and the carrier's report", () => {
  it('regression: a late drop-failed report after drop-delivered rewrites the drop as failed: a settled drop outcome is not kept', async () => {
    const dora = await agreeing();
    const recording = ok<{ id: string }>(await rest(h, ADMIN).call('voicemail-drops.recordings.create', { name: `Reminder ${fresh()}`, script: 'This is Acme with a reminder.' }), 'recording the drop');
    const e = await attackCheck<{ workflowId: string; dropStepId: string; afterStepId: string; status: string }>('voicemail-drop.ts', 'a drop step done', {
      h,
      expect,
      given: { contactId: dora.id, recordingId: recording.id },
    });
    const callId = h.fakes.voice.calls.filter((c) => c.drop && c.to === dora.phone).at(-1)?.id ?? '';
    vexpect(callId, "the carrier's drop").not.toBe('');
    const resultBefore = await dropResult(dora.id);

    const acme = await carrierAccountOf(h, 'Acme');
    const failed = eventBody('call', { carrierCallId: callId, event: 'drop-failed', reason: 'Mailbox full' });
    const late = [await signed(h, acme, failed), await signed(h, acme, failed)];
    await buy(h, 'Birch');
    const birch = await carrierAccountOf(h, 'Birch');
    const fromBirch = await signed(h, birch, eventBody('call', { carrierCallId: callId, event: 'drop-failed', reason: 'Birch says no' }));
    await buy(h, 'Juniper', fresh(), 'Owner of Juniper');
    const juniper = await carrierAccountOf(h, 'Juniper');
    const fromJuniper = await signed(h, juniper, eventBody('call', { carrierCallId: callId, event: 'drop-failed', reason: 'Juniper says no' }));
    await h.engine?.settle();

    const { rows: runs } = await h.pools.admin.query<{ status: string; log: { stepId: string; outcome: string }[] }>(
      'SELECT status, log FROM workflow_enrollments WHERE workflow_id = $1 AND record_id = $2 AND deleted_at IS NULL AND NOT test ORDER BY started_at LIMIT 1',
      [e.workflowId, dora.id],
    );
    const log = runs[0]?.log ?? [];
    const posted = [...late, fromBirch, fromJuniper].map((p) => `${p.status} ${p.data?.applied === undefined ? (p.error?.code ?? '') : `applied ${String(p.data.applied)}`}`);
    vexpect(
      { result: await dropResult(dora.id), dropLogged: log.filter((l) => l.stepId === e.dropStepId).map((l) => l.outcome), nextRan: log.filter((l) => l.stepId === e.afterStepId).length, status: runs[0]?.status },
      `after the late, repeated and foreign reports (answered ${JSON.stringify(posted)})`,
    ).toEqual({ result: resultBefore, dropLogged: ['done'], nextRan: 1, status: e.status });
  });
});
