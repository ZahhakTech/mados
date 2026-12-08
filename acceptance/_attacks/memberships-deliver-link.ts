// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Harness } from '../../tests/src/boot.ts';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as CT from '../contracts/contacts.ts';
import { ADMIN, M, OWNER, PASSWORD, call, cast, done, emailedLink, mailsTo, member, openPortal, portalOf, rest, settle, visitor } from '../_support/memberships.ts';

const SEND = 'memberships.links.send';
const LINK_REQUESTED = 'memberships.link.requested';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

interface LinkEvent {
  eventId: string;
  type: string;
  recordKind: string | null;
  recordId: string | null;
}

async function linkRow(h: Harness, linkId: string): Promise<{ sentAt: string | null; hash: string | null; used: boolean } | null> {
  const { rows } = await h.pools.admin.query<{ sent_at: Date | null; link_sha256: string | null; used_at: Date | null }>('SELECT sent_at, link_sha256, used_at FROM membership_links WHERE id = $1', [linkId]);
  const row = rows[0];
  return row ? { sentAt: row.sent_at?.toISOString() ?? null, hash: row.link_sha256, used: row.used_at !== null } : null;
}

async function newestLink(h: Harness, contactId: string, purpose: 'invite' | 'sign-in'): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM membership_links WHERE contact_id = $1 AND purpose = $2 ORDER BY created_at DESC, id DESC LIMIT 1', [contactId, purpose]);
  return rows[0]?.id ?? '';
}

function hand(h: Harness, event: LinkEvent) {
  const acme = h.world.subAccount('Acme');
  return h.runtime.run(
    SEND,
    { eventId: event.eventId, type: event.type, recordKind: event.recordKind, recordId: event.recordId },
    { tenant: { accountId: acme.accountId, subAccountId: acme.id, principal: { kind: 'system', id: 'events' }, permissionVersion: 1 }, surface: 'workflow', operationId: `on.${SEND}.${event.eventId}` },
  );
}

