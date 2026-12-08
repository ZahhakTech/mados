// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { AI } from '../_support/ai-gateway.ts';
import { K, NO_CREATE, allDay, calendar, oneUser, workHours } from '../_support/calendars.ts';
import { channelAccount } from '../_support/messaging.ts';
import { OWNER, P, USER, account, as, fresh, only } from '../_support/platform.ts';
import { N, dental } from '../_support/setup.ts';
import { M, draft, page } from '../_support/marketing.ts';
import { ADMIN, ada, approvalOf, approve, call, done, rest, withRole } from '../_support/steps.ts';

const said = (o: Outcome) => JSON.stringify(o).slice(0, 400);

async function withScript<T>(h: Harness, expect: Expect, scopes: string[], fn: (scriptId: string) => Promise<T>): Promise<T> {
  const s = await done(expect, account(h, OWNER), P.ScriptCreate, { name: fresh('bearer'), source: 'app.ready();', scopes, hosts: [], slots: [] }, `publishing a script with ${scopes.join(', ')}`);
  try {
    return await fn(s.id);
  } finally {
    await done(expect, account(h, OWNER), P.ScriptSwitches, { id: s.id, on: false }, 'turning the script off');
  }
}

const dataOf = <T>(o: Outcome, what: string): T => {
  if (!o.ok) throw new Error(`${what}: ${said(o)}`);
  return o.data as T;
};

const resultOf = <T>(o: Outcome, what: string): T => {
  const { result } = dataOf<{ result?: T }>(o, what);
  if (result === undefined) throw new Error(`${what}: no result: ${said(o)}`);
  return result;
};

type Booked = { id: string; selfService: { token: string; link: string } | null };

let booked = 0;

export async function bookedBySam(h: Harness, expect: Expect) {
  await workHours(h, expect, USER, allDay('UTC'));
  const cal = await calendar(h, expect, `Self-service ${randomUUID().slice(0, 6)}`, { timeZone: 'UTC', assignment: oneUser(h, USER) });
  const start = new Date(Math.ceil((h.clock.now() + 2 * 86_400_000) / 1_800_000) * 1_800_000 + ++booked * 3_600_000).toISOString();
  const contact = await ada(h, expect);
  const booking = await done(expect, rest(h, USER), K.BookingCreate, { calendarId: cal.id, contactId: contact.id, start }, 'Sam booking Ada');
  expect.ok(booking.selfService !== null, 'Sam, who may change bookings, is given its self-service link');
  const listInput = { filter: 'all', calendarIds: [cal.id] };
  const listed = (data: { bookings: Booked[] }) => {
    const row = data.bookings.find((b) => b.id === booking.id);
    return row === undefined ? 'not listed' : row.selfService;
  };
  return { booking, listInput, listed };
}

