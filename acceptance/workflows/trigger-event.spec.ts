// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { HarnessRelay } from '../../tests/src/engine.ts';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { C, KIM, R, USER, W, ada, addTag, bob, chain, clock, done, draft, enrolled, enrollment, enrollmentsOf, key, notEnrolled, passTo, publish, rest, save, trigger, userId } from '../_support/workflows.ts';
import { DAY, HOUR } from './helpers-clock.ts';
import { handed, listening, quiet, refusedTrigger, triggerEntry, viewOnlyAddsTrigger } from './helpers-triggers.ts';

const T = W.TRIGGERS;

function relayOf(h: Harness): HarnessRelay {
  if (!h.engine) throw new Error('the harness runs no engine, so no relay feeds it');
  return h.engine.relay;
}

async function newContactV2(h: Harness, expect: Parameters<Bindings[string]>[0]['expect']) {
  const made = await draft(h, expect, 'New Contact', chain([trigger(T.contactCreated)], [addTag(`entered ${key('m')}`)]));
  await publish(h, expect, made.id);
  await save(h, expect, made.id, chain([trigger(T.contactCreated)], [addTag(`entered v2 ${key('m')}`)]));
  const second = await publish(h, expect, made.id);
  expect.equal(second.workflow.liveVersion, 2, 'version 2 is live');
  return second.workflow;
}

export const uses: BindingFile['uses'] = {
  'workflows.trigger.event.ac1': ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get', 'contacts.create'],
  'workflows.trigger.event.ac4': ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get', 'contacts.create'],
  'workflows.trigger.event.ac5': ['workflows.create', 'workflows.update', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get', 'contacts.create'],
  'workflows.trigger.event.ac6': ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'contacts.create'],
  'workflows.trigger.event.ac7': ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'contacts.create', 'records.tags.add', 'records.tags.remove'],
  'workflows.trigger.event.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.event.ac3': ['workflows.create', 'workflows.get'],
};

