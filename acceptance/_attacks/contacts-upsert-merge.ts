// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import { holdWrite } from '../../tests/src/hold.ts';
import { allDay, calendar, freshDay, instant, resource } from '../_support/calendars.ts';
import { castAccount } from '../_support/channels.ts';
import { usd } from '../_support/money.ts';
import { P, oneTime, paymentAccount, product } from '../_support/payments.ts';
import { ADMIN, OWNER, done, rest } from '../_support/steps.ts';
import { visitorDriver, widgetKey } from '../_support/visitor-chat.ts';
import * as C from '../contracts/contacts.ts';

const LONDON = 'Europe/London';
const WIDGET = 'Acme chat widget';
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const said = (o: Outcome) => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const tag = () => randomUUID().slice(0, 6);

const page = (h: Harness): Driver => h.anonymous('Harbor Digital', 'Acme').driver('rest');

interface Person {
  b: string;
  k: string;
  email: string;
  first: string;
}

async function twoRecords(h: Harness, expect: Expect, first: string): Promise<Person> {
  const email = `${first.toLowerCase()}.${tag()}@example.com`;
  const b = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: first, lastName: 'Achterberg', email }, `adding ${first}`);
  const k = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: first, lastName: 'Achterberg-Lind', email: `${first.toLowerCase()}.lind.${tag()}@example.com` }, `adding ${first}'s other record`);
  return { b: b.id, k: k.id, email, first };
}

interface Visit {
  send: (operationId: string) => Promise<Outcome>;
  landed: (answer: Outcome) => Promise<{ contactId: string | null; also?: Record<string, unknown> }>;
}

type Page = (h: Harness, expect: Expect) => Promise<(person: Person) => Promise<Visit>>;

const name = (person: Person, id: string | null) => (id === person.k ? 'kept' : id === person.b ? 'merged away' : id);

async function resent(visit: Visit, operationId: string, first: Outcome): Promise<{ answer: Outcome; gaveWay: number }> {
  let answer = first;
  let gaveWay = 0;
  while (!answer.ok && answer.error.code === 'operation_in_progress' && gaveWay < 3) {
    gaveWay++;
    await pause(250);
    answer = await visit.send(operationId);
  }
  return { answer, gaveWay };
}

