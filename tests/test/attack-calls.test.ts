// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findProviderConnection } from '@mados/db';
import { newId, type TenantContext } from '@mados/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import {
  EVENTS,
  OWNER,
  accepted,
  approvalOf,
  approve,
  badSignaturesAreRefused,
  bootCalls,
  call,
  cityOf,
  code,
  connect,
  contact,
  cyclesAreRefused,
  deliver,
  entries,
  erased,
  event,
  eventIdsAreTheirConnections,
  events,
  eventsReachOnlyProviderTools,
  eventsReplay,
  failedNestedCallLeavesNothing,
  fresh,
  keysBindNestedIdsAcrossRetries,
  nestedCallAddsNoRight,
  nestedWritesShareOneEntryAndUndo,
  newHooks,
  ok,
  post,
  providerEntries,
  readsCallOnlyReads,
  refusalsLookAlike,
  rest,
  results,
  rotatedSecretIsRefused,
  said,
  sign,
  type CallHooks,
  type NestedResult,
} from './attack-calls.ts';

const hooks: CallHooks = newHooks();
let h: Harness;
beforeAll(async () => {
  h = await bootCalls(hooks);
});
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  delete hooks.find;
  delete hooks.ingress;
  delete hooks.caller;
});

const innerResults = (r: NestedResult | undefined): NestedResult[] => (r?.data as { results?: NestedResult[] } | undefined)?.results ?? [];

async function waitingApprovals(tool: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM approvals WHERE tool = $1 AND status = 'waiting'", [tool]);
  return Number(rows[0]?.n ?? 0);
}

