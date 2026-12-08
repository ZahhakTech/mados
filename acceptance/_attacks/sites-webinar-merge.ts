// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import { holdWrite } from '../../tests/src/hold.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { OWNER } from '../_support/steps.ts';
import { S, USER, call, done, publish as publishSite, rest, visitor } from '../sites/helpers.ts';

const DAY = 86_400_000;
const said = (o: Outcome) => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function webinar(h: Harness, expect: Expect) {
  const hour = (days: number) => new Date(Math.ceil((h.clock.now() + days * DAY) / 3_600_000) * 3_600_000).toISOString();
  const times = [hour(2), hour(3)] as const;
  const name = `Breathwork evening ${randomUUID().slice(0, 6)}`;
  const made = await done(expect, rest(h, USER), S.WebinarCreate, { name, sessions: times.map((startsAt) => ({ startsAt, recurrence: null, mode: 'live' as const })) }, 'a webinar');
  await publishSite(h, expect, made.project);
  const [first, second] = made.sessions;
  if (!first || !second) throw new Error('the webinar has no two sessions');
  const sessions: readonly [Session, Session] = [{ id: first.id, startsAt: first.startsAt ?? times[0] }, { id: second.id, startsAt: second.startsAt ?? times[1] }];
  return { webinarId: made.webinarId, name, sessions };
}

async function twoRecords(h: Harness, expect: Expect, first: string) {
  const email = `${first.toLowerCase()}.${randomUUID().slice(0, 6)}@example.com`;
  const b = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: first, lastName: 'Okafor', email }, `adding ${first}`);
  const k = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: first, lastName: 'Okafor-Reyes', email: `${first.toLowerCase()}.reyes.${randomUUID().slice(0, 6)}@example.com` }, `adding ${first}'s other record`);
  return { b: b.id, k: k.id, email, first };
}

type Session = { id: string; startsAt: string };

async function registered(h: Harness, webinarId: string, session: Session, email: string, firstName: string): Promise<{ id: string; watchUrl: string }> {
  const out = await call(visitor(h), S.WebinarRegister, { webinarId, sessionId: session.id, startsAt: session.startsAt, email, firstName });
  if (!out.ok) throw new Error(`registering: ${said(out)}`);
  const data = out.data as { registrantId: string; watchUrl: string };
  return { id: data.registrantId, watchUrl: data.watchUrl };
}

async function contactOf(h: Harness, registrantId: string): Promise<string | null> {
  const { rows } = await h.pools.admin.query<{ c: string | null }>('SELECT contact_id::text AS c FROM sites_webinar_registrants WHERE id = $1', [registrantId]);
  return rows[0]?.c ?? null;
}

async function merged(h: Harness, k: string, b: string): Promise<string> {
  const out = await rest(h, OWNER).call('contacts.merge.apply', { keepId: k, mergeId: b });
  const entryId = out.ok ? out.operation?.entryId : undefined;
  if (entryId === undefined) throw new Error(`the merge answered no entry: ${said(out)}`);
  return entryId;
}

async function registrantLines(h: Harness, entryId: string): Promise<{ recordId: string; before: unknown; after: unknown }[]> {
  const { rows } = await h.pools.admin.query<{ recordId: string; before: unknown; after: unknown }>(
    "SELECT record_id::text AS \"recordId\", before, after FROM activity_log_lines WHERE entry_id = $1 AND record_kind = 'sites-webinar-registrant' ORDER BY line",
    [entryId],
  );
  return rows;
}

async function undo(h: Harness, entryId: string): Promise<{ conflicts: { recordId?: string; reason?: string }[] } | string> {
  const out = await rest(h, OWNER).call('activity-log.undo', { entryId });
  return out.ok ? { conflicts: (out.data as { conflicts: { recordId?: string; reason?: string }[] }).conflicts } : said(out);
}