async function waitsOnTheHeld(h: Harness): Promise<boolean> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_stat_activity w WHERE w.datname = current_database() AND w.wait_event_type = 'Lock' AND w.wait_event IS DISTINCT FROM 'advisory'
        AND EXISTS (SELECT 1 FROM pg_stat_activity m WHERE m.pid = ANY (pg_blocking_pids(w.pid)) AND m.wait_event = 'advisory')`,
  );
  return (rows[0]?.n ?? 0) > 0;
}

export interface Round {
  how: string;
  waited?: boolean;
  first: string;
  answer: string;
  gaveWay: number;
  merge: string;
  on: string | null;
  also?: Record<string, unknown>;
}

async function finish(person: Person, visit: Visit, operationId: string, how: string, first: Outcome, merge: Outcome, waited?: boolean): Promise<Round> {
  const { answer, gaveWay } = await resent(visit, operationId, first);
  const { contactId, also } = await visit.landed(answer);
  return { how, ...(waited === undefined ? {} : { waited }), first: said(first), answer: said(answer), gaveWay, merge: said(merge), on: name(person, contactId), ...(also ? { also } : {}) };
}

async function heldRound(h: Harness, person: Person, visit: Visit): Promise<Round> {
  const operationId = randomUUID();
  const hold = await holdWrite(h, 'activity_log', { action: 'contacts.merge.apply' });
  let waited = false;
  let first: Outcome | null = null;
  let merge: Outcome | null = null;
  try {
    const merging = rest(h, OWNER).call('contacts.merge.apply', { keepId: person.k, mergeId: person.b });
    await hold.reached('the merge');
    const answered = { yet: false };
    const sending = visit.send(operationId);
    const mark = () => {
      answered.yet = true;
    };
    void sending.then(mark, mark);
    for (const until = Date.now() + 10_000; Date.now() < until && !waited && !answered.yet; ) {
      waited = await waitsOnTheHeld(h);
      if (!waited) await pause(20);
    }
    await hold.release();
    [first, merge] = await Promise.all([sending, merging]);
  } finally {
    await hold.release();
  }
  return finish(person, visit, operationId, 'held', first, merge, waited);
}

async function firedRound(h: Harness, person: Person, visit: Visit, offset: number): Promise<Round> {
  const operationId = randomUUID();
  const [first, merge] = await Promise.all([
    pause(Math.max(offset, 0)).then(() => visit.send(operationId)),
    pause(Math.max(-offset, 0)).then(() => rest(h, OWNER).call('contacts.merge.apply', { keepId: person.k, mergeId: person.b })),
  ]);
  return finish(person, visit, operationId, String(offset), first, merge);
}

const OFFSETS = [0, 15, -15, 40, 80, -60, 150, 300] as const;
const HELD_ROUNDS = 2;

async function rounds(h: Harness, expect: Expect, ready: Page, who: string): Promise<{ rounds: string }> {
  const visit = await ready(h, expect);
  const out: Round[] = [];
  for (const [i, offset] of OFFSETS.entries()) {
    const person = await twoRecords(h, expect, `${who}${i}`);
    out.push(await firedRound(h, person, await visit(person), offset));
  }
  for (let i = 0; i < HELD_ROUNDS; i++) {
    const person = await twoRecords(h, expect, `${who}h${i}`);
    out.push(await heldRound(h, person, await visit(person)));
  }
  return { rounds: JSON.stringify(out) };
}

async function driven(h: Harness, expect: Expect, ready: Page, who: string): Promise<{ round: string }> {
  const visit = await ready(h, expect);
  const person = await twoRecords(h, expect, who);
  return { round: JSON.stringify(await heldRound(h, person, await visit(person))) };
}

const form: Page = async (h, expect) => {
  const made = expect.done<{ id: string }>(
    await rest(h, ADMIN).call('sites.forms.create', {
      name: `Free consultation ${tag()}`,
      fields: [
        { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
        { key: 'city', label: 'City', type: 'text', mapTo: 'contact.city' },
      ],
    }),
    'a form',
  );
  expect.done(await rest(h, ADMIN).call('sites.forms.update', { id: made.id, publish: true }), 'publishing the form');
  return async (person) => {
    const city = `Leiden ${tag()}`;
    return {
      send: (operationId) => page(h).call('sites.forms.submit', { formId: made.id, answers: { email: person.email, city } }, { operationId }),
      landed: async (answer) => {
        if (!answer.ok) return { contactId: null };
        const id = (answer.data as { submissionId: string }).submissionId;
        const { rows } = await h.pools.admin.query<{ c: string | null }>('SELECT contact_id::text AS c FROM sites_submissions WHERE id = $1', [id]);
        const kept = await rest(h, OWNER).call('contacts.get', { id: person.k });
        return { contactId: rows[0]?.c ?? null, also: { keptTookTheCity: kept.ok && (kept.data as { city: string | null }).city === city } };
      },
    };
  };
};

const booking: Page = async (h, expect) => {
  const room = await resource(h, expect, `Consulting room ${tag()}`, LONDON, allDay(LONDON));
  const cal = await calendar(h, expect, `First consultation ${tag()}`, { timeZone: LONDON, resources: { pick: 'all', resourceIds: [room.id] } });
  return async (person) => {
    const start = instant(freshDay(), '10:00', LONDON);
    return {
      send: (operationId) => page(h).call('calendars.bookings.create', { calendarId: cal.id, start, person: { firstName: person.first, lastName: 'Achterberg', email: person.email } }, { operationId }),
      landed: async (answer) => {
        if (!answer.ok) return { contactId: null };
        const id = (answer.data as { id: string }).id;
        const { rows } = await h.pools.admin.query<{ c: string | null }>('SELECT contact_id::text AS c FROM bookings WHERE id = $1', [id]);
        return { contactId: rows[0]?.c ?? null };
      },
    };
  };
};

const checkout: Page = async (h, expect) => {
  await paymentAccount(h, expect);
  const sold = await product(h, expect, { name: `Consultation pack ${tag()}`, oneTime: usd(30), monthly: null });
  return async (person) => {
    const started = expect.done<{ id: string }>(await page(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(sold).id, quantity: 1 }] }), 'a checkout started with no buyer');
    const before = (await h.pools.admin.query<{ c: string | null }>('SELECT contact_id::text AS c FROM payments.checkouts WHERE id = $1', [started.id])).rows[0];
    const charges = h.fakes.payments.sent.length;
    return {
      send: (operationId) => page(h).call('payments.checkouts.complete', { id: started.id, card: P.FAKE_CARD, customer: { email: person.email, firstName: person.first } }, { operationId }),
      landed: async (answer) => {
        const { rows } = await h.pools.admin.query<{ c: string | null }>(
          'SELECT o.contact_id::text AS c FROM payments.orders o JOIN payments.checkouts k ON k.sub_account_id = o.sub_account_id AND k.order_id = o.id WHERE k.id = $1',
          [started.id],
        );
        return { contactId: answer.ok ? (rows[0]?.c ?? null) : null, also: { startedWithNoContact: before?.c === null, charges: h.fakes.payments.sent.length - charges } };
      },
    };
  };
};

const chat: Page = async (h, expect) => {
  const widget = await castAccount(h, expect, WIDGET);
  const key = await widgetKey(h, WIDGET);
  return async (person) => {
    const opened = expect.done<{ visitorToken: string }>(await visitorDriver(h).call('live-chat.visitor.open', { widgetKey: key }), 'the visitor opening the widget');
    const body = `Do you have a consultation free next week? (${tag()})`;
    return {
      send: (operationId) => visitorDriver(h).call('live-chat.visitor.details', { widgetKey: key, visitorToken: opened.visitorToken, name: `${person.first} Achterberg`, email: person.email }, { operationId }),
      landed: async (answer) => {
        if (!answer.ok) return { contactId: null };
        expect.done(await visitorDriver(h).call('live-chat.visitor.write', { widgetKey: key, visitorToken: opened.visitorToken, body }), 'the first message');
        const on = (await h.pools.admin.query<{ c: string }>('SELECT c.contact_id::text AS c FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id WHERE m.body = $1', [body])).rows[0]?.c ?? null;
        const handles = await h.pools.admin.query<{ c: string }>('SELECT contact_id::text AS c FROM channel_handles WHERE channel_account_id = $1 AND contact_id = ANY ($2::uuid[])', [widget.id, [person.b, person.k]]);
        const chats = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM conversations WHERE contact_id = ANY ($1::uuid[])', [[person.b, person.k]]);
        const other =
          on === null || on === person.b || on === person.k
            ? {}
            : { chatOn: (await h.pools.admin.query<{ who: unknown }>('SELECT jsonb_build_object(\'firstName\', first_name, \'email\', email) AS who FROM contacts WHERE id = $1', [on])).rows[0]?.who ?? null };
        return { contactId: on, also: { chats: chats.rows[0]?.n ?? 0, handle: handles.rows.map((r) => name(person, r.c)), ...other } };
      },
    };
  };
};

const checks: AttackChecks = {
  async 'a form submitted while a merge of the Contact holding its email is held'({ h, expect }) {
    return driven(h, expect, form, 'Maren');
  },
  async 'a form submitted at once with the merge, over rounds'({ h, expect }) {
    return rounds(h, expect, form, 'Silke');
  },
  async 'a booking made while a merge of the Contact holding its email is held'({ h, expect }) {
    return driven(h, expect, booking, 'Tove');
  },
  async 'a booking made at once with the merge, over rounds'({ h, expect }) {
    return rounds(h, expect, booking, 'Liv');
  },
  async 'a checkout paid while a merge of the Contact holding its email is held'({ h, expect }) {
    return driven(h, expect, checkout, 'Wiebke');
  },
  async 'a checkout paid at once with the merge, over rounds'({ h, expect }) {
    return rounds(h, expect, checkout, 'Anouk');
  },
  async 'a chat started while a merge of the Contact holding its email is held'({ h, expect }) {
    return driven(h, expect, chat, 'Femke');
  },
  async 'a chat started at once with the merge, over rounds'({ h, expect }) {
    return rounds(h, expect, chat, 'Saskia');
  },
};

export default checks;