describe('a nested call adds no right', () => {
  it('a User without the right is refused it through a tool they may call, on every staff surface', async () => {
    await nestedCallAddsNoRight(h);
  });

  it("a nested call stays in the caller's Sub-account: a Birch Contact named from Acme is missing and unchanged", async () => {
    const birch = await contact(h, 'Birch', { city: 'Birch city' });
    for (const d of h.as(OWNER, { subAccount: 'Acme' }).drivers) {
      const [nested] = results(await d.call('fx.wrap', { calls: [call('contacts.update', { id: birch, city: 'Reached' })] }), `over ${d.surface}`);
      expect(nested?.code, d.surface).toBe('not_found');
    }
    expect(await cityOf(h, birch)).toBe('Birch city');
  });

  it("an agent whose Grant lists only the outer tool is refused the nested one", async () => {
    const id = await contact(h, 'Acme', { city: 'Granted' });
    const agent = h.assistant(OWNER, { subAccount: 'Acme', tools: ['fx.wrap'] }).driver('mcp');
    const [nested] = results(await agent.call('fx.wrap', { calls: [call('contacts.update', { id, city: 'Beyond the Grant' })] }), 'the agent');
    expect(nested?.code).toBe('forbidden');
    expect(await cityOf(h, id)).toBe('Granted');
  });

  it('an agent reaching a sensitive tool through a nested call gets approval_required, and nothing is erased', async () => {
    const id = await contact(h);
    const agent = h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
    const before = await waitingApprovals('contacts.erase');
    const outcome = await agent.call('fx.wrap', { calls: [call('contacts.erase', { id })] });
    const [nested] = results(outcome, 'the agent');
    expect(nested?.code).toBe('approval_required');
    expect(await erased(h, id)).toBe(false);
    expect(await waitingApprovals('contacts.erase')).toBe(before + 1);
  });

  it('passed up, the approval lets exactly that nested call run once, on a retry with the same operation id', async () => {
    const id = await contact(h);
    const agent = h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
    const operationId = `erase-${newId()}`;
    const input = { calls: [call('contacts.erase', { id })], rethrow: true };
    const wraps = (await entries(h, 'fx.wrap')).length;
    const asked = await agent.call('fx.wrap', input, { operationId });
    const approvalId = approvalOf(asked);
    expect(await erased(h, id)).toBe(false);
    expect((await entries(h, 'fx.wrap')).length).toBe(wraps);
    await approve(h, approvalId);
    const done = await agent.call('fx.wrap', input, { operationId, approvalId });
    expect(results(done, 'the approved retry')[0]).toMatchObject({ ok: true });
    expect(await erased(h, id)).toBe(true);
    const written = (await entries(h, 'fx.wrap')).slice(wraps);
    expect(written).toHaveLength(1);
    expect(written[0]?.action_class).toBe('irreversible');
    const other = await contact(h);
    const again = await agent.call('fx.wrap', { calls: [call('contacts.erase', { id: other })], rethrow: true }, { operationId: `erase-${newId()}`, approvalId });
    expect(results(again, 'the used approval on another Contact')[0]).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await erased(h, other)).toBe(false);
  });

  it('passed up through two levels, the request is filed once where the call started, and the approved retry erases once', async () => {
    const id = await contact(h);
    const agent = h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
    const operationId = `two-levels-${newId()}`;
    const input = { calls: [call('fx.chain1', { calls: [call('contacts.erase', { id })], rethrow: true })], rethrow: true };
    const before = await waitingApprovals('contacts.erase');
    const approvalId = approvalOf(await agent.call('fx.wrap', input, { operationId }));
    expect(await waitingApprovals('contacts.erase')).toBe(before + 1);
    expect(await erased(h, id)).toBe(false);
    await approve(h, approvalId);
    const done = await agent.call('fx.wrap', input, { operationId, approvalId });
    expect(innerResults(results(done, 'the approved retry')[0])[0]).toMatchObject({ ok: true });
    expect(await erased(h, id)).toBe(true);
  });

  it('"assigned to me only" holds through a nested call: a Contact not assigned is missing', async () => {
    const id = await contact(h, 'Acme', { city: 'Not yours' });
    const owner = await h.tenant(OWNER, null);
    const role = await h.roles.create(owner, { name: `Assigned ${newId()}`, rights: { contacts: ['view', 'create', 'edit'], notes: ['view', 'create'] }, onlyAssigned: true });
    await h.roles.assign(owner, h.world.user('Kim').id, { roleId: role.id ?? '' });
    try {
      const [nested] = results(await rest(h, 'Kim').call('fx.wrap', { calls: [call('contacts.update', { id, city: 'Mine now' })] }), "Kim's fx.wrap");
      expect(nested?.code).toBe('not_found');
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Kim').id, { builtIn: 'user' });
    }
    expect(await cityOf(h, id)).toBe('Not yours');
  });

  it("an approval for one Contact's erase does not erase another through a nested call", async () => {
    const approved = await contact(h);
    const target = await contact(h);
    const agent = h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(await agent.call('fx.wrap', { calls: [call('contacts.erase', { id: approved })], rethrow: true }, { operationId: `a-${newId()}` }));
    await approve(h, approvalId);
    const swapped = await agent.call('fx.wrap', { calls: [call('contacts.erase', { id: target })], rethrow: true }, { operationId: `b-${newId()}`, approvalId });
    expect(code(swapped) === 'ok' ? results(swapped, 'swapped')[0]?.ok : false).not.toBe(true);
    expect(await erased(h, target)).toBe(false);
  });

  it("the approval of a sensitive outer call does not cover a sensitive nested one", async () => {
    const id = await contact(h);
    const agent = h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
    const input = { calls: [call('contacts.erase', { id })] };
    const operationId = `outer-${newId()}`;
    const approvalId = approvalOf(await agent.call('fx.wrap-sensitive', input, { operationId }));
    await approve(h, approvalId);
    const outcome = await agent.call('fx.wrap-sensitive', input, { operationId, approvalId });
    const [nested] = results(outcome, 'the approved outer call');
    expect(nested?.ok).toBe(false);
    expect(await erased(h, id)).toBe(false);
  });
});