const checks: AttackChecks = {
  async 'a merge moves each registration on one line holding the Contact alone, and its undo puts each back'({ h, expect }) {
    const w = await webinar(h, expect);
    const { b, k, email, first } = await twoRecords(h, expect, 'Freya');
    const one = await registered(h, w.webinarId, w.sessions[0], email, first);
    const two = await registered(h, w.webinarId, w.sessions[1], email, first);
    await h.engine?.settle();
    const before = [await contactOf(h, one.id), await contactOf(h, two.id)];
    const entryId = await merged(h, k, b);
    const moved = [await contactOf(h, one.id), await contactOf(h, two.id)];
    const lines = await registrantLines(h, entryId);
    const listed = await rest(h, USER).call('sites.webinars.registrants.list', { webinarId: w.webinarId });
    const listedContacts = listed.ok ? ((listed.data as { registrants: { id: string; contactId: string | null }[] }).registrants.filter((r) => r.id === one.id || r.id === two.id).map((r) => r.contactId)) : said(listed);
    const undone = await undo(h, entryId);
    const back = [await contactOf(h, one.id), await contactOf(h, two.id)];
    const name = (id: string | null) => (id === b ? 'her' : id === k ? 'kept' : id);
    expect.equal(
      {
        before: before.map(name),
        moved: moved.map(name),
        lines: lines.map((l) => ({ before: l.before, after: l.after })),
        records: lines.map((l) => l.recordId).sort(),
        listed: Array.isArray(listedContacts) ? listedContacts.map(name) : listedContacts,
        undone,
        back: back.map(name),
      },
      {
        before: ['her', 'her'],
        moved: ['kept', 'kept'],
        lines: [
          { before: { contactId: b }, after: { contactId: k } },
          { before: { contactId: b }, after: { contactId: k } },
        ],
        records: [one.id, two.id].sort(),
        listed: ['kept', 'kept'],
        undone: { conflicts: [] },
        back: ['her', 'her'],
      },
      'each registration follows the merge on its own line and goes back on undo',
    );
  },

  async 'a registration whose watch link was opened since the merge is a conflict on undo and stays'({ h, expect }) {
    const w = await webinar(h, expect);
    const { b, k, email, first } = await twoRecords(h, expect, 'Gerda');
    const reg = await registered(h, w.webinarId, w.sessions[0], email, first);
    await h.engine?.settle();
    const entryId = await merged(h, k, b);
    const token = new URL(reg.watchUrl).pathname.split('/').filter(Boolean).at(-1) ?? '';
    const watched = await call(visitor(h), S.WebinarWatch, { token, deviceToken: `gerda-laptop-${randomUUID().slice(0, 6)}` });
    const undone = await undo(h, entryId);
    const conflicts = typeof undone === 'string' ? undone : undone.conflicts.filter((c) => c.recordId === reg.id).length;
    expect.equal({ watched: watched.ok, conflicts, stays: (await contactOf(h, reg.id)) === k }, { watched: true, conflicts: 1, stays: true }, `the opened registration stays on the kept record (${JSON.stringify(undone)})`);
  },

  async 'a registration whose kept Contact was erased after the merge stays erased when the merge is undone'({ h, expect }) {
    const w = await webinar(h, expect);
    const { b, k, email, first } = await twoRecords(h, expect, 'Johanna');
    const reg = await registered(h, w.webinarId, w.sessions[0], email, first);
    await h.engine?.settle();
    const entryId = await merged(h, k, b);
    await done(expect, rest(h, OWNER), C.ContactErase, { id: k }, 'erasing the kept record');
    await h.engine?.settle();
    const row = async () => (await h.pools.admin.query<{ contact: string | null; email: string; version: string }>('SELECT contact_id::text AS contact, email, version::text AS version FROM sites_webinar_registrants WHERE id = $1', [reg.id])).rows[0] ?? null;
    const erased = await row();
    const undone = await undo(h, entryId);
    const after = await row();
    const outcome = typeof undone === 'string' ? (undone.startsWith('invalid_input:') ? 'refused whole' : undone) : undone.conflicts.some((c) => c.recordId === reg.id && /edited since|changed since/i.test(c.reason ?? '')) ? 'a conflict' : JSON.stringify(undone);
    expect.equal(
      { erased: erased === null ? null : { contact: erased.contact, email: erased.email.startsWith('erased-') }, undo: ['a conflict', 'refused whole'].includes(outcome), after: after === null ? null : { contact: after.contact, email: after.email.startsWith('erased-'), version: after.version === erased?.version } },
      { erased: { contact: null, email: true }, undo: true, after: { contact: null, email: true, version: true } },
      `undoing the merge writes nothing back onto the erased registration (${outcome})`,
    );
    return { outcome };
  },

  async 'a reminder due after the merge goes to the kept Contact'({ h, expect }) {
    const w = await webinar(h, expect);
    const { b, k, email, first } = await twoRecords(h, expect, 'Karin');
    await registered(h, w.webinarId, w.sessions[0], email, first);
    await h.engine?.settle();
    await merged(h, k, b);
    const until = Date.parse(w.sessions[0].startsAt) - 23 * 3_600_000 - h.clock.now();
    await h.clock.advance(Math.max(until, 0));
    await h.engine?.settle();
    const reminders = async (contactId: string) =>
      (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM email_messages WHERE contact_id = $1 AND subject LIKE $2', [contactId, `Tomorrow: ${w.name}%`])).rows[0]?.n ?? 0;
    expect.equal({ kept: await reminders(k), mergedAway: await reminders(b) }, { kept: 1, mergedAway: 0 }, 'the day-before reminder goes to the kept record');
  },

  async 'a registration fired at once with the merge ends on the kept record'({ h, expect }) {
    const w = await webinar(h, expect);
    const rounds: unknown[] = [];
    for (const [i, after] of [0, 10, 25, 60, 150, 400].entries()) {
      const { b, k, email } = await twoRecords(h, expect, `Hilde${i}`);
      const [reg, merge] = await Promise.all([
        call(visitor(h), S.WebinarRegister, { webinarId: w.webinarId, sessionId: w.sessions[0].id, startsAt: w.sessions[0].startsAt, email, firstName: 'Hilde' }),
        pause(after).then(() => rest(h, OWNER).call('contacts.merge.apply', { keepId: k, mergeId: b })),
      ]);
      const id = reg.ok ? (reg.data as { registrantId: string }).registrantId : null;
      const on = id === null ? null : await contactOf(h, id);
      rounds.push({ after, reg: said(reg), merge: said(merge), on: on === k ? 'kept' : on === b ? 'merged away' : on });
    }
    return { rounds: JSON.stringify(rounds) };
  },
  async 'a registration sent while a merge of the Contact holding its email is held'({ h, expect }) {
    const w = await webinar(h, expect);
    const { b, k, email } = await twoRecords(h, expect, 'Ines');
    const hold = await holdWrite(h, 'activity_log', { action: 'contacts.merge.apply' });
    let waited = false;
    let reg: Outcome | null = null;
    let merge: Outcome | null = null;
    try {
      const merging = rest(h, OWNER).call('contacts.merge.apply', { keepId: k, mergeId: b });
      await hold.reached('the merge');
      const registering = call(visitor(h), S.WebinarRegister, { webinarId: w.webinarId, sessionId: w.sessions[0].id, startsAt: w.sessions[0].startsAt, email, firstName: 'Ines' });
      for (const until = Date.now() + 10_000; Date.now() < until && !waited; ) {
        const { rows } = await h.pools.admin.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity w WHERE w.datname = current_database() AND w.wait_event_type = 'Lock' AND w.wait_event IS DISTINCT FROM 'advisory'
              AND EXISTS (SELECT 1 FROM pg_stat_activity m WHERE m.pid = ANY (pg_blocking_pids(w.pid)) AND m.wait_event = 'advisory')`,
        );
        waited = (rows[0]?.n ?? 0) > 0;
        if (!waited) await pause(20);
      }
      await hold.release();
      [reg, merge] = await Promise.all([registering, merging]);
    } finally {
      await hold.release();
    }
    const id = reg?.ok ? (reg.data as { registrantId: string }).registrantId : null;
    const on = id === null ? null : await contactOf(h, id);
    return { outcome: JSON.stringify({ waited, reg: reg === null ? null : said(reg), merge: merge === null ? null : said(merge), on: on === k ? 'kept' : on === b ? 'merged away' : on }) };
  },
};

export default checks;