async function waitingOn(h: Harness, pid: number, ms: number): Promise<number | null> {
  for (const until = Date.now() + ms; Date.now() < until; ) {
    const { rows } = await h.pools.admin.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND $1::int = ANY (pg_blocking_pids(pid)) LIMIT 1`,
      [pid],
    );
    if (rows[0]) return rows[0].pid;
    await sleep(10);
  }
  return null;
}

function engineOf(h: Harness) {
  if (!h.engine) throw new Error('these checks need the harness booted with the engine');
  return h.engine;
}

function linkEvents(h: Harness, keep: boolean): { seen: LinkEvent[]; stop: () => void } {
  const seen: LinkEvent[] = [];
  const stop = engineOf(h).relay.hold((event) => {
    if (event.kind !== 'business' || event.type !== LINK_REQUESTED) return false;
    seen.push({ eventId: event.eventId, type: event.type, recordKind: event.recordKind, recordId: event.recordId });
    return keep;
  });
  return { seen, stop };
}

async function released(h: Harness): Promise<string> {
  try {
    await engineOf(h).relay.release();
    return 'taken';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function jobFaults(h: Harness, from: number): string[] {
  return h.unexpectedErrors.slice(from).flatMap((e) => {
    const logged = e.error as { ev?: unknown; tool?: unknown; error?: { code?: unknown } } | null;
    if (e.tool === 'engine' && logged !== null && typeof logged === 'object' && logged.ev === 'trigger_error' && logged.tool === SEND) return [`trigger_error ${String(logged.error?.code)}`];
    if (e.tool === SEND) return [`fault: ${e.error instanceof Error ? e.error.message : String(e.error)}`];
    return [];
  });
}

async function holdConversations(h: Harness, contactId: string) {
  const said: string[] = [];
  const admin = await h.pools.admin.connect();
  await admin.query("SET deadlock_timeout = '30s'").catch((error: unknown) => said.push(`deadlock_timeout not set: ${String(error)}`));
  await admin.query('BEGIN');
  const held = await admin.query('SELECT id FROM conversations WHERE contact_id = $1 AND deleted_at IS NULL FOR UPDATE', [contactId]);
  if (held.rowCount === 0) said.push('the Member has no conversation to hold');
  const pid = (await admin.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
  let open = true;
  return {
    said,
    async force(linkId: string): Promise<boolean> {
      if ((await waitingOn(h, pid, 30_000)) === null) {
        said.push('no call waited on her conversation within 30 s');
        return false;
      }
      try {
        await admin.query('SELECT 1 FROM membership_links WHERE id = $1 FOR UPDATE', [linkId]);
        return true;
      } catch (error) {
        said.push(`the administrator gave way instead: ${String(error)}`);
        return false;
      }
    },
    async end(): Promise<void> {
      if (!open) return;
      open = false;
      await admin.query('ROLLBACK').catch(() => undefined);
      admin.release();
    },
  };
}

async function signedInMember(h: Harness, expect: Expect, name: string) {
  const m = await member(h, expect, name);
  return { contactId: m.contact.id, email: m.contact.email ?? '', slug: (await portalOf(h, expect)).slug };
}

async function useTwice(h: Harness, slug: string, link: string | null, newPassword?: string) {
  if (link === null) return { signIn: null, again: null };
  const input = { portal: slug, link, ...(newPassword === undefined ? {} : { newPassword }) };
  const first = await call(visitor(h), M.AuthSignIn, input);
  const again = await call(visitor(h), M.AuthSignIn, input);
  return {
    signIn: first.ok ? (first.data as { contactId: string }).contactId : first.error.code,
    again: again.ok ? 'signed in again' : again.error.code,
  };
}

const checks: AttackChecks = {
  async 'link delivery waits for its Member before taking its link'({ h, expect }) {
    const { contactId, email } = await signedInMember(h, expect, 'Ada Lovelace');
    const events = linkEvents(h, true);
    const mark = h.fakes.email.sent.length;
    let available = false;
    let pending = false;
    let waiting = false;
    let delivered = false;
    try {
      await done(expect, rest(h, ADMIN), M.LinksResend, { contactId }, 'requesting a new sign-in link');
      await engineOf(h).settle();
      const linkId = await newestLink(h, contactId, 'sign-in');
      const event = events.seen.find((e) => e.recordId === linkId);
      if (!event) throw new Error('Missing test link event');
      const holder = await h.pools.admin.connect();
      let running: ReturnType<typeof hand> | undefined;
      try {
        await holder.query('BEGIN');
        const lock = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM records WHERE id = $1 FOR UPDATE', [contactId]);
        const pid = lock.rows[0]?.pid;
        if (!pid) throw new Error('Missing Member Contact');
        running = hand(h, event);
        waiting = (await waitingOn(h, pid, 10_000)) !== null;
        const probe = await h.pools.admin.query('SELECT id FROM membership_links WHERE id = $1 FOR UPDATE SKIP LOCKED', [linkId]);
        available = probe.rowCount === 1;
        const row = await linkRow(h, linkId);
        pending = row !== null && row.sentAt === null && row.hash === null;
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
        if (running) delivered = (await running).ok;
      }
    } finally {
      events.stop();
      await released(h);
    }
    await settle(h);
    expect.equal({ waiting, available, pending, delivered, emails: mailsTo(h, email, mark).length },
      { waiting: true, available: true, pending: true, delivered: true, emails: 1 }, 'a busy Contact leaves its queued link available, then one message goes');
  },

  async "a link whose send conversations.send refuses stays unsent, and the job answers the refusal's words"({ h, expect }) {
    const engine = engineOf(h);
    const bob = await member(h, expect, 'Bob');
    const contactId = bob.contact.id;
    await done(expect, rest(h, OWNER), CT.ContactUpdate, { id: contactId, emails: [], phones: [] }, "taking Bob's email and phone off his Contact");
    const now = await done(expect, rest(h, OWNER), CT.ContactGet, { id: contactId }, 'reading Bob again');
    expect.equal([now.email, now.phone], [null, null], 'Bob has no email and no phone left');

    const events = linkEvents(h, true);
    let answer: Awaited<ReturnType<typeof hand>> | null = null;
    let linkId = '';
    let own: Awaited<ReturnType<ReturnType<typeof rest>['call']>> | null = null;
    try {
      const resent = await done(expect, rest(h, ADMIN), M.LinksResend, { contactId }, "resending Bob's link");
      expect.equal(resent.purpose, 'sign-in', 'Bob signed in before, so his link is a sign-in link');
      await engine.settle();
      linkId = await newestLink(h, contactId, 'sign-in');
      const event = events.seen.find((e) => e.recordId === linkId);
      if (!event) throw new Error(`the relay published no ${LINK_REQUESTED} for Bob's link ${linkId}`);
      own = await rest(h, ADMIN).call('conversations.send', { contactId, channel: 'sms', body: 'Your sign-in link', purpose: 'informational:portal-access' });
      answer = await hand(h, event);
    } finally {
      events.stop();
    }
    const engineTook = await released(h);
    if (own === null || own.ok) throw new Error(`conversations.send took a text to a Contact with no phone: ${JSON.stringify(own).slice(0, 300)}`);
    expect.equal(
      {
        answer: answer === null ? null : answer.ok ? answer.data : answer.error,
        kept: answer?.ok === true ? answer.operation?.entryId === undefined : null,
        row: await linkRow(h, linkId),
        engineTook,
      },
      {
        answer: { linkId, sent: false, skipped: own.error.message },
        kept: true,
        row: { sentAt: null, hash: null, used: false },
        engineTook: 'taken',
      },
      `the refused send leaves the link unsent and the job answers sent:false with conversations.send's words (${own.error.code})`,
    );
  },

  async "a link whose send met another call: the job answers operation_in_progress, the link stays unsent, and the engine's run after sends it once"({ h, expect }) {
    const { contactId, email, slug } = await signedInMember(h, expect, 'Ada Lovelace');
    const events = linkEvents(h, true);
    const mark = h.fakes.email.sent.length;
    const from = h.unexpectedErrors.length;
    let linkId = '';
    let event: LinkEvent | undefined;
    let meanwhile: unknown = null;
    let said: string[] = [];
    try {
      const resent = await done(expect, rest(h, ADMIN), M.LinksResend, { contactId }, "resending Ada's link");
      expect.equal(resent.purpose, 'sign-in', 'Ada signed in before, so her link is a sign-in link');
      await engineOf(h).settle();
      linkId = await newestLink(h, contactId, 'sign-in');
      event = events.seen.find((e) => e.recordId === linkId);
      if (!event) throw new Error(`the relay published no ${LINK_REQUESTED} for Ada's link ${linkId}`);
      const admin = await holdConversations(h, contactId);
      said = admin.said;
      try {
        const handing = hand(h, event);
        if (!(await admin.force(linkId))) await admin.end();
        const first = await handing;
        meanwhile = { answer: first.ok ? first.data : first.error.code, row: await linkRow(h, linkId), emails: mailsTo(h, email, mark).length };
      } finally {
        await admin.end();
      }
    } finally {
      events.stop();
    }
    const engineTook = await released(h);
    await settle(h);
    const link = emailedLink(h, email, mark);
    const row = await linkRow(h, linkId);
    const replay = event === undefined ? null : await hand(h, event);
    expect.equal(
      {
        said,
        meanwhile,
        engineTook,
        after: {
          emails: mailsTo(h, email, mark).length,
          marked: row !== null && row.sentAt !== null,
          hashOfEmailedSecret: link !== null && row?.hash === sha256(link),
          job: replay === null ? null : replay.ok ? replay.data : replay.error,
        },
        faults: jobFaults(h, from),
        ...(await useTwice(h, slug, link)),
      },
      {
        said: [],
        meanwhile: { answer: 'operation_in_progress', row: { sentAt: null, hash: null, used: false }, emails: 0 },
        engineTook: 'taken',
        after: { emails: 1, marked: true, hashOfEmailedSecret: true, job: { linkId, sent: true, skipped: null } },
        faults: [],
        signIn: contactId,
        again: 'unauthenticated',
      },
      'a send that met another call fails the job as operation_in_progress with the link unsent, and the run after sends it once',
    );
  },

  async 'the engine runs a job whose send met another call again by itself, logging no fault, and that run sends the link once'({ h, expect }) {
    const engine = engineOf(h);
    const { contactId, email, slug } = await signedInMember(h, expect, 'Ada Lovelace');
    const events = linkEvents(h, false);
    const mark = h.fakes.email.sent.length;
    const from = h.unexpectedErrors.length;
    let linkId = '';
    let eventId = '';
    let meanwhile: unknown = null;
    let said: string[] = [];
    try {
      const admin = await holdConversations(h, contactId);
      said = admin.said;
      try {
        const resent = await done(expect, rest(h, ADMIN), M.LinksResend, { contactId }, "resending Ada's link");
        expect.equal(resent.purpose, 'sign-in', 'Ada signed in before, so her link is a sign-in link');
        linkId = await newestLink(h, contactId, 'sign-in');
        if (await admin.force(linkId)) {
          for (const until = Date.now() + 20_000; Date.now() < until; ) {
            eventId = events.seen.find((e) => e.recordId === linkId)?.eventId ?? '';
            if (eventId !== '' && engine.relay.deliveries(eventId) >= 2) break;
            await sleep(20);
          }
        }
        meanwhile = { deliveries: eventId === '' ? 0 : engine.relay.deliveries(eventId), row: await linkRow(h, linkId), emails: mailsTo(h, email, mark).length };
      } finally {
        await admin.end();
      }
    } finally {
      events.stop();
    }
    await settle(h);
    const link = emailedLink(h, email, mark);
    const row = await linkRow(h, linkId);
    expect.equal(
      {
        said,
        meanwhile,
        after: { emails: mailsTo(h, email, mark).length, marked: row !== null && row.sentAt !== null, hashOfEmailedSecret: link !== null && row?.hash === sha256(link) },
        faults: jobFaults(h, from),
        ...(await useTwice(h, slug, link)),
      },
      {
        said: [],
        meanwhile: { deliveries: 2, row: { sentAt: null, hash: null, used: false }, emails: 0 },
        after: { emails: 1, marked: true, hashOfEmailedSecret: true },
        faults: [],
        signIn: contactId,
        again: 'unauthenticated',
      },
      'the engine runs the job that gave way again with no fault logged, and that run sends the link once',
    );
  },

  async 'a link whose message conversations.send keeps blocked (email Do Not Disturb) stays unsent, and a fresh one after it is lifted goes and signs in once'({ h, expect }) {
    const cy = await cast(h, expect, 'Cy');
    const email = cy.email ?? '';
    await openPortal(h, expect);
    const slug = (await portalOf(h, expect)).slug;
    const dnd = async (on: boolean) => done(expect, rest(h, OWNER), CT.DndSet, { id: cy.id, channels: ['email'], on }, `${on ? 'turning on' : 'turning off'} Cy's email Do Not Disturb`);
    const events = linkEvents(h, true);
    const ask = async (how: 'invite' | 'resend', purpose: 'invite' | 'sign-in') => {
      if (how === 'invite') await done(expect, rest(h, ADMIN), M.MembersInvite, { contactIds: [cy.id] }, 'inviting Cy');
      else {
        await h.clock.advance(61_000);
        await done(expect, rest(h, ADMIN), M.LinksResend, { contactId: cy.id }, "resending Cy's link");
      }
      await engineOf(h).settle();
      const linkId = await newestLink(h, cy.id, purpose);
      const event = events.seen.find((e) => e.recordId === linkId);
      if (!event) throw new Error(`the relay published no ${LINK_REQUESTED} for Cy's ${purpose} link`);
      const mark = h.fakes.email.sent.length;
      const answer = await hand(h, event);
      await settle(h);
      const { rows } = await h.pools.admin.query<{ status: string; status_detail: string | null; status_reason: string | null }>(
        'SELECT status, status_detail, status_reason FROM messages WHERE contact_id = $1 ORDER BY at DESC, id DESC LIMIT 1',
        [cy.id],
      );
      const message = rows[0];
      return { linkId, answer: answer.ok ? (answer.data as { sent: boolean; skipped: string | null }) : answer.error, row: await linkRow(h, linkId), message, link: emailedLink(h, email, mark), emails: mailsTo(h, email, mark).length };
    };
    const blocked = (seen: Awaited<ReturnType<typeof ask>>) => ({
      answer: seen.answer,
      words: seen.message?.status_detail ?? seen.message?.status_reason ?? null,
      message: seen.message?.status,
      row: seen.row,
      emails: seen.emails,
    });
    let out: unknown;
    try {
      await dnd(true);
      const invite = await ask('invite', 'invite');
      await dnd(false);
      const inviteAgain = await ask('resend', 'invite');
      const joined = await useTwice(h, slug, inviteAgain.link, PASSWORD);
      await dnd(true);
      const signIn = await ask('resend', 'sign-in');
      await dnd(false);
      const signInAgain = await ask('resend', 'sign-in');
      const signedIn = await useTwice(h, slug, signInAgain.link);
      out = {
        invite: blocked(invite),
        inviteAfter: { answer: inviteAgain.answer, marked: inviteAgain.row?.sentAt !== null, hash: inviteAgain.link !== null && inviteAgain.row?.hash === sha256(inviteAgain.link), emails: inviteAgain.emails, ...joined },
        signIn: blocked(signIn),
        signInAfter: { answer: signInAgain.answer, marked: signInAgain.row?.sentAt !== null, hash: signInAgain.link !== null && signInAgain.row?.hash === sha256(signInAgain.link), emails: signInAgain.emails, ...signedIn },
        words: { invite: blocked(invite).words, signIn: blocked(signIn).words },
        linkIds: { invite: invite.linkId, signIn: signIn.linkId, inviteAgain: inviteAgain.linkId, signInAgain: signInAgain.linkId },
      };
    } finally {
      events.stop();
    }
    const engineTook = await released(h);
    const o = out as { words: { invite: string | null; signIn: string | null }; linkIds: Record<string, string> };
    const blockedAs = (linkId: string, words: string | null) => ({ answer: { linkId, sent: false, skipped: words }, words, message: 'blocked', row: { sentAt: null, hash: null, used: false }, emails: 0 });
    expect.equal(
      { ...(out as Record<string, unknown>), engineTook, wordsSayDnd: [/Do Not Disturb/.test(o.words.invite ?? ''), /Do Not Disturb/.test(o.words.signIn ?? '')] },
      {
        invite: blockedAs(o.linkIds['invite'] ?? '', o.words.invite),
        inviteAfter: { answer: { linkId: o.linkIds['inviteAgain'], sent: true, skipped: null }, marked: true, hash: true, emails: 1, signIn: cy.id, again: 'unauthenticated' },
        signIn: blockedAs(o.linkIds['signIn'] ?? '', o.words.signIn),
        signInAfter: { answer: { linkId: o.linkIds['signInAgain'], sent: true, skipped: null }, marked: true, hash: true, emails: 1, signIn: cy.id, again: 'unauthenticated' },
        words: o.words,
        linkIds: o.linkIds,
        engineTook: 'taken',
        wordsSayDnd: [true, true],
      },
      "a blocked message leaves its link unsent with the block's words, and a fresh link after Do Not Disturb is lifted goes and signs in once",
    );
  },

  async 'a link that goes is marked sent under its emailed secret and signs in once'({ h, expect }) {
    const cy = await cast(h, expect, 'Cy');
    const email = cy.email ?? '';
    await openPortal(h, expect);
    const slug = (await portalOf(h, expect)).slug;
    const mark = h.fakes.email.sent.length;
    await done(expect, rest(h, ADMIN), M.MembersInvite, { contactIds: [cy.id] }, 'inviting Cy');
    await settle(h);
    const link = emailedLink(h, email, mark);
    const linkId = await newestLink(h, cy.id, 'invite');
    const row = await linkRow(h, linkId);
    const used = await useTwice(h, slug, link, PASSWORD);
    expect.equal(
      {
        emails: mailsTo(h, email, mark).length,
        marked: row !== null && row.sentAt !== null,
        hashOfEmailedSecret: link !== null && row?.hash === sha256(link),
        ...used,
        usedAfter: (await linkRow(h, linkId))?.used ?? null,
      },
      { emails: 1, marked: true, hashOfEmailedSecret: true, signIn: cy.id, again: 'unauthenticated', usedAfter: true },
      "Cy's invite is marked sent under its emailed secret and signs her in once",
    );
  },
};

export default checks;