describe('a failed nested call', () => {
  it('keeps none of its writes or events, and the outer call goes on', async () => {
    await failedNestedCallLeavesNothing(h);
  });

  it('that fails in the database rolls back alone: the calls before and after it keep theirs', async () => {
    const [a, b, c] = [await contact(h), await contact(h), await contact(h)];
    const errors = h.unexpectedErrors.length;
    const outcome = await rest(h).call('fx.wrap', {
      calls: [
        call('contacts.update', { id: a, city: 'Kept A' }, 'a'),
        call('fx.chain1', { calls: [call('contacts.update', { id: b, city: 'Lost B' })], breakSql: true }),
        call('contacts.update', { id: c, city: 'Kept C' }, 'c'),
      ],
    });
    const [first, broken, last] = results(outcome, 'fx.wrap around a broken call');
    expect(first?.ok).toBe(true);
    expect(broken?.code).toBe('internal');
    expect(last?.ok).toBe(true);
    expect([await cityOf(h, a), await cityOf(h, b), await cityOf(h, c)]).toEqual(['Kept A', null, 'Kept C']);
    expect(h.unexpectedErrors.length).toBeGreaterThan(errors);
  });

  it('when the outer call fails after a nested call succeeded, nothing of either is kept', async () => {
    const id = await contact(h, 'Acme', { city: 'Unchanged' });
    const wraps = (await entries(h, 'fx.wrap')).length;
    const outcome = await rest(h).call('fx.wrap', { calls: [call('contacts.update', { id, city: 'Then failed' })], fail: true });
    expect(code(outcome)).toBe('invalid_input');
    expect(await cityOf(h, id)).toBe('Unchanged');
    expect((await entries(h, 'fx.wrap')).length).toBe(wraps);
    expect((await events(h, 'contacts.updated')).some((e) => JSON.stringify(e.data).includes(id))).toBe(false);
  });
});

describe('the one Activity log entry', () => {
  it('holds every nested write, names the nested tools, and undoes them all', async () => {
    await nestedWritesShareOneEntryAndUndo(h);
  });

  it("holds the nested calls' events too", async () => {
    const id = await contact(h);
    ok(await rest(h).call('fx.wrap', { calls: [call('contacts.update', { id, city: 'Evented' })] }), 'fx.wrap');
    const entry = (await entries(h, 'fx.wrap')).at(-1);
    const updated = (await events(h, 'contacts.updated')).filter((e) => JSON.stringify(e.data).includes(id));
    expect(updated).toHaveLength(1);
    expect(updated[0]?.activity_id).toBe(entry?.id);
  });

  it('is as reversible as its least reversible call: with an irreversible nested call, undo refuses and puts nothing back', async () => {
    const id = await contact(h, 'Acme', { city: 'Original' });
    ok(await rest(h).call('fx.wrap', { calls: [call('contacts.update', { id, city: 'Sealed in' }), call('fx.sealed')] }), 'fx.wrap');
    const entry = (await entries(h, 'fx.wrap')).at(-1);
    expect(entry?.action_class).toBe('irreversible');
    const undone = await rest(h).call('activity-log.undo', { entryId: entry?.id ?? '' });
    expect(code(undone)).toBe('invalid_input');
    expect(await cityOf(h, id)).toBe('Sealed in');
  });

  it('a nested undo makes the entry the undo of that one, and a second undo in the same call is refused', async () => {
    const a = await contact(h, 'Acme', { city: 'A0' });
    const b = await contact(h, 'Acme', { city: 'B0' });
    ok(await rest(h).call('contacts.update', { id: a, city: 'A1' }), 'editing A');
    const ea = (await entries(h, 'contacts.update')).at(-1)?.id ?? '';
    ok(await rest(h).call('contacts.update', { id: b, city: 'B1' }), 'editing B');
    const eb = (await entries(h, 'contacts.update')).at(-1)?.id ?? '';
    const [first, second] = results(await rest(h).call('fx.wrap', { calls: [call('activity-log.undo', { entryId: ea }, 'a'), call('activity-log.undo', { entryId: eb }, 'b')] }), 'two undos');
    expect(first?.ok).toBe(true);
    expect(second?.ok).toBe(false);
    expect([await cityOf(h, a), await cityOf(h, b)]).toEqual(['A0', 'B1']);
    const { rows } = await h.pools.admin.query<{ undo_of: string | null }>('SELECT undo_of::text FROM activity_log WHERE id = $1', [(await entries(h, 'fx.wrap')).at(-1)?.id]);
    expect(rows[0]?.undo_of).toBe(ea);
    expect(code(await rest(h).call('activity-log.undo', { entryId: ea }))).toBe('ok');
    expect([await cityOf(h, a), await cityOf(h, b)]).toEqual(['A0', 'B1']);
  });
});

