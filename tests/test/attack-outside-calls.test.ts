// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { defineTool, type AnyTool } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as z from 'zod';
import { boot, defaultTools, type Harness, type Outcome } from '../src/index.ts';
import { OWNER, buy, established, ok, rest, topUp } from './attack-phone.ts';
import { FIXTURE_TABLE } from './fixture-tools.ts';

const COMMON = {
  caps: {},
  spends: false,
  principals: ['user'],
  sensitive: false,
  consent: false,
  exposure: 'all',
  copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
} as const;

const probes = (): AnyTool[] => [
  defineTool({
    ...COMMON,
    name: 'probe.where',
    title: 'Where the call runs',
    description: 'Answers the Sub-account the call runs in.',
    input: z.object({}),
    output: z.object({ at: z.string().nullable() }),
    scope: 'sub-account',
    tables: [],
    actionClass: 'read',
    undo: { none: 'Reads change nothing.' },
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: (_input, context) => Promise.resolve({ at: context.tenant.subAccountId }),
  }),
  defineTool({
    ...COMMON,
    name: 'probe.outside-enter',
    title: 'Ask where, from outside work, in a Sub-account',
    description: 'Its outside work calls probe.where in the Sub-account it names, and answers what that answered.',
    input: z.object({ target: z.string() }),
    output: z.object({ at: z.string().nullable(), refused: z.string().nullable(), message: z.string().nullable() }),
    scope: 'either',
    tables: [FIXTURE_TABLE],
    actionClass: 'irreversible',
    undo: { none: 'It changes nothing.' },
    permission: { module: 'contacts', action: 'edit' },
    calls: ['probe.where'],
    examples: [{ target: randomUUID() }],
    handler: async (input, context) => {
      const out = await context.outside((tools) => tools.call('probe.where', {}, { subAccountId: input.target }));
      context.activity.keep();
      return out.ok ? { at: (out.data as { at: string | null }).at, refused: null, message: null } : { at: null, refused: out.error.code, message: out.error.message };
    },
  }),
];