const checks: AttackChecks = {
  "a booking's self-service link is answered only to someone who may change bookings": async ({ h, expect }) => {
    const { booking, listInput, listed } = await bookedBySam(h, expect);
    const viewOnly = await withRole(h, USER, NO_CREATE, async () => ({
      get: dataOf<Booked>(await rest(h, USER).call('calendars.bookings.get', { id: booking.id }), 'Sam reading it on a view-only Role').selfService,
      list: listed(dataOf(await rest(h, USER).call('calendars.bookings.list', listInput), 'Sam listing bookings on a view-only Role')),
    }));
    expect.equal(viewOnly, { get: null, list: null }, 'Sam on a Role that may only view Calendars gets no self-service link from bookings.get or bookings.list');
    const owner = dataOf<Booked>(await rest(h, OWNER).call('calendars.bookings.get', { id: booking.id }), 'the Owner reading it').selfService;
    expect.equal(owner, booking.selfService, 'the Owner gets the link and its token');
  },

  "a booking's self-service link is never answered to code acting for a User": async ({ h, expect }) => {
    const { booking, listInput, listed } = await bookedBySam(h, expect);
    const throughCode = await withScript(h, expect, ['calendars.view', 'contacts.view'], async (scriptId) => ({
      get: resultOf<Booked>(await call(as(h, USER), P.ScriptToolCall, { scriptId, name: 'calendars.bookings.get', input: { id: booking.id } }), 'the script reading it').selfService,
      list: listed(resultOf(await call(as(h, USER), P.ScriptToolCall, { scriptId, name: 'calendars.bookings.list', input: listInput }), 'the script listing bookings')),
    }));
    expect.equal(throughCode, { get: null, list: null }, 'a script acting for Sam, who may change bookings, gets no self-service link');
  },

  "a Routine's webhook secret is answered only to staff who may change Routines": async ({ h, expect }) => {
    const sam = rest(h, USER);
    const routine = await done(expect, sam, AI.RoutineCreate, { name: fresh('hooked'), task: 'Welcome the Contact.', grant: { tools: ['contacts.get'] } }, 'Sam making a Routine');
    const set = await call(sam, AI.RoutineTriggersSet, { id: routine.id, triggers: [{ kind: 'webhook' }] });
    const secret = dataOf<{ webhook: { secret: string | null } | null }>(set, 'giving it a webhook address').webhook?.secret ?? null;
    expect.ok(typeof secret === 'string' && secret !== '', `Sam, who may change Routines, is given its secret: ${said(set)}`);
    type Hooked = { id: string; webhook: { secret: string | null } | null };
    const secretOf = (r: Hooked | undefined) => (r === undefined ? 'not listed' : r.webhook === null ? 'no webhook' : r.webhook.secret);
    const readBoth = async () => ({
      get: secretOf(dataOf<Hooked>(await sam.call('routines.get', { id: routine.id }), 'reading the Routine')),
      list: secretOf(dataOf<{ routines: Hooked[] }>(await sam.call('routines.list', {}), 'listing Routines').routines.find((r) => r.id === routine.id)),
    });
    const viewOnly = await withRole(h, USER, only({ ai: ['view'], contacts: ['view'] }), readBoth);
    expect.equal(viewOnly, { get: null, list: null }, 'Sam on a Role that may only view AI gets no webhook secret from routines.get or routines.list');
    expect.equal(await readBoth(), { get: secret, list: secret }, 'back on his own Role he reads it again');
  },

  "a share link's token never reaches the Activity log": async ({ h, expect }) => {
    const snap = await dental(h, expect);
    const shared = await done(expect, account(h), N.ShareLinkCreate, { id: snap.id }, "sharing 'Dental starter' by link");
    const { rows } = await h.pools.admin.query<{ after: unknown }>('SELECT after FROM activity_log_lines WHERE record_id = $1', [shared.id]);
    const logged = JSON.stringify(rows);
    expect.ok(rows.length > 0, 'the share is in the Activity log');
    expect.ok(!logged.includes(shared.token), `no line holds the link's token: ${logged.slice(0, 400)}`);
    expect.ok(rows.every((r) => JSON.stringify((r.after as { token?: unknown } | null)?.token ?? { $secret: true }) === '{"$secret":true}'), `each line shows the token as a secret: ${logged.slice(0, 400)}`);
  },

  "code acting for a User who may manage the phone system gets no port-out PIN": async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    const own = await rest(h, ADMIN).call('phone-numbers.port-out-pin', { id: main.id });
    expect.ok(own.ok && typeof (own.data as { pin?: unknown }).pin === 'string', `Acme's Admin asking himself is shown the PIN: ${said(own)}`);
    const pin = await withScript(h, expect, ['phone.view', 'phone.manage-settings'], async (scriptId) => {
      const input = { scriptId, name: 'phone-numbers.port-out-pin', input: { id: main.id } };
      const asked = await call(as(h, ADMIN), P.ScriptToolCall, input);
      if (asked.ok) return resultOf<{ pin: unknown }>(asked, 'the script asking for the PIN').pin;
      const approvalId = approvalOf(expect, asked, 'the script asking for the PIN while the Admin runs it');
      await approve(h, expect, approvalId, ADMIN);
      const ran = await call(as(h, ADMIN), P.ScriptToolCall, input, { approvalId });
      return resultOf<{ pin: unknown }>(ran, 'the approved call').pin;
    });
    expect.equal(pin, null, 'the script gets no PIN');
  },

  "a Campaign's review link is answered to a person who may make one, and never to code": async ({ h, expect }) => {
    const { account: social } = await page(h, expect);
    const post = await draft(h, expect, { accountIds: [social.id], text: fresh('For the outside reviewer') });
    const email = `reviewer.${randomUUID().slice(0, 8)}@example.com`;
    const sams = await call(rest(h, USER), M.LinkCreate, { id: post.id, email });
    expect.ok(sams.ok && typeof (sams.data as { url?: unknown }).url === 'string', `Sam making a review link is given its url: ${said(sams)}`);
    const url = await withScript(h, expect, ['marketing.view', 'marketing.create'], async (scriptId) => {
      const made = await call(as(h, USER), P.ScriptToolCall, { scriptId, name: 'campaigns.review-links.create', input: { id: post.id, email: `code.${email}` } });
      return resultOf<{ url: unknown }>(made, 'the script making a review link').url;
    });
    expect.equal(url, null, 'a script acting for Sam gets no review link url');
  },
};

export default checks;