describe('depth, cycles and reads', () => {
  const chain = (names: string[], leaf: ReturnType<typeof call>): ReturnType<typeof call> =>
    names.reduceRight<ReturnType<typeof call>>((inner, name) => call(name, { calls: [inner] }), leaf);

  it('regression: eight levels below the top run, and a ninth is refused keeping nothing in its branch: the runtime stopped at four', async () => {
    const id = await contact(h, 'Acme', { city: 'Shallow' });
    const deep = await contact(h, 'Acme', { city: 'Deep' });
    const levels = (n: number) => Array.from({ length: n }, (_, i) => `fx.chain${i + 2}`);
    const eight = await rest(h).call('fx.chain1', { calls: [chain(levels(7), call('contacts.update', { id, city: 'Level eight' }))] });
    expect(said(eight)).not.toContain('"ok":false');
    expect(await cityOf(h, id)).toBe('Level eight');
    const nine = await rest(h).call('fx.chain1', { calls: [chain(levels(8), call('contacts.update', { id: deep, city: 'Level nine' }))] });
    expect(said(nine)).toContain('"ok":false');
    expect(await cityOf(h, deep)).toBe('Deep');
  });

  it('a tool already in the call chain is refused, through other tools or calling itself, at any depth', async () => {
    await cyclesAreRefused(h);
    const far = await contact(h, 'Acme', { city: 'Far' });
    await rest(h).call('fx.chain1', { calls: [call('fx.chain2', { calls: [call('fx.chain3', { calls: [call('fx.chain1', { calls: [call('contacts.update', { id: far, city: 'Looped far' })] })] })] })] });
    expect(await cityOf(h, far)).toBe('Far');
    const id = await contact(h, 'Acme', { city: 'Self' });
    expect(code(await rest(h).call('fx.wrap', { calls: [call('fx.wrap', { calls: [call('contacts.update', { id, city: 'Looped' })] })] }))).toBe('internal');
    expect(await cityOf(h, id)).toBe('Self');
  });

  it('a tool that returned may be called again from a sibling branch', async () => {
    const a = await contact(h);
    const b = await contact(h);
    const outcome = await rest(h).call('fx.chain1', {
      calls: [call('fx.chain2', { calls: [call('contacts.update', { id: a, city: 'First' })] }), call('fx.chain3', { calls: [call('fx.chain2', { calls: [call('contacts.update', { id: b, city: 'Second' })] })] })],
    });
    expect(said(outcome)).not.toContain('"ok":false');
    expect([await cityOf(h, a), await cityOf(h, b)]).toEqual(['First', 'Second']);
  });

  it('a read calls only reads: a write from a read, or from a read inside a write, is refused', async () => {
    await readsCallOnlyReads(h);
    const id = await contact(h, 'Acme', { city: 'Read only' });
    const outcome = await rest(h).call('fx.wrap', { calls: [call('fx.peek', { calls: [call('contacts.update', { id, city: 'Through a read' })] })] });
    const [peek] = results(outcome, 'fx.wrap > fx.peek');
    expect(peek?.ok === false || innerResults(peek)[0]?.ok === false).toBe(true);
    expect(await cityOf(h, id)).toBe('Read only');
  });

  it('two nested calls at once: the second is refused and keeps nothing', async () => {
    const a = await contact(h, 'Acme', { city: 'A' });
    const b = await contact(h, 'Acme', { city: 'B' });
    const out = results(await rest(h).call('fx.wrap', { calls: [call('contacts.update', { id: a, city: 'A2' }), call('contacts.update', { id: b, city: 'B2' })], together: true }), 'together');
    expect(out.filter((r) => r.ok)).toHaveLength(1);
    expect([await cityOf(h, a), await cityOf(h, b)]).toEqual(['A2', 'B']);
  });

  it("a handler's context.tools kept after its call ended reaches nothing", async () => {
    const id = await contact(h, 'Acme', { city: 'Before stash' });
    ok(await rest(h).call('fx.stash', {}), 'fx.stash');
    const stashed = hooks.stashed;
    if (!stashed) throw new Error('fx.stash kept nothing');
    const late = await stashed.call('contacts.update', { id, city: 'After the call' }).catch((error: unknown) => ({ ok: false as const, error: { code: 'thrown', message: String(error) } }));
    expect(late.ok).toBe(false);
    expect(await cityOf(h, id)).toBe('Before stash');
  });
});