let h: Harness;
beforeAll(async () => {
  h = await topUp(await established(await boot({ tools: (deps) => [...defaultTools(deps), ...probes()] })));
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function enter(who: string, place: string | null, target: string): Promise<unknown> {
  const out = await rest(h, who, place).call('probe.outside-enter', { target });
  return out.ok ? out.data : { call: out.error.code, message: out.error.message };
}
const id = (name: string) => h.world.subAccount(name).id;
const nothing = randomUUID();

describe('a call from outside work into a named Sub-account', () => {
  it("from Account scope, a Sub-account in the caller's reach is entered; one outside it (not in their chosen reach, another Account's Sub-account, another Account's only Brand) answers not_found, as an id naming nothing does", async () => {
    const reached = await enter('Sam', null, id('Acme'));
    const answers = {
      notChosen: await enter('Sam', null, id('Birch')),
      otherAccount: await enter(OWNER, null, id('Kestrel')),
      otherBrand: await enter(OWNER, null, id('Juniper')),
      nothing: await enter(OWNER, null, nothing),
    };
    expect({ reached, ...answers, allAlike: new Set(Object.values(answers).map((a) => JSON.stringify(a))).size === 1 }).toEqual({
      reached: { at: id('Acme'), refused: null, message: null },
      notChosen: answers.nothing,
      otherAccount: answers.nothing,
      otherBrand: answers.nothing,
      nothing: { at: null, refused: 'not_found', message: 'Not found.' },
      allAlike: true,
    });
  }, 300_000);

  it("from a Sub-account session, outside work naming a sibling Sub-account answers not_found, as an id naming nothing does; its own Sub-account is entered", async () => {
    const own = await enter(OWNER, 'Acme', id('Acme'));
    const sibling = await enter(OWNER, 'Acme', id('Birch'));
    const none = await enter(OWNER, 'Acme', nothing);
    expect({ own, sibling, none }).toEqual({ own: { at: id('Acme'), refused: null, message: null }, sibling: none, none: { at: null, refused: 'not_found', message: 'Not found.' } });
  }, 300_000);
});

describe("phone-numbers.move opening the target's carrier account (phone.carrier-accounts.open)", () => {
  function countCarrier(): { opened: () => number; moved: () => number } {
    const port = h.fakes.carrierProvider;
    const counts = { opened: 0, moved: 0 };
    const open = port.openAccount.bind(port);
    const move = port.move.bind(port);
    port.openAccount = (...args) => ((counts.opened += 1), open(...args));
    port.move = (...args) => ((counts.moved += 1), move(...args));
    return { opened: () => counts.opened, moved: () => counts.moved };
  }
  const client = async (): Promise<string> => ok<{ id: string }>(await rest(h, OWNER, null).call('clients.create', { name: `Northside ${randomUUID().slice(0, 6)}`, timeZone: 'Europe/London' }), 'adding a client').id;

  it("an Admin whose own Role in the target lacks Phone's settings moves a number there, where no carrier account is yet: refused on toSubAccountId before the carrier is asked", async () => {
    const n = await buy(h, 'Acme');
    const target = await client();
    const admin = h.world.user('Admin of Harbor');
    await h.pools.migrator.query(`INSERT INTO sub_account_user_roles (sub_account_id, account_id, user_id, built_in) VALUES ($1, $2, $3, 'user')`, [target, admin.accountId, admin.id]);
    const carrier = countCarrier();
    const moved: Outcome = await rest(h, 'Admin of Harbor', null).call('phone-numbers.move', { id: n.id, toSubAccountId: target });
    expect({
      code: moved.ok ? 'ok' : moved.error.code,
      field: moved.ok ? null : moved.error.fields?.[0]?.path ?? null,
      says: moved.ok ? null : /has no carrier account yet/.test(moved.error.message),
      opened: carrier.opened(),
      moved: carrier.moved(),
    }).toEqual({ code: 'invalid_input', field: 'toSubAccountId', says: true, opened: 0, moved: 0 });
  }, 300_000);

  it('a move into a Sub-account outside reach answers as one into an id naming nothing', async () => {
    const n = await buy(h, 'Acme');
    const say = (out: Outcome) => (out.ok ? 'ok' : `${out.error.code}: ${out.error.message}`);
    const kestrel = await rest(h, OWNER, null).call('phone-numbers.move', { id: n.id, toSubAccountId: id('Kestrel') });
    const none = await rest(h, OWNER, null).call('phone-numbers.move', { id: n.id, toSubAccountId: nothing });
    expect(say(kestrel)).toBe(say(none));
  }, 300_000);

  it('opened again, the carrier account is kept: one opening at the carrier, and one entry', async () => {
    const carrier = countCarrier();
    const cedar = rest(h, OWNER, 'Cedar');
    const first = await cedar.call('phone.carrier-accounts.open', {});
    const again = await cedar.call('phone.carrier-accounts.open', {});
    expect({
      first: first.ok ? 'ok' : first.error.code,
      again: again.ok ? 'ok' : again.error.code,
      sameAccount: first.ok && again.ok && (first.data as { account: string }).account === (again.data as { account: string }).account,
      opened: carrier.opened(),
      entries: (await entries('phone.carrier-accounts.open', id('Cedar'))).length,
    }).toEqual({ first: 'ok', again: 'ok', sameAccount: true, opened: 1, entries: 1 });
  }, 300_000);

  it("the carrier account's opening is an irreversible entry of its own in the target, and the move's entry stays reversible", async () => {
    const target = await client();
    const n = await buy(h, 'Acme');
    const moved = await rest(h, OWNER, null).call('phone-numbers.move', { id: n.id, toSubAccountId: target });
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    const opened = await entries('phone.carrier-accounts.open', target);
    const move = moved.ok ? moved.operation?.entryId : undefined;
    const { rows } = await h.pools.admin.query<{ action_class: string }>('SELECT action_class FROM activity_log WHERE id = $1', [move]);
    expect({ opened: opened.map((e) => e.action_class), apart: opened.every((e) => e.id !== move), move: rows[0]?.action_class }).toEqual({ opened: ['irreversible'], apart: true, move: 'reversible' });
  }, 300_000);
});

async function entries(action: string, subAccountId: string): Promise<{ id: string; action_class: string }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; action_class: string }>('SELECT id, action_class FROM activity_log WHERE action = $1 AND sub_account_id = $2', [action, subAccountId]);
  return rows;
}