export default {
  'workflows.trigger.event.ac1': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'New Contact', trigger(T.contactCreated));
    const email = `new-${Date.now().toString(36)}@example.com`;
    const added = await done(expect, rest(h, USER), C.ContactCreate, { firstName: 'New', email }, 'Sam adds a Contact');
    const first = await enrolled(h, expect, wf.id, added.id, 'the new Contact enrolled');
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect.equal((await enrollmentsOf(h, expect, wf.id, added.id)).length, 1, 'the Contact is enrolled once');
    const e = await enrollment(h, expect, first.id);
    expect.equal(e.startedBy.kind, 'trigger', 'the Enrollment says a trigger started it');
    expect.ok(e.startedBy.eventId, 'it names the event');
    const entry = triggerEntry(expect, e, 'the trigger entry');
    const text = JSON.stringify({ entry, startedBy: e.startedBy });
    expect.ok(text.includes(userId(h, USER)) || text.toLowerCase().includes('sam'), `the log names Sam, got ${text.slice(0, 400)}`);
    await handed(h, expect, first.id, [email], 'the event');
  },

  'workflows.trigger.event.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'New Contact', trigger(T.contactCreated));
  },

  'workflows.trigger.event.ac3': async ({ h, expect }) => {
    await refusedTrigger(h, expect, 'New Contact', trigger('contact.teleported'), 'definition.triggers.0.kind');
  },

  'workflows.trigger.event.ac4': async ({ h, expect }) => {
    const relay = relayOf(h);
    const wf = await listening(h, expect, 'New Contact', trigger(T.contactCreated));
    const before = await relay.mark();
    const a = await ada(h, expect);
    const first = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by the event');
    const eventId = (await enrollment(h, expect, first.id)).startedBy.eventId ?? '';
    expect.ok(eventId !== '', 'the Enrollment names its event');
    await relay.rewind(before);
    expect.equal(relay.deliveries(eventId), 2, 'the same event is delivered again after the restart');
    await quiet(2_000);
    const all = await enrollmentsOf(h, expect, wf.id, a.id);
    expect.equal(all.map((e) => e.id), [first.id], 'Ada still has one Enrollment from that event');
  },

  'workflows.trigger.event.ac5': async ({ h, expect }) => {
    const relay = relayOf(h);
    const wf = await newContactV2(h, expect);
    const before = await relay.mark();
    const a = await ada(h, expect);
    const first = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by the event');
    expect.equal(first.version, 2, 'on version 2');
    const eventId = (await enrollment(h, expect, first.id)).startedBy.eventId ?? '';
    await save(h, expect, wf.id, chain([trigger(T.contactCreated)], [addTag(`entered v3 ${key('m')}`)]));
    expect.equal((await publish(h, expect, wf.id)).workflow.liveVersion, 3, 'version 3 is published since');
    await relay.rewind(before);
    expect.equal(relay.deliveries(eventId), 2, 'the event is replayed');
    await quiet(2_000);
    const all = await enrollmentsOf(h, expect, wf.id, a.id);
    expect.equal(all.map((e) => [e.id, e.version]), [[first.id, 2]], 'no second Enrollment starts');
  },

  'workflows.trigger.event.ac6': async ({ h, expect }) => {
    const relay = relayOf(h);
    const wf = await listening(h, expect, 'New Contact', trigger(T.contactCreated));
    await relay.stop();
    const start = clock(h);
    let old: { id: string };
    let recent: { id: string };
    try {
      old = await ada(h, expect);
      await passTo(h, start + 2 * DAY);
      recent = await bob(h, expect);
      await passTo(h, start + 8 * DAY + HOUR);
    } finally {
      await relay.start();
    }
    await enrolled(h, expect, wf.id, recent.id, 'the newer event starts the workflow');
    await quiet(2_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, recent.id)).length, 1, 'once');
    await notEnrolled(h, expect, wf.id, old.id, 'an event older than 7 days starts nothing', USER, 1_000);
  },

  'workflows.trigger.event.ac7': async ({ h, expect }) => {
    const relay = relayOf(h);
    const added = await listening(h, expect, 'VIP welcome', trigger(T.tagAdded, { tag: 'vip' }));
    const removed = await listening(h, expect, 'VIP removed', trigger(T.tagRemoved, { tag: 'vip' }));
    const a = await ada(h, expect);
    await relay.mark();
    const stopHolding = relay.hold((event) => event.recordId === a.id);
    try {
      await done(expect, rest(h, KIM), R.TagsAdd, { recordId: a.id, tags: ['vip'] }, "Kim adds 'vip' to Ada");
      await done(expect, rest(h, KIM), R.TagsRemove, { recordId: a.id, tags: ['vip'] }, 'and removes it within a second');
      await relay.mark();
    } finally {
      stopHolding();
    }
    const arrived = await relay.release((held) => [...held].reverse());
    expect.ok(arrived >= 2, `both tag changes arrive, in reverse order (${arrived} events)`);
    await enrolled(h, expect, added.id, a.id, "Ada enrolled in 'VIP welcome'");
    await enrolled(h, expect, removed.id, a.id, "Ada enrolled in 'VIP removed'");
    await quiet(2_000);
    expect.equal((await enrollmentsOf(h, expect, added.id, a.id)).length, 1, "Ada is enrolled once in 'VIP welcome'");
    expect.equal((await enrollmentsOf(h, expect, removed.id, a.id)).length, 1, "and once in 'VIP removed'");
  },

  'workflows.trigger.event.ac8': async ({ h, expect }) => {
    const mcp = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const theirs = await done(expect, mcp, W.TriggersList, {}, 'the assistant lists the triggers');
    const picker = await done(expect, rest(h, USER), W.TriggersList, {}, 'the picker lists the triggers');
    expect.equal(theirs.catalogueVersion, picker.catalogueVersion, 'the same catalogue version');
    expect.equal(theirs.triggers.map((t) => t.kind).sort(), picker.triggers.map((t) => t.kind).sort(), 'the same trigger kinds the picker shows');
    const asked = { kinds: [T.contactCreated, T.tagAdded, T.opportunityStage] };
    const full = await done(expect, mcp, W.TriggersList, asked, 'the assistant asks for the kinds it builds with');
    const created = full.triggers.find((t) => t.kind === T.contactCreated);
    expect.ok(created && (created.facts ?? []).length > 0, 'each kind comes with its facts');
    expect.ok(full.triggers.some((t) => (t.options ?? []).length > 0), 'and the filters and options it allows');
  },
} satisfies Bindings;