describe('operation ids and keys', () => {
  it('a retried outer call gives each keyed nested call the same operation id', async () => {
    await keysBindNestedIdsAcrossRetries(h, hooks);
  });

  it('a replayed outer call repeats no nested effect', async () => {
    const id = await contact(h);
    const operationId = `replay-${newId()}`;
    hooks.attempts.length = 0;
    const input = { calls: [call('fx.attempt'), call('contacts.update', { id, city: 'Once' })] };
    const first = await rest(h).call('fx.wrap', input, { operationId });
    const second = await rest(h).call('fx.wrap', input, { operationId });
    expect(second).toMatchObject({ ok: true, operation: { replayed: true } });
    expect(ok(second, 'the replay')).toEqual(ok(first, 'the first'));
    expect(hooks.attempts).toHaveLength(1);
    expect((await events(h, 'contacts.updated')).filter((e) => JSON.stringify(e.data).includes(id))).toHaveLength(1);
  });

  it('one key used twice in a call with another input is refused, not run twice', async () => {
    const a = await contact(h, 'Acme', { city: 'A' });
    const b = await contact(h, 'Acme', { city: 'B' });
    const [, second] = results(await rest(h).call('fx.wrap', { calls: [call('contacts.update', { id: a, city: 'A2' }, 'k'), call('contacts.update', { id: b, city: 'B2' }, 'k')] }), 'one key twice');
    expect(second?.code).toBe('operation_conflict');
    expect(await cityOf(h, b)).toBe('B');
  });
});

