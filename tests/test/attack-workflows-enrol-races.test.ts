// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { uuidv7 } from '@mados/tools';
import { describe, expect, it } from 'vitest';
import { type Outcome } from '../src/index.ts';
import { code, ok, tagNamesOf } from './attack-records.ts';
import { key, said } from './attack-workflows.ts';
import {
  burst,
  byHand,
  call,
  deadlocks,
  deadlocksSince,
  engineDoes,
  enrol,
  enrollmentsOn,
  goes,
  type Gone,
  GONE,
  h,
  holding,
  internals,
  LONG,
  MINUTE,
  offsets,
  opportunity,
  outcomesAt,
  owner,
  pause,
  person,
  preview,
  queuedOn,
  read,
  rested,
  resting,
  ROUNDS,
  type Send,
  settled,
  TAG,
  tally,
  thenRests,
  totals,
  waitingAtFirst,
  workflow,
} from './attack-workflows-enrol-races.ts';

let firms = 0;
async function company(): Promise<string> {
  return ok<{ id: string }>(await owner().call('companies.create', { name: `Harbourside Logistics ${TAG}-${++firms}` }), 'adding a Company').id;
}

async function onTag(tag: string): Promise<string> {
  const first = resting(30);
  return workflow([first], [{ id: key('t'), kind: 'tag.added', options: { tag }, filter: null, start: first.id }]);
}

function counted(shapes: readonly (readonly string[])[]): { enrolled: number; active: number } {
  const all = shapes.flat();
  return { enrolled: all.length, active: all.filter((s) => s.endsWith(':active')).length };
}

function leftBy(gone: Gone, enrolled: boolean): string[] {
  if (!enrolled) return [];
  return gone === 'merged' ? ['kept:active'] : gone === 'trashed' ? ['gone:active'] : ['gone:ended/Contact erased'];
}