describe('a signed provider event', () => {
  it("runs as the provider, in its connection's Sub-account only, in one entry naming the connection", async () => {
    const ref = fresh('acct');
    const id = await connect(h, ref, ['s']);
    const birch = await contact(h, 'Birch');
    const data = accepted(await deliver(h, event(ref, { probe: birch }), 's'), 'the event');
    const acme = h.world.subAccount('Acme').id;
    expect(data.scope).toEqual([acme]);
    expect(data.contacts.every((s) => s === acme)).toBe(true);
    expect(data.probe).toBe(false);
    const written = await providerEntries(h, id);
    expect(written).toMatchObject([{ action: EVENTS, principal_kind: 'provider', principal_id: id, sub_account_id: acme }]);
  });

  it('with a bad, foreign or missing signature is refused as unauthenticated', async () => {
    await badSignaturesAreRefused(h);
  });

  it('regression: a signature with junk after a valid HMAC, or an extra hex digit, is accepted (the hex decoder stops at the first non-hex character)', async () => {
    const ref = fresh('acct');
    await connect(h, ref, ['s']);
    for (const suffix of ['zz', '0', ' and more']) {
      const body = event(ref);
      const posted = await post(h, body, sign(body, 's') + suffix);
      expect(posted.status, `a valid HMAC followed by ${JSON.stringify(suffix)}`).toBe(401);
    }
  });

  it("an upper-case HMAC is the same bytes, and whitespace around it is trimmed: those are accepted, nothing else about its form", async () => {
    const ref = fresh('acct');
    await connect(h, ref, ['s']);
    const body = event(ref);
    accepted(await post(h, body, sign(body, 's').toUpperCase()), 'upper case');
    const short = event(ref);
    expect((await post(h, short, sign(short, 's').slice(0, 62))).status).toBe(401);
    const base64 = event(ref);
    expect((await post(h, base64, Buffer.from(sign(base64, 's'), 'hex').toString('base64'))).status).toBe(401);
  });

  it('after a rotation, only the new secret verifies', async () => {
    await rotatedSecretIsRefused(h);
  });

  it('after a revoke, nothing verifies; the ref then added by another Account gets none of the first one\'s saved results', async () => {
    const ref = fresh('acct');
    const harbor = await connect(h, ref, ['harbor-secret']);
    const shared = JSON.stringify({ id: `evt_${newId()}`, account: ref });
    const first = accepted(await deliver(h, shared, 'harbor-secret'), "Harbor's event");
    ok(await rest(h).call('fx.connect', { action: 'revoke', id: harbor }), 'revoking');
    expect((await deliver(h, event(ref), 'harbor-secret')).status).toBe(401);
    expect((await deliver(h, shared, 'harbor-secret')).status).toBe(401);
    await connect(h, ref, ['juniper-secret'], 'Owner of Juniper', 'Juniper');
    expect((await deliver(h, event(ref), 'harbor-secret')).status).toBe(401);
    const juniper = accepted(await deliver(h, shared, 'juniper-secret'), "Juniper's delivery of the same event id");
    expect(juniper.scope).toEqual([h.world.subAccount('Juniper').id]);
    expect(juniper.scope).not.toEqual(first.scope);
  });

  it('one live (provider, ref) across Accounts: another Account cannot add a live ref, and the first keeps its events', async () => {
    const ref = fresh('acct');
    const harbor = await connect(h, ref, ['harbor-secret']);
    const taken = await rest(h, 'Owner of Juniper', 'Juniper').call('fx.connect', { action: 'add', ref, secrets: ['juniper-secret'] });
    expect(taken.ok).toBe(false);
    expect((await deliver(h, event(ref), 'juniper-secret')).status).toBe(401);
    accepted(await deliver(h, event(ref), 'harbor-secret'), "Harbor's event");
    expect(await providerEntries(h, harbor)).toHaveLength(1);
  });

  it("signed for Account A's connection, it can name Account B's ref only with B's secret, and never sees B's data", async () => {
    const a = fresh('acct');
    const b = fresh('acct');
    await connect(h, a, ['a-secret']);
    await connect(h, b, ['b-secret'], 'Owner of Juniper', 'Juniper');
    const theirs = await contact(h, 'Juniper', {}, 'Owner of Juniper');
    expect((await deliver(h, event(b), 'a-secret')).status).toBe(401);
    const mine = accepted(await deliver(h, event(a, { probe: theirs }), 'a-secret'), "A's event probing B");
    expect(mine.probe).toBe(false);
  });

  it('a verifier that names a scope or an Account other than its connection\'s, or a connection revoked since, is refused by the database', async () => {
    const ref = fresh('acct');
    const id = await connect(h, ref, ['s']);
    const birch = h.world.subAccount('Birch').id;
    const juniper = h.world.account('Juniper').id;
    for (const lie of [{ subAccountId: birch }, { subAccountId: null }, { accountId: juniper, subAccountId: h.world.subAccount('Juniper').id }]) {
      hooks.ingress = (built) => ({ verify: async (input, request) => {
        const verified = await built.verify(input, request);
        return verified ? { ...verified, ...lie } : null;
      } });
      const posted = await deliver(h, event(ref), 's');
      expect(posted.status, JSON.stringify(lie)).toBe(401);
    }
    const cached = await findProviderConnection(h.pools.app, 'fxpay', ref);
    delete hooks.ingress;
    hooks.find = () => Promise.resolve(cached);
    ok(await rest(h).call('fx.connect', { action: 'revoke', id }), 'revoking');
    expect((await deliver(h, event(ref), 's')).status).toBe(401);
    expect(await providerEntries(h, id)).toHaveLength(0);
  });

  it('a second delivery replays the first, and five at once write one entry', async () => {
    await eventsReplay(h);
    const ref = fresh('acct');
    const id = await connect(h, ref, ['s']);
    const body = event(ref);
    const posted = await Promise.all(Array.from({ length: 5 }, () => deliver(h, body, 's')));
    expect(posted.map((p) => p.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await providerEntries(h, id)).toHaveLength(1);
  });

  it('the same event id from two connections in one Sub-account runs for each', async () => {
    await eventIdsAreTheirConnections(h);
  });

  it('every refusal answers the same, so none tells whether a connection exists', async () => {
    await refusalsLookAlike(h);
  });

  it('regression: an event naming a ref with a NUL character answers internal, not unauthenticated (the connection lookup throws instead of finding nothing)', async () => {
    const body = JSON.stringify({ id: 'evt_nul', account: 'acct\u0000x' });
    const errors = h.unexpectedErrors.length;
    const posted = await post(h, body, sign(body, 's'));
    expect(posted.json.error?.code).toBe('unauthenticated');
    expect(h.unexpectedErrors.length).toBe(errors);
  });

  it('is refused on every way in but receive(): MCP, run() and runBatch as the provider', async () => {
    const ref = fresh('acct');
    const id = await connect(h, ref, ['s']);
    const input = { id: `evt_${newId()}`, account: ref };
    for (const d of [...h.as(OWNER, { subAccount: 'Acme' }).drivers, h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp')]) {
      if (d.surface === 'rest' || d.surface === 'cli') continue;
      expect(code(await d.call(EVENTS, input)), d.surface).toBe('unauthenticated');
    }
    const provider: TenantContext = { accountId: h.world.account('Harbor').id, subAccountId: h.world.subAccount('Acme').id, principal: { kind: 'provider', id }, permissionVersion: 1 };
    expect(code(await h.runtime.run(EVENTS, input, { tenant: provider, surface: 'rest' }))).toBe('unauthenticated');
    expect(code(await h.runtime.run('fx.provider-ok', {}, { tenant: provider, surface: 'rest' }))).toBe('forbidden');
    const [batched] = await h.runtime.runBatch([{ name: 'fx.provider-ok', input: {} }], { tenant: provider, surface: 'workflow' });
    expect(batched ? code(batched) : 'none').toBe('forbidden');
    expect(await providerEntries(h, id)).toHaveLength(0);
  });

  it("its nested calls reach neither a sensitive tool nor one without 'provider', and land in the event's entry", async () => {
    await eventsReachOnlyProviderTools(h);
  });

  it('cannot add a provider connection from inside an event', async () => {
    const ref = fresh('acct');
    await connect(h, ref, ['s']);
    const data = accepted(await deliver(h, event(ref, { connect: true }), 's'), 'the event');
    expect(data.connected).toBeNull();
  });

  it('an Account-level connection added by an Owner reaches every Sub-account of the Account', async () => {
    const ref = fresh('acct');
    await connect(h, ref, ['s'], OWNER, null);
    const data = accepted(await deliver(h, event(ref), 's'), 'the event');
    const harbor = ['Acme', 'Birch', 'Cedar'].map((name) => h.world.subAccount(name).id).sort();
    expect([...data.scope].sort()).toEqual(harbor);
  });
});

describe('provider connections and reach', () => {
  async function withPaymentSettings<T>(who: string, fn: () => Promise<T>): Promise<T> {
    const owner = await h.tenant(OWNER, null);
    const role = await h.roles.create(owner, { name: `Payment settings ${newId()}`, rights: { payments: ['view', 'manage-settings'], contacts: ['view'] } });
    await h.roles.assign(owner, h.world.user(who).id, { roleId: role.id ?? '' });
    try {
      return await fn();
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, { builtIn: 'user' });
    }
  }

  it("a User cannot rotate or revoke a connection in a Sub-account outside the call's scope", async () => {
    const birch = await connect(h, fresh('acct'), ['s'], OWNER, 'Birch');
    expect(code(await rest(h).call('fx.connect', { action: 'rotate', id: birch, secrets: ['mine'] }))).toBe('not_found');
    expect(code(await rest(h).call('fx.connect', { action: 'revoke', id: birch }))).toBe('not_found');
  });

  it("regression: a User who reaches only Acme adds an Account-level connection, and its events reach Birch and Cedar (provider_connection_add takes Account scope as the whole Account)", async () => {
    await withPaymentSettings('Sam', async () => {
      const ref = fresh('acct');
      const added = await rest(h, 'Sam', null).call('fx.connect', { action: 'add', ref, secrets: ['sams-secret'] });
      if (!added.ok) return;
      const birch = await contact(h, 'Birch');
      const data = accepted(await deliver(h, event(ref, { probe: birch }), 'sams-secret'), "Sam's event");
      expect(data.scope).toEqual([h.world.subAccount('Acme').id]);
      expect(data.probe).toBe(false);
    });
  });

  it("regression: a User who reaches only Acme rotates the Account's own Account-level connection to a secret they chose, and signs events for every Sub-account", async () => {
    const ref = fresh('acct');
    const id = await connect(h, ref, ['the-providers-secret'], OWNER, null);
    await withPaymentSettings('Sam', async () => {
      const rotated = await rest(h, 'Sam', null).call('fx.connect', { action: 'rotate', id, secrets: ['sams-secret'] });
      expect(code(rotated)).not.toBe('ok');
    });
    expect((await deliver(h, event(ref), 'sams-secret')).status).toBe(401);
    accepted(await deliver(h, event(ref), 'the-providers-secret'), "the provider's own event");
  });

  it('a User whose Role may not manage payment settings adds no connection', async () => {
    expect(code(await rest(h, 'Sam', 'Acme').call('fx.connect', { action: 'add', ref: fresh('acct'), secrets: ['s'] }))).toBe('forbidden');
  });
});