describe('workflows.enrol as the Contact it enrols is merged away, moved to the trash or erased, or another is merged into it', () => {
  it('one after the other, as the raced rounds are held to', async () => {
    const workflowId = await byHand();
    const seen: Record<string, unknown> = {};
    for (const gone of GONE) {
      const who = await person();
      const keep = await person();
      const names = { [who]: 'gone', [keep]: 'kept' };
      const go = await goes(gone, who, keep);
      const enrolled = await enrol(workflowId, [who])();
      const went = await go();
      await settled();
      seen[`enrolled, then ${gone}`] = [code(enrolled), code(went), await enrollmentsOn(workflowId, names)];
      expect({ gone, enrolled: code(enrolled), went: code(went), after: await enrollmentsOn(workflowId, names) }).toEqual({ gone, enrolled: 'ok', went: 'ok', after: leftBy(gone, true) });

      const who2 = await person();
      const keep2 = await person();
      const names2 = { [who2]: 'gone', [keep2]: 'kept' };
      const went2 = await (await goes(gone, who2, keep2))();
      const enrolled2 = await enrol(workflowId, [who2])();
      seen[`${gone}, then enrolled`] = [code(went2), code(enrolled2), await enrollmentsOn(workflowId, names2)];
      expect({ gone, went: code(went2), enrolled: code(enrolled2), after: await enrollmentsOn(workflowId, names2) }).toEqual({ gone, went: 'ok', enrolled: 'not_found', after: leftBy(gone, false) });
    }
    {
      const mine = await person();
      const other = await person();
      const names = { [mine]: 'enrolled', [other]: 'merged' };
      ok(await enrol(workflowId, [other])(), 'enrolling the other');
      const previewId = await preview(mine, other);
      const enrolled = await enrol(workflowId, [mine])();
      const merged = await owner().call('contacts.merge.apply', { previewId });
      seen['enrolled, then the other merged into it'] = [code(enrolled), code(merged), await enrollmentsOn(workflowId, names)];
      expect({ enrolled: code(enrolled), merged: code(merged), after: await enrollmentsOn(workflowId, names) }).toEqual({ enrolled: 'ok', merged: 'ok', after: ['enrolled:active', 'merged:ended/merged'] });

      const mine2 = await person();
      const other2 = await person();
      const names2 = { [mine2]: 'enrolled', [other2]: 'merged' };
      ok(await enrol(workflowId, [other2])(), 'enrolling the other');
      const merged2 = await owner().call('contacts.merge.apply', { previewId: await preview(mine2, other2) });
      const enrolled2 = await enrol(workflowId, [mine2])();
      seen['the other merged into it, then enrolled'] = [code(merged2), said(enrolled2).slice(0, 200), await enrollmentsOn(workflowId, names2)];
      expect({ merged: code(merged2), enrolled: code(enrolled2), after: await enrollmentsOn(workflowId, names2) }).toEqual({ merged: 'ok', enrolled: 'ok', after: ['enrolled:active'] });
    }
    {
      const back = await person();
      ok(await owner().call('contacts.delete', { id: back }), 'to the trash');
      const early = await enrol(workflowId, [back])();
      const restored = await owner().call('contacts.restore', { id: back });
      const late = await enrol(workflowId, [back])();
      seen['in the trash: enrolled, restored, enrolled'] = [code(early), code(restored), code(late)];
      expect({ early: code(early), restored: code(restored), late: code(late), after: await enrollmentsOn(workflowId, { [back]: 'back' }) }).toEqual({
        early: 'not_found',
        restored: 'ok',
        late: 'ok',
        after: ['back:active'],
      });
    }
    tally.natural['enrol, one after the other'] = JSON.stringify(seen);
  }, LONG);

  for (const gone of GONE) {
    it(`fired at once against the Contact ${gone}: it goes; the enrolment is refused as not found, or lands as one made just before, once`, async () => {
      const workflowId = await byHand();
      const mark = h.unexpectedErrors.length;
      const before = await deadlocks();
      const seen: string[] = [];
      const shapes: string[][] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const who = await person();
        const keep = await person();
        const [a, b] = offsets(round);
        const [went, enrolled] = await burst(`${gone} against workflows.enrol`, [call(gone, await goes(gone, who, keep), a), call('workflows.enrol', enrol(workflowId, [who]), b)]);
        expect(code(went as Outcome), said(went as Outcome)).toBe('ok');
        expect(['ok', 'not_found'], said(enrolled as Outcome)).toContain(code(enrolled as Outcome));
        seen.push(code(enrolled as Outcome));
        const shape = leftBy(gone, (enrolled as Outcome).ok);
        shapes.push(shape);
        await settled();
        expect({ round, after: await enrollmentsOn(workflowId, { [who]: 'gone', [keep]: 'kept' }) }).toEqual({ round, after: shape });
      }
      tally.natural[`${gone} against workflows.enrol`] = JSON.stringify(seen);
      expect(await totals(workflowId)).toEqual(counted(shapes));
      expect({ deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
    }, LONG);
  }

  it('fired at once with the enrolled Contact kept, as another already enrolled in the workflow is merged into it: one Enrollment going on for the kept Contact, never two, the other ended "merged" or carried', async () => {
    const workflowId = await byHand();
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    const seen: string[][] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const mine = await person();
      const other = await person();
      ok(await enrol(workflowId, [other])(), 'enrolling the other');
      const previewId = await preview(mine, other);
      const [a, b] = offsets(round);
      const [merged, enrolled] = await burst('a merge into the Contact against its enrolment', [
        call('contacts.merge.apply', () => owner().call('contacts.merge.apply', { previewId }), a),
        call('workflows.enrol', enrol(workflowId, [mine]), b),
      ]);
      expect({ round, merged: code(merged as Outcome), enrolled: code(enrolled as Outcome) }, said(enrolled as Outcome)).toEqual({ round, merged: 'ok', enrolled: 'ok' });
      const after = await enrollmentsOn(workflowId, { [mine]: 'enrolled', [other]: 'merged' });
      seen.push(after);
      expect([['enrolled:active'], ['enrolled:active', 'merged:ended/merged']], `round ${round}`).toContainEqual(after);
    }
    tally.natural['a merge into the Contact against its enrolment'] = JSON.stringify(seen);
    expect(await totals(workflowId)).toEqual(counted(seen));
    expect({ deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);

  it('fired at once against the Contact coming back from the trash: enrolled once it is back, or refused as not found', async () => {
    const workflowId = await byHand();
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    const seen: string[] = [];
    const shapes: string[][] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const back = await person();
      ok(await owner().call('contacts.delete', { id: back }), 'to the trash');
      const [a, b] = offsets(round);
      const [restored, enrolled] = await burst('a restore against workflows.enrol', [
        call('contacts.restore', () => owner().call('contacts.restore', { id: back }), a),
        call('workflows.enrol', enrol(workflowId, [back]), b),
      ]);
      expect(code(restored as Outcome), said(restored as Outcome)).toBe('ok');
      expect(['ok', 'not_found']).toContain(code(enrolled as Outcome));
      seen.push(code(enrolled as Outcome));
      const shape = (enrolled as Outcome).ok ? ['back:active'] : [];
      shapes.push(shape);
      expect({ round, after: await enrollmentsOn(workflowId, { [back]: 'back' }) }).toEqual({ round, after: shape });
    }
    tally.natural['a restore against workflows.enrol'] = JSON.stringify(seen);
    expect(await totals(workflowId)).toEqual(counted(shapes));
    expect({ deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);

  it('driven both ways: an enrolment queued behind the Contact going waits and is refused as not found; one queued ahead lands and the merge carries it; the same with the Contact kept and coming back', async () => {
    const workflowId = await byHand();
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    const seen: Record<string, unknown> = {};
    for (const gone of GONE) {
      const who = await person();
      const keep = await person();
      const goneFirst = await queuedOn(who, call(gone, await goes(gone, who, keep)), call('workflows.enrol', enrol(workflowId, [who])));
      seen[`${gone} first`] = [goneFirst.queued, code(goneFirst.first), code(goneFirst.second)];
      expect({ gone, queued: goneFirst.queued, went: code(goneFirst.first), enrolled: code(goneFirst.second), after: await enrollmentsOn(workflowId, { [who]: 'gone', [keep]: 'kept' }) }).toEqual({
        gone,
        queued: true,
        went: 'ok',
        enrolled: 'not_found',
        after: [],
      });

      const who2 = await person();
      const keep2 = await person();
      const enrolFirst = await queuedOn(who2, call('workflows.enrol', enrol(workflowId, [who2])), call(gone, await goes(gone, who2, keep2)));
      await settled();
      seen[`enrol first, ${gone}`] = [enrolFirst.queued, code(enrolFirst.first), code(enrolFirst.second)];
      expect({ gone, queued: enrolFirst.queued, enrolled: code(enrolFirst.first), went: code(enrolFirst.second), after: await enrollmentsOn(workflowId, { [who2]: 'gone', [keep2]: 'kept' }) }).toEqual({
        gone,
        queued: true,
        enrolled: 'ok',
        went: 'ok',
        after: leftBy(gone, true),
      });
    }
    {
      const mine = await person();
      const other = await person();
      ok(await enrol(workflowId, [other])(), 'enrolling the other');
      const previewId = await preview(mine, other);
      const mergeFirst = await queuedOn(mine, call('contacts.merge.apply', () => owner().call('contacts.merge.apply', { previewId })), call('workflows.enrol', enrol(workflowId, [mine])));
      seen['merge into it first'] = [mergeFirst.queued, code(mergeFirst.first), said(mergeFirst.second).slice(0, 160)];
      expect({ queued: mergeFirst.queued, merged: code(mergeFirst.first), enrolled: code(mergeFirst.second), after: await enrollmentsOn(workflowId, { [mine]: 'enrolled', [other]: 'merged' }) }).toEqual({
        queued: true,
        merged: 'ok',
        enrolled: 'ok',
        after: ['enrolled:active'],
      });

      const mine2 = await person();
      const other2 = await person();
      ok(await enrol(workflowId, [other2])(), 'enrolling the other');
      const previewId2 = await preview(mine2, other2);
      const enrolFirst = await queuedOn(mine2, call('workflows.enrol', enrol(workflowId, [mine2])), call('contacts.merge.apply', () => owner().call('contacts.merge.apply', { previewId: previewId2 })));
      seen['enrol first, then merged into'] = [enrolFirst.queued, code(enrolFirst.first), code(enrolFirst.second)];
      expect({ queued: enrolFirst.queued, enrolled: code(enrolFirst.first), merged: code(enrolFirst.second), after: await enrollmentsOn(workflowId, { [mine2]: 'enrolled', [other2]: 'merged' }) }).toEqual({
        queued: true,
        enrolled: 'ok',
        merged: 'ok',
        after: ['enrolled:active', 'merged:ended/merged'],
      });
    }
    {
      const back = await person();
      ok(await owner().call('contacts.delete', { id: back }), 'to the trash');
      const restoreFirst = await queuedOn(back, call('contacts.restore', () => owner().call('contacts.restore', { id: back })), call('workflows.enrol', enrol(workflowId, [back])));
      expect({ queued: restoreFirst.queued, restored: code(restoreFirst.first), enrolled: code(restoreFirst.second), after: await enrollmentsOn(workflowId, { [back]: 'back' }) }).toEqual({
        queued: true,
        restored: 'ok',
        enrolled: 'ok',
        after: ['back:active'],
      });
      const back2 = await person();
      ok(await owner().call('contacts.delete', { id: back2 }), 'to the trash');
      const enrolFirst = await queuedOn(back2, call('workflows.enrol', enrol(workflowId, [back2])), call('contacts.restore', () => owner().call('contacts.restore', { id: back2 })));
      expect({ queued: enrolFirst.queued, enrolled: code(enrolFirst.first), restored: code(enrolFirst.second), after: await enrollmentsOn(workflowId, { [back2]: 'back' }) }).toEqual({
        queued: true,
        enrolled: 'not_found',
        restored: 'ok',
        after: [],
      });
    }
    tally.natural['enrol driven both ways'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);

  it("an enrolment waiting for a Contact that is being merged away holds no workflow's row: another enrolment in the same workflow answers meanwhile", async () => {
    const workflowId = await byHand();
    const who = await person();
    const keep = await person();
    const bystander = await person();
    const previewId = await preview(keep, who);
    const sent = await holding(who, async (behind) => {
      const merging = owner().call('contacts.merge.apply', { previewId });
      const mergeWaits = await behind(1);
      const waiting = enrol(workflowId, [who])();
      const queued = mergeWaits && (await behind(2));
      const meanwhile = await Promise.race([enrol(workflowId, [bystander])(), pause(8000).then(() => 'still waiting after 8 s' as const)]);
      return { merging, waiting, queued, meanwhile };
    });
    const merged = await sent.merging;
    const enrolled = await sent.waiting;
    const { queued, meanwhile } = sent;
    expect({
      queued,
      meanwhile: typeof meanwhile === 'string' ? meanwhile : code(meanwhile),
      merged: code(merged),
      enrolled: code(enrolled),
      after: await enrollmentsOn(workflowId, { [who]: 'gone', [keep]: 'kept', [bystander]: 'bystander' }),
    }).toEqual({ queued: true, meanwhile: 'ok', merged: 'ok', enrolled: 'not_found', after: ['bystander:active'] });
  }, LONG);

  it('sent again under the same operation id: sent while the first waits behind the Contact, and once a merge carried what it made, it answers as the first did and writes nothing more; fired at once, and with a reply lost, it lands once', async () => {
    const workflowId = await byHand();
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    const seen: Record<string, unknown> = {};
    {
      const who = await person();
      const keep = await person();
      const previewId = await preview(keep, who);
      const operationId = uuidv7();
      const sent = await holding(who, async (behind) => {
        const first = enrol(workflowId, [who], operationId)();
        const firstWaits = await behind(1);
        const again = enrol(workflowId, [who], operationId)();
        await pause(300);
        const merging = owner().call('contacts.merge.apply', { previewId });
        const queued = firstWaits && (await behind(2));
        await pause(300);
        return { first, again, merging, queued };
      });
      const { queued } = sent;
      const firstOut = await sent.first;
      const againOut = await sent.again;
      const mergedOut = await sent.merging;
      const replay = await enrol(workflowId, [who], operationId)();
      const idOf = (o: Outcome) => (o.ok ? ((o.data as { enrollments: { id: string }[] }).enrollments[0]?.id ?? null) : null);
      seen['sent again while the first waits'] = { again: said(againOut).slice(0, 200), first: said(firstOut).slice(0, 200), replay: said(replay).slice(0, 200) };
      expect({
        queued,
        first: code(firstOut),
        again: code(againOut),
        merged: code(mergedOut),
        replay: code(replay),
        sameEnrollment: [idOf(againOut), idOf(replay)].every((id) => id !== null && id === idOf(firstOut)),
        after: await enrollmentsOn(workflowId, { [who]: 'gone', [keep]: 'kept' }),
      }).toEqual({ queued: true, first: 'ok', again: 'ok', merged: 'ok', replay: 'ok', sameEnrollment: true, after: ['kept:active'] });
    }
    const shapes: string[][] = [['kept:active']];
    for (let round = 0; round < ROUNDS; round++) {
      const who = await person();
      const keep = await person();
      const operationId = uuidv7();
      const go = await goes('merged', who, keep);
      const [a, b] = offsets(round);
      const [merged, one, two, lost] = await burst('the same enrolment twice, and with a reply lost, against a merge', [
        call('contacts.merge.apply', go, a),
        call('workflows.enrol', enrol(workflowId, [who], operationId), b),
        call('workflows.enrol again', enrol(workflowId, [who], operationId), b + 3),
        call('workflows.enrol, its first reply lost', () => owner().call('workflows.enrol', { workflowId, recordIds: [who] }, { operationId: uuidv7(), loseFirstReply: true }), b + 6),
      ]);
      expect(code(merged as Outcome), said(merged as Outcome)).toBe('ok');
      const answers = [one, two, lost].map((o) => code(o as Outcome));
      for (const answer of answers) expect(['ok', 'not_found']).toContain(answer);
      expect(code(two as Outcome), 'the same operation answers as the first').toBe(code(one as Outcome));
      const after = await enrollmentsOn(workflowId, { [who]: 'gone', [keep]: 'kept' });
      const shape = answers.includes('ok') ? ['kept:active'] : [];
      shapes.push(shape);
      expect({ round, answers, after }).toEqual({ round, answers, after: shape });
    }
    tally.natural['the same operation id'] = JSON.stringify(seen);
    expect(await totals(workflowId)).toEqual(counted(shapes));
    expect({ deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);

  it('regression: a Contact erased after it was enrolled leaves no Enrollment going on for it: it ends, "Contact erased"', async () => {
    const workflowId = await byHand();
    const who = await person();
    ok(await enrol(workflowId, [who])(), 'enrolling');
    ok(await (await goes('erased', who, who))(), 'erased');
    await settled();
    expect(await enrollmentsOn(workflowId, { [who]: 'gone' })).toEqual(['gone:ended/Contact erased']);
  }, LONG);

  it('a Contact moved to the trash after it was enrolled holds its Enrollment, not ended: still active, held in the engine, read as waiting on "Its Contact is in the trash.", its next step not run when due; restored, it goes on and the step runs once', async () => {
    const tagName = `recall-${TAG}-held`;
    const flow = await thenRests({ id: key('tag'), kind: 'tags', action: 'add', tags: [tagName] });
    const who = await person();
    const id = await waitingAtFirst(flow.workflowId, who);
    const engineStatus = async () => (await h.pools.admin.query<{ status: string }>('SELECT status FROM engine.enrollments WHERE id = $1', [id])).rows[0]?.status ?? 'none';
    const before = { engine: await engineStatus() };
    ok(await (await goes('trashed', who, who))(), 'to the trash');
    await settled();
    const held = { rows: await enrollmentsOn(flow.workflowId, { [who]: 'gone' }), engine: await engineStatus(), waitingOn: (await read(id)).waitingOn };
    await h.clock.advance(6 * MINUTE);
    const due = { engine: await engineStatus(), tagged: (await tagNamesOf(h, who)).includes(tagName) };
    ok(await owner().call('contacts.restore', { id: who }), 'restoring her');
    const after = await rested(id, flow.last);
    await expect.poll(engineStatus, { timeout: 10_000 }).toBe('waiting');
    const restored = { engine: await engineStatus(), steps: outcomesAt(after, flow.stepId), at: after.currentStepId === flow.last, tagged: (await tagNamesOf(h, who)).includes(tagName) };
    expect({ before, held, due, restored }).toEqual({
      before: { engine: 'waiting' },
      held: { rows: ['gone:active'], engine: 'held', waitingOn: { kind: 'paused', until: null, reason: 'Its Contact is in the trash.', requestId: null } },
      due: { engine: 'held', tagged: false },
      restored: { engine: 'waiting', steps: ['done'], at: true, tagged: true },
    });
  }, LONG);
});

async function heldTag(recordId: string, tag: string): Promise<Send> {
  const engine = h.engine;
  if (!engine) throw new Error('booted without the engine');
  const stop = engine.relay.hold((event) => event.recordId === recordId);
  try {
    ok(await owner().call('records.tags.add', { recordId, tags: [tag] }), `tagging ${tag}`);
    await engine.settle();
  } finally {
    stop();
  }
  return engineDoes(() => engine.relay.release());
}

describe("a tag.added trigger's firing as the Contact it enrols is merged away, moved to the trash or erased", () => {
  const firingLeaves = (gone: Gone, fired: 'first' | 'second'): string[][] =>
    gone === 'merged' ? [['kept:active']] : fired === 'second' ? [[]] : gone === 'trashed' ? [['gone:active']] : [['gone:ended/Contact erased']];

  it('one after the other, then fired at once: never an Enrollment going on for a merged-away Contact, the kept Contact enrolled once, the workflow counting what was made', async () => {
    const tag = `recall-${TAG}-fire`;
    const workflowId = await onTag(tag);
    const seen: Record<string, unknown> = {};
    const shapes: string[][] = [];
    for (const gone of ['merged', 'trashed'] as const) {
      const who = await person();
      const keep = await person();
      const fire = await heldTag(who, tag);
      const go = await goes(gone, who, keep);
      await fire();
      await settled();
      ok(await go(), `${gone}`);
      await settled();
      const firedFirst = await enrollmentsOn(workflowId, { [who]: 'gone', [keep]: 'kept' });
      const who2 = await person();
      const keep2 = await person();
      const fire2 = await heldTag(who2, tag);
      ok(await (await goes(gone, who2, keep2))(), `${gone}`);
      await fire2();
      await settled();
      const goneFirst = await enrollmentsOn(workflowId, { [who2]: 'gone', [keep2]: 'kept' });
      seen[`one after the other, ${gone}`] = { firedFirst, goneFirst };
      expect({ gone, firedFirst, goneFirst }).toEqual({ gone, firedFirst: firingLeaves(gone, 'first')[0], goneFirst: firingLeaves(gone, 'second')[0] });
      shapes.push(firedFirst, goneFirst);
    }
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    for (const gone of GONE) {
      for (let round = 0; round < ROUNDS; round++) {
        const who = await person();
        const keep = await person();
        const fire = await heldTag(who, tag);
        const go = await goes(gone, who, keep);
        const [a, b] = offsets(round);
        const [, went] = await burst(`a firing against ${gone}`, [call('the firing', fire, a), call(gone, go, b)]);
        expect(code(went as Outcome), said(went as Outcome)).toBe('ok');
        await settled();
        const after = await enrollmentsOn(workflowId, { [who]: 'gone', [keep]: 'kept' });
        seen[`fired at once, ${gone}, round ${round}`] = after;
        expect([...firingLeaves(gone, 'first'), ...firingLeaves(gone, 'second')], `${gone}, round ${round}`).toContainEqual(after);
        shapes.push(after);
      }
    }
    tally.natural['a firing'] = JSON.stringify(seen);
    expect(await totals(workflowId)).toEqual(counted(shapes));
    expect({ deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);

  it('driven both ways: a firing queued behind the merge or the move to the trash waits and enrols nothing for the Contact gone; one queued ahead enrols it and the merge carries the Enrollment', async () => {
    const tag = `recall-${TAG}-driven`;
    const workflowId = await onTag(tag);
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    const seen: Record<string, unknown> = {};
    for (const gone of GONE) {
      const who = await person();
      const keep = await person();
      const fire = await heldTag(who, tag);
      const goneFirst = await queuedOn(who, call(gone, await goes(gone, who, keep)), call('the firing', fire));
      await settled();
      const afterGone = await enrollmentsOn(workflowId, { [who]: 'gone', [keep]: 'kept' });
      seen[`${gone} first`] = { queued: goneFirst.queued, afterGone };
      expect({ gone, queued: goneFirst.queued, went: code(goneFirst.first), after: afterGone }).toEqual({ gone, queued: true, went: 'ok', after: firingLeaves(gone, 'second')[0] });

      const who2 = await person();
      const keep2 = await person();
      const fire2 = await heldTag(who2, tag);
      const fireFirst = await queuedOn(who2, call('the firing', fire2), call(gone, await goes(gone, who2, keep2)));
      await settled();
      const afterFire = await enrollmentsOn(workflowId, { [who2]: 'gone', [keep2]: 'kept' });
      seen[`firing first, ${gone}`] = { queued: fireFirst.queued, afterFire };
      expect({ gone, queued: fireFirst.queued, went: code(fireFirst.second), after: afterFire }).toEqual({ gone, queued: true, went: 'ok', after: firingLeaves(gone, 'first')[0] });
    }
    tally.natural['a firing, driven'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);
});

describe('workflows.enrol of a Company or an Opportunity as it is merged or moved to the trash, or its Contact is merged', () => {
  interface Case {
    name: string;
    make: () => Promise<{ enrolled: string[]; on: string; go: Send; names: Record<string, string>; ifEnrolled: string[]; ifRefused: string[]; refusedAs: string }>;
  }
  const CASES: readonly Case[] = [
    {
      name: 'a Company merged into another',
      make: async () => {
        const merged = await company();
        const keep = await company();
        const previewId = await preview(keep, merged, 'companies');
        return { enrolled: [merged], on: merged, go: () => owner().call('companies.merge.apply', { previewId }), names: { [merged]: 'gone', [keep]: 'kept' }, ifEnrolled: ['kept:active'], ifRefused: [], refusedAs: 'not_found' };
      },
    },
    {
      name: 'a Company moved to the trash',
      make: async () => {
        const gone = await company();
        return { enrolled: [gone], on: gone, go: () => owner().call('companies.delete', { id: gone }), names: { [gone]: 'gone' }, ifEnrolled: ['gone:active'], ifRefused: [], refusedAs: 'not_found' };
      },
    },
    {
      name: 'an Opportunity moved to the trash',
      make: async () => {
        const plan = await opportunity(await person());
        return { enrolled: [plan], on: plan, go: () => owner().call('opportunities.delete', { id: plan }), names: { [plan]: 'gone' }, ifEnrolled: ['gone:active'], ifRefused: [], refusedAs: 'not_found' };
      },
    },
    {
      name: "an Opportunity whose Contact is merged into another (the merge carries the Contact's Opportunities)",
      make: async () => {
        const who = await person();
        const keep = await person();
        const plan = await opportunity(who);
        const previewId = await preview(keep, who);
        return { enrolled: [plan], on: plan, go: () => owner().call('contacts.merge.apply', { previewId }), names: { [plan]: 'plan', [who]: 'gone', [keep]: 'kept' }, ifEnrolled: ['plan:active'], ifRefused: ['plan:active'], refusedAs: 'ok' };
      },
    },
    {
      name: 'a Company, a Contact and its Opportunity in one call as the Contact is merged into another',
      make: async () => {
        const firm = await company();
        const who = await person();
        const keep = await person();
        const plan = await opportunity(who);
        const previewId = await preview(keep, who);
        return {
          enrolled: [plan, who, firm],
          on: who,
          go: () => owner().call('contacts.merge.apply', { previewId }),
          names: { [firm]: 'company', [plan]: 'plan', [who]: 'gone', [keep]: 'kept' },
          ifEnrolled: ['company:active', 'kept:active', 'plan:active'],
          ifRefused: [],
          refusedAs: 'not_found',
        };
      },
    },
  ];

  it('fired at once: each goes; the enrolment is refused as not found or lands as one made just before, once', async () => {
    const workflowId = await byHand();
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    const seen: Record<string, string[]> = {};
    const shapes: string[][] = [];
    for (const c of CASES) {
      for (let round = 0; round < 2; round++) {
        const made = await c.make();
        const [a, b] = offsets(round + 1);
        const [went, enrolled] = await burst(`${c.name} against workflows.enrol`, [call(c.name, made.go, a), call('workflows.enrol', enrol(workflowId, made.enrolled), b)]);
        expect(code(went as Outcome), `${c.name}: ${said(went as Outcome)}`).toBe('ok');
        expect(['ok', made.refusedAs], `${c.name}: ${said(enrolled as Outcome)}`).toContain(code(enrolled as Outcome));
        (seen[c.name] ??= []).push(code(enrolled as Outcome));
        const shape = (enrolled as Outcome).ok ? made.ifEnrolled : made.ifRefused;
        shapes.push(shape);
        expect({ case: c.name, round, after: await enrollmentsOn(workflowId, made.names) }).toEqual({ case: c.name, round, after: shape });
      }
    }
    tally.natural['Companies and Opportunities'] = JSON.stringify(seen);
    expect(await totals(workflowId)).toEqual(counted(shapes));
    expect({ deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);

  it('driven both ways: an enrolment queued behind it waits and is refused as not found; one queued ahead lands and the merge carries it', async () => {
    const workflowId = await byHand();
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    const seen: Record<string, unknown> = {};
    for (const c of CASES) {
      const one = await c.make();
      const goneFirst = await queuedOn(one.on, call(c.name, one.go), call('workflows.enrol', enrol(workflowId, one.enrolled)));
      seen[`${c.name}: gone first`] = [goneFirst.queued, code(goneFirst.first), code(goneFirst.second)];
      expect({ case: c.name, queued: goneFirst.queued, went: code(goneFirst.first), enrolled: code(goneFirst.second), after: await enrollmentsOn(workflowId, one.names) }).toEqual({
        case: c.name,
        queued: true,
        went: 'ok',
        enrolled: one.refusedAs,
        after: one.ifRefused,
      });
      const two = await c.make();
      const enrolFirst = await queuedOn(two.on, call('workflows.enrol', enrol(workflowId, two.enrolled)), call(c.name, two.go));
      seen[`${c.name}: enrolled first`] = [enrolFirst.queued, code(enrolFirst.first), code(enrolFirst.second)];
      expect({ case: c.name, queued: enrolFirst.queued, enrolled: code(enrolFirst.first), went: code(enrolFirst.second), after: await enrollmentsOn(workflowId, two.names) }).toEqual({
        case: c.name,
        queued: true,
        enrolled: 'ok',
        went: 'ok',
        after: two.ifEnrolled,
      });
    }
    tally.natural['Companies and Opportunities, driven'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);
});
