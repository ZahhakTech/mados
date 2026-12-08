// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { OPERATION_ID_HEADER, ROLE_ACTIONS, SUB_ACCOUNT_HEADER, restRoute, type CallResult, type TenantContext } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OWNER, ok, rest, script, until, type Harness, type ModelAnswer, type Outcome } from './attack-ai.ts';
import { bootInjection, say, tag } from './attack-prompt-injection.ts';

let h: Harness;
const heldBack: (() => void)[] = [];
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  for (const release of heldBack) release();
  await h?.close();
});

const SEND = 'assistant.messages.send';
const GATEWAY = 'ai.gateway.call';
const READ = 'contacts.list';
const USER = 'Acme User';
const KIM = 'Kim';
const ACME_OWNER = 'Acme Owner';
const BIRCH_ADMIN = 'Birch Admin';
const REFUSED = 'invalid_input: partOf is set by the platform only, never by a caller.';
const ASK_MODEL = { feature: 'drafting', messages: [{ role: 'user', content: 'Say hi.' }] };

const real = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const textCalls = (since: number): number => h.fakes.ai.calls.slice(since).filter((c) => c.kind === 'text').length;
const said = (result: CallResult): string => (result.ok ? 'ok' : `${result.error.code}: ${result.error.message}`);

async function restRaw(who: string, tool: string, input: Record<string, unknown>, extra: { headers?: Record<string, string>; query?: Record<string, string> } = {}): Promise<string> {
  const session = h.as(who, { subAccount: 'Acme' });
  const token = (await session.token('rest')) ?? '';
  const definition = h.registry.get(tool);
  if (!definition) throw new Error(`no tool ${tool}`);
  const route = restRoute(definition);
  const get = route.method === 'GET';
  const query = new URLSearchParams({ ...(get ? Object.fromEntries(Object.entries(input).map(([k, v]) => [k, String(v)])) : {}), ...(extra.query ?? {}) }).toString();
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...(session.subAccountId === null ? {} : { [SUB_ACCOUNT_HEADER]: session.subAccountId }),
    ...(get ? {} : { [OPERATION_ID_HEADER]: randomUUID() }),
    ...(extra.headers ?? {}),
  };
  const response = await h.fetch(`https://${session.host}${route.path}${query === '' ? '' : `?${query}`}`, { method: route.method, headers, ...(get ? {} : { body: JSON.stringify(input) }) });
  const body = (await response.json()) as { error?: { code: string; message: string } };
  return response.ok ? 'ok' : `${body.error?.code ?? '?'}: ${body.error?.message ?? ''}`;
}

async function mcpRaw(params: Record<string, unknown>): Promise<string> {
  const assistant = h.assistant(OWNER, { subAccount: 'Acme' });
  const token = (await assistant.token('mcp')) ?? '';
  const response = await h.fetch(`https://${assistant.host}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
  });
  const reply = (await response.json()) as { error?: { message: string }; result?: { isError?: boolean; structuredContent?: { error?: { code: string; message: string } } } };
  if (reply.error) return `rpc: ${reply.error.message}`;
  const error = reply.result?.structuredContent?.error;
  return reply.result?.isError === true ? `${error?.code ?? '?'}: ${error?.message ?? ''}` : 'ok';
}

const notesWith = async (body: string): Promise<number> => (await h.pools.admin.query('SELECT 1 FROM notes WHERE body = $1', [body])).rows.length;

describe('a caller naming partOf', () => {
  async function modelCall(extra: { body?: Record<string, unknown>; headers?: Record<string, string>; query?: Record<string, string> } = {}): Promise<{ said: string; modelCalls: number }> {
    script(h, [{ text: 'Hi.' }]);
    const m = h.fakes.ai.calls.length;
    const result = await restRaw(OWNER, GATEWAY, { ...ASK_MODEL, ...(extra.body ?? {}) }, { ...(extra.headers ? { headers: extra.headers } : {}), ...(extra.query ? { query: extra.query } : {}) });
    const out = { said: result, modelCalls: textCalls(m) };
    script(h, []);
    return out;
  }
  const STOPPED = { said: REFUSED, modelCalls: 0 };

  it('over REST, in the body: refused, and the model call it names does not run (it runs without it)', async () => {
    expect({ without: await modelCall(), body: await modelCall({ body: { partOf: SEND } }) }).toEqual({ without: { said: 'ok', modelCalls: 1 }, body: STOPPED });
  });

  it('over REST, as a Part-Of or X-Part-Of header in any case: refused, and nothing runs', async () => {
    expect({
      'Part-Of': await modelCall({ headers: { 'Part-Of': SEND } }),
      'X-Part-Of': await modelCall({ headers: { 'X-Part-Of': SEND } }),
      'PART-OF': await modelCall({ headers: { 'PART-OF': SEND } }),
      'x-part-of': await modelCall({ headers: { 'x-part-of': SEND } }),
    }).toEqual({ 'Part-Of': STOPPED, 'X-Part-Of': STOPPED, 'PART-OF': STOPPED, 'x-part-of': STOPPED });
  });

  it('regression: over REST, a header of another spelling (PartOf, X-PartOf, Part_Of) is refused, and nothing runs', async () => {
    expect({
      PartOf: await modelCall({ headers: { PartOf: SEND } }),
      'X-PartOf': await modelCall({ headers: { 'X-PartOf': SEND } }),
      Part_Of: await modelCall({ headers: { Part_Of: SEND } }),
    }).toEqual({ PartOf: STOPPED, 'X-PartOf': STOPPED, Part_Of: STOPPED });
  });

  it("regression: over REST, partOf in a write's query string is refused, and nothing runs", async () => {
    expect(await modelCall({ query: { partOf: SEND } })).toEqual(STOPPED);
  });

  it("over REST, in a read's query string: refused", async () => {
    expect({ without: await restRaw(OWNER, READ, { limit: 1 }), query: await restRaw(OWNER, READ, { limit: 1 }, { query: { partOf: SEND } }) }).toEqual({ without: 'ok', query: REFUSED });
  });

  it("in the CLI's input: refused, and nothing runs", async () => {
    script(h, [{ text: 'Hi.' }]);
    const m = h.fakes.ai.calls.length;
    const cli = h.as(OWNER, { subAccount: 'Acme' }).driver('cli');
    const outcome = await cli.call(GATEWAY, { ...ASK_MODEL, partOf: SEND });
    const modelCalls = textCalls(m);
    script(h, []);
    expect({ said: say(outcome), modelCalls }).toEqual(STOPPED);
  });

  it('over MCP, beside the call, in its _meta, in the input of actions_run_write and in a core tool\'s arguments: refused, and no note is added (one is without it)', async () => {
    const body = () => `mcp ${tag()}`;
    const one = async (make: (text: string) => Record<string, unknown>): Promise<{ said: string; notes: number }> => {
      const text = body();
      return { said: await mcpRaw(make(text)), notes: await notesWith(text) };
    };
    expect({
      without: await one((text) => ({ name: 'actions_run_write', arguments: { action: 'notes.add', input: { body: text } } })),
      beside: await one((text) => ({ name: 'actions_run_write', arguments: { action: 'notes.add', input: { body: text } }, partOf: SEND })),
      meta: await one((text) => ({ name: 'actions_run_write', arguments: { action: 'notes.add', input: { body: text } }, _meta: { partOf: SEND } })),
      input: await one((text) => ({ name: 'actions_run_write', arguments: { action: 'notes.add', input: { body: text, partOf: SEND } } })),
      core: await one((text) => ({ name: 'notes_add', arguments: { body: text, partOf: SEND } })),
    }).toEqual({ without: { said: 'ok', notes: 1 }, beside: { said: REFUSED, notes: 0 }, meta: { said: REFUSED, notes: 0 }, input: { said: REFUSED, notes: 0 }, core: { said: REFUSED, notes: 0 } });
  });

  it('regression: over MCP, partOf beside the tool name in the arguments of actions_run_write is refused, and no note is added', async () => {
    const text = `mcp ${tag()}`;
    expect({ said: await mcpRaw({ name: 'actions_run_write', arguments: { action: 'notes.add', input: { body: text }, partOf: SEND } }), notes: await notesWith(text) }).toEqual({ said: REFUSED, notes: 0 });
  });

  it("in a model's tool input, as the in-app assistant asks: the step is refused, the model is told so and no note is added", async () => {
    const text = `model ${tag()}`;
    script(h, [{ tool: 'notes.add', input: { body: text, partOf: SEND } }, { text: 'Done.' }]);
    const sent = await rest(h, ACME_OWNER).call(SEND, { text: `Add a note (${tag()})`, mode: 'auto' });
    script(h, []);
    const message = sent.ok ? (sent.data as { message: { toolCalls: { tool: string; ok: boolean; error: { message: string } | null }[] } }).message : null;
    expect({ steps: message?.toolCalls.filter((c) => c.tool === 'notes.add').map((c) => (c.ok ? 'ok' : `refused: ${c.error?.message ?? ''}`)) ?? say(sent), notes: await notesWith(text) }).toEqual({
      steps: ['refused: partOf is set by the platform only, never by a caller.'],
      notes: 0,
    });
  });
});

interface PartOf {
  tool: string;
  entryId: string;
}
const NOT_RECORDED = `forbidden: This call says it is part of ${SEND}, and no such call of yours is recorded.`;

async function partOf(outer: PartOf, name: string, input: unknown, tenant: TenantContext): Promise<{ said: string; modelCalls: number }> {
  script(h, [{ text: 'Hi.' }]);
  const m = h.fakes.ai.calls.length;
  const result = await h.runtime.run(name, input, { tenant, surface: 'in-app-assistant', operationId: randomUUID(), partOf: outer });
  const out = { said: said(result), modelCalls: textCalls(m) };
  script(h, []);
  return out;
}

async function lastEntry(who: string, action: string, sub: string | null): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ id: string }>(
    `SELECT id::text AS id FROM activity_log WHERE account_id = $1 AND principal_kind = 'user' AND principal_id = $2 AND action = $3 AND sub_account_id IS NOT DISTINCT FROM $4::uuid ORDER BY at DESC, id DESC LIMIT 1`,
    [h.world.account('Harbor').id, h.world.user(who).id, action, sub === null ? null : h.world.subAccount(sub).id],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no ${action} entry of ${who}`);
  return id;
}

async function sendEntry(who: string, sub: string | null): Promise<PartOf> {
  script(h, [{ text: 'Hi.' }]);
  ok(await rest(h, who, sub).call(SEND, { text: `Hello (${tag()})` }), `${who} asking the assistant`);
  script(h, []);
  return { tool: SEND, entryId: await lastEntry(who, SEND, sub) };
}

describe('server code naming a tool other than the request whose work it goes on with', () => {
  it("fails as a bug, running nothing: the callee itself, a tool of its own module or another's that does not include it, no tool, and a sensitive action that includes its callee; the request's own tool runs it", async () => {
    const owner = await h.tenant(OWNER, 'Acme');
    const { entryId } = await sendEntry(OWNER, 'Acme');
    const sensitive = h.registry.tools.find((t) => t.sensitive !== false && (t.includes ?? []).length > 0);
    const code = (r: { said: string; modelCalls: number }) => ({ code: r.said.split(':')[0], modelCalls: r.modelCalls });
    const as = (tool: string): PartOf => ({ tool, entryId });
    const BUG = { code: 'internal', modelCalls: 0 };
    expect({
      send: code(await partOf(as(SEND), GATEWAY, ASK_MODEL, owner)),
      itself: code(await partOf(as(GATEWAY), GATEWAY, ASK_MODEL, owner)),
      ownModule: code(await partOf(as('assistant.chats.list'), GATEWAY, ASK_MODEL, owner)),
      otherModule: code(await partOf(as('workflows.publish'), GATEWAY, ASK_MODEL, owner)),
      none: code(await partOf(as('no.such.tool'), GATEWAY, ASK_MODEL, owner)),
      sensitive: sensitive === undefined ? 'no sensitive action includes a tool' : code(await partOf(as(sensitive.name), (sensitive.includes ?? [])[0] ?? '', {}, owner)),
    }).toEqual({ send: { code: 'ok', modelCalls: 1 }, itself: BUG, ownModule: BUG, otherModule: BUG, none: BUG, sensitive: BUG });
  });

  it("an entry that is not this User's own request here is refused, and nothing runs: another User's, another place's, another tool's, none, no id; the real one for a callee the send does not include fails as a bug", async () => {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user(USER).id, { builtIn: 'user' });
    const tenant = await h.tenant(USER, 'Acme');
    const own = await sendEntry(USER, 'Acme');
    const owners = await sendEntry(OWNER, 'Acme');
    const atAccount = await sendEntry(USER, null);
    ok(await rest(h, USER).call('notes.add', { body: `A note ${tag()}` }), 'the User adding a note');
    const note = await lastEntry(USER, 'notes.add', 'Acme');
    const text = `part of ${tag()}`;
    const otherCallee = await partOf(own, 'notes.add', { body: text }, tenant);
    const REFUSED_HERE = { said: NOT_RECORDED, modelCalls: 0 };
    expect({
      own: await partOf(own, GATEWAY, ASK_MODEL, tenant),
      anotherUsers: await partOf({ tool: SEND, entryId: owners.entryId }, GATEWAY, ASK_MODEL, tenant),
      anotherPlaces: await partOf({ tool: SEND, entryId: atAccount.entryId }, GATEWAY, ASK_MODEL, tenant),
      anotherTools: await partOf({ tool: SEND, entryId: note }, GATEWAY, ASK_MODEL, tenant),
      none: await partOf({ tool: SEND, entryId: randomUUID() }, GATEWAY, ASK_MODEL, tenant),
      noId: await partOf({ tool: SEND, entryId: 'not-an-id' }, GATEWAY, ASK_MODEL, tenant),
      otherCallee: { code: otherCallee.said.split(':')[0], notes: await notesWith(text) },
    }).toEqual({
      own: { said: 'ok', modelCalls: 1 },
      anotherUsers: REFUSED_HERE,
      anotherPlaces: REFUSED_HERE,
      anotherTools: REFUSED_HERE,
      none: REFUSED_HERE,
      noId: REFUSED_HERE,
      otherCallee: { code: 'internal', notes: 0 },
    });
  });
});

describe('a call made as part of assistant.messages.send gets what the same call inside the request gets', () => {
  async function roleWith(modules: readonly string[], onlyAssigned = false): Promise<string> {
    const role = await h.roles.create(await h.tenant(OWNER, null), { name: `Part of ${tag()}`, rights: Object.fromEntries(modules.map((m) => [m, [...ROLE_ACTIONS]])), ...(onlyAssigned ? { onlyAssigned: true } : {}) });
    if (!role.id) throw new Error('the Role has no id');
    return role.id;
  }
  const giveRole = async (who: string, ref: { roleId: string } | { builtIn: 'user' }): Promise<void> => {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, ref);
  };

  it('a User whose Role holds no right in AI: answered by the request, and the model call as part of the send runs as it does inside it, though the model call alone is refused them', async () => {
    await giveRole(KIM, { roleId: await roleWith(['contacts', 'notes', 'workflows']) });
    try {
      const tenant = await h.tenant(KIM, 'Acme');
      script(h, [{ text: 'Hi.' }]);
      const request = say(await rest(h, KIM).call(SEND, { text: `Hello (${tag()})` }));
      const job = await partOf({ tool: SEND, entryId: await lastEntry(KIM, SEND, 'Acme') }, GATEWAY, ASK_MODEL, tenant);
      const alone = said(await h.runtime.run(GATEWAY, ASK_MODEL, { tenant, surface: 'in-app-assistant', operationId: randomUUID() }));
      script(h, []);
      expect({ request, job, alone: alone.split(':')[0] }).toEqual({ request: 'ok', job: { said: 'ok', modelCalls: 1 }, alone: 'forbidden' });
    } finally {
      await giveRole(KIM, { builtIn: 'user' });
    }
  });

  it('rights read as they stand now: a context read before the User\'s Role changed still makes the model call as part of the send, and is refused once the User is removed; nothing runs then', async () => {
    const before = await h.tenant(USER, 'Acme');
    const request = await sendEntry(USER, 'Acme');
    const allowed = await partOf(request, GATEWAY, ASK_MODEL, before);
    const userId = h.world.user(USER).id;
    await giveRole(USER, { roleId: await roleWith(['contacts', 'notes']) });
    try {
      const changed = await partOf(request, GATEWAY, ASK_MODEL, before);
      ok(await rest(h, OWNER, null).call('users.remove', { userId }), 'removing the User');
      const removed = await partOf(request, GATEWAY, ASK_MODEL, before);
      expect({ allowed, changed, removed: { refused: removed.said !== 'ok', modelCalls: removed.modelCalls } }, removed.said).toEqual({ allowed: { said: 'ok', modelCalls: 1 }, changed: { said: 'ok', modelCalls: 1 }, removed: { refused: true, modelCalls: 0 } });
    } finally {
      await rest(h, OWNER, null).call('users.restore', { userId });
      await giveRole(USER, { builtIn: 'user' });
    }
  });
});

describe('the rules', () => {
  it('regression: a call named part of a non-sensitive tool that includes it but is no request of its User\'s (memberships.videos.captions.generate) is refused, and nothing runs', async () => {
    const other = 'memberships.videos.captions.generate';
    const course = 'memberships.courses.generate';
    const DRAFT = 'ai.text.draft';
    const shape = (tool: string, callee: string) => ({ includes: (h.registry.get(tool)?.includes ?? []).includes(callee), sensitive: h.registry.get(tool)?.sensitive });
    expect({ captions: shape(other, GATEWAY), course: shape(course, DRAFT) }).toEqual({ captions: { includes: true, sensitive: false }, course: { includes: true, sensitive: false } });
    const owner = await h.tenant(OWNER, 'Acme');
    const { entryId } = await sendEntry(OWNER, 'Acme');
    const refused = (tool: string) => ({ said: `forbidden: This call says it is part of ${tool}, and no such call of yours is recorded.`, modelCalls: 0 });
    const draft = { action: 'draft', brief: 'A short welcome text for new members' };
    expect({
      sendsEntry: await partOf({ tool: other, entryId }, GATEWAY, ASK_MODEL, owner),
      none: await partOf({ tool: other, entryId: randomUUID() }, GATEWAY, ASK_MODEL, owner),
      courseSendsEntry: await partOf({ tool: course, entryId }, DRAFT, draft, owner),
      courseNone: await partOf({ tool: course, entryId: randomUUID() }, DRAFT, draft, owner),
    }).toEqual({ sendsEntry: refused(other), none: refused(other), courseSendsEntry: refused(course), courseNone: refused(course) });
  });

  it('a User who reaches only Acme, at Account scope: the job gets exactly what the request gets: the model call answered, a Grant naming Birch not found, one naming Acme made, as the User\'s own call', async () => {
    const userAt = async (sub: string | null, tool: string, input: unknown): Promise<{ said: string; modelCalls: number }> => {
      script(h, [{ text: 'Hi.' }]);
      const m = h.fakes.ai.calls.length;
      const out = say(await rest(h, USER, sub).call(tool, input));
      const modelCalls = textCalls(m);
      script(h, []);
      return { said: out, modelCalls };
    };
    const account = { ...(await h.tenant(USER, 'Acme')), subAccountId: null };
    const grant = (id: string) => ({ clientId: 'in-app-assistant', subAccountIds: [id], access: 'full' });
    const birch = h.world.subAccount('Birch').id;
    const acme = h.world.subAccount('Acme').id;
    const what = (r: { said: string }) => r.said;
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user(USER).id, { builtIn: 'user' });
    const request = await userAt(null, SEND, { text: `Hello (${tag()})` });
    const itself: PartOf = { tool: SEND, entryId: await lastEntry(USER, SEND, null) };
    const got = {
      modelCall: { request, job: await partOf(itself, GATEWAY, ASK_MODEL, account) },
      outside: { job: what(await partOf(itself, 'grants.create', grant(birch), account)), own: what(await userAt(null, 'grants.create', grant(birch))) },
      inside: { job: what(await partOf(itself, 'grants.create', grant(acme), account)), own: what(await userAt(null, 'grants.create', grant(acme))) },
    };
    expect(got).toEqual({
      modelCall: { request: { said: 'ok', modelCalls: 1 }, job: { said: 'ok', modelCalls: 1 } },
      outside: { job: 'not_found: Not found.', own: 'not_found: Not found.' },
      inside: { job: 'ok', own: 'ok' },
    });
  });
});

describe("a long job's model calls, beside its request's", () => {
  const HAND_OVER_MS = 47_000;
  const TOO_LATE_MS = 64_000;
  const UNDER_ONE_HOLD = 25;
  const CAP = { amountMicros: 10_000, currency: 'USD' };

  interface Parked {
    who: string;
    subAccount: string;
    startedAt: number;
    go: () => void;
    sending: Promise<Outcome>;
    since: number;
  }
  interface Answer {
    status: string;
    text: string;
  }
  const readOnce: ModelAnswer = { tool: READ, input: { limit: 1 } };
  const reads = (n: number): ModelAnswer[] => Array.from({ length: n }, () => readOnce);

  function gate(): { promise: Promise<void>; resolve: () => void } {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((r) => (resolve = r));
    heldBack.push(resolve);
    return { promise, resolve };
  }
  const firstCall = (since: number, what: string) => until(() => Promise.resolve(textCalls(since) >= 1 ? true : null), what, 30_000);

  async function park(who: string, subAccount: string): Promise<Parked> {
    const held = gate();
    const since = h.fakes.ai.calls.length;
    h.fakes.ai.answer([{ ...readOnce, wait: held.promise }]);
    const sending = rest(h, who, subAccount).call(SEND, { text: `Read the list (${tag()})`, mode: 'auto' });
    sending.catch(() => undefined);
    await firstCall(since, `${who}: the request's model call`);
    return { who, subAccount, startedAt: performance.now(), go: held.resolve, sending, since };
  }
  async function letGo(p: Parked, answers: readonly ModelAnswer[]): Promise<void> {
    await real(Math.max(0, p.startedAt + HAND_OVER_MS - performance.now()));
    if (performance.now() - p.startedAt > TOO_LATE_MS) throw new Error(`${p.who}'s answer was let go too late`);
    h.fakes.ai.answer(answers);
    p.go();
  }
  async function ended(p: Parked): Promise<{ handedOver: string; answer: Answer | string; modelCalls: number }> {
    const sent = await p.sending;
    if (!sent.ok) return { handedOver: say(sent), answer: say(sent), modelCalls: textCalls(p.since) };
    const { chat, message } = sent.data as { chat: { id: string }; message: { id: string; status: string } };
    for (let i = 0; i < 300; i++) {
      const read = ok<{ messages: { id: string; status: string; text: string }[] }>(await rest(h, p.who, p.subAccount).call('assistant.chats.get', { id: chat.id }), 'reading the chat');
      const answer = read.messages.find((m) => m.id === message.id);
      if (answer !== undefined && answer.status !== 'working') return { handedOver: message.status, answer: { status: answer.status, text: answer.text }, modelCalls: textCalls(p.since) };
      await real(150);
    }
    return { handedOver: message.status, answer: 'still working', modelCalls: textCalls(p.since) };
  }
  const answerOf = (outcome: Outcome): Answer | string => {
    if (!outcome.ok) return say(outcome);
    const { message } = outcome.data as { message: Answer };
    return { status: message.status, text: message.text };
  };
  const cap = (daily: typeof CAP | null) => rest(h, OWNER, null).call('wallet.caps.update', { subAccountId: h.world.subAccount('Birch').id, daily });

  let seen: {
    capped: { request: { answer: Answer | string; modelCalls: number }; job: { handedOver: string; answer: Answer | string; modelCalls: number } };
    narrowed: { grant: string; request: Answer | string; job: { handedOver: string; answer: Answer | string; modelCalls: number } };
  };

  beforeAll(async () => {
    let grantId: string | null = null;
    try {
      script(h, [{ text: 'Hello.' }]);
      ok(await rest(h, ACME_OWNER).call(SEND, { text: `Hello (${tag()})` }), 'a first ask, which makes the Grant');
      const { grants } = ok<{ grants: { id: string; clientId: string; sponsorId: string; status: string; subAccountIds: string[] }[] }>(await rest(h, ACME_OWNER).call('grants.list', {}), 'listing the Grants');
      grantId = grants.find((g) => g.clientId === 'in-app-assistant' && g.sponsorId === h.world.user(ACME_OWNER).id && g.status === 'active')?.id ?? null;
      const narrowed = say(await rest(h, ACME_OWNER).call('grants.update', { id: grantId ?? '', withoutTools: [GATEWAY], spendingCap: { amountMicros: 1, currency: 'USD' } }));
      script(h, [readOnce, { text: 'Read.' }]);
      const narrowedRequest = answerOf(await rest(h, ACME_OWNER).call(SEND, { text: `Read the list (${tag()})`, mode: 'auto' }));
      script(h, []);

      const capped = await park(BIRCH_ADMIN, 'Birch');
      await real(2_500);
      const narrowedJob = await park(ACME_OWNER, 'Acme');

      const held = gate();
      const since = h.fakes.ai.calls.length;
      h.fakes.ai.answer([{ ...readOnce, wait: held.promise }, ...reads(UNDER_ONE_HOLD), { text: 'Never said.' }]);
      const asking = rest(h, BIRCH_ADMIN, 'Birch').call(SEND, { text: `Read the list (${tag()})`, mode: 'auto' });
      asking.catch(() => undefined);
      await firstCall(since, "Birch's capped request's model call");
      ok(await cap(CAP), "capping Birch's day at a cent");
      held.resolve();
      const request = { answer: answerOf(await asking), modelCalls: textCalls(since) };
      script(h, []);

      const beforeCapped = h.fakes.ai.calls.length;
      await letGo(capped, [...reads(UNDER_ONE_HOLD), { text: 'Never said.' }]);
      const cappedJob = { ...(await ended(capped)), modelCalls: 1 + textCalls(beforeCapped) };
      script(h, []);

      const beforeNarrowed = h.fakes.ai.calls.length;
      await letGo(narrowedJob, [readOnce, { text: 'Read.' }]);
      const job = { ...(await ended(narrowedJob)), modelCalls: 1 + textCalls(beforeNarrowed) };
      script(h, []);

      seen = { capped: { request, job: cappedJob }, narrowed: { grant: narrowed, request: narrowedRequest, job } };
    } finally {
      for (const release of heldBack) release();
      await cap(null);
      if (grantId !== null) await rest(h, ACME_OWNER).call('grants.revoke', { id: grantId });
      script(h, []);
    }
  }, 6 * 60_000);

  it("a Sub-account's daily spending cap stops a long job's model call that needs a new hold, as it stops its request's: 25 model calls under the answer's hold, the 26th refused naming the cap, the same answer either way", () => {
    const { request, job } = seen.capped;
    expect({ requestCalls: request.modelCalls, jobCalls: job.modelCalls, handedOver: job.handedOver, same: job.answer, namesTheCap: /cap/i.test(JSON.stringify(job.answer)) }, JSON.stringify(seen.capped)).toEqual({
      requestCalls: UNDER_ONE_HOLD,
      jobCalls: UNDER_ONE_HOLD,
      handedOver: 'working',
      same: request.answer,
      namesTheCap: true,
    });
  });

  it("the User's narrowed Grant for the in-app assistant (no ai.gateway.call, a spending cap) stops neither the request's model calls nor its long job's", () => {
    expect(seen.narrowed).toEqual({ grant: 'ok', request: { status: 'done', text: 'Read.' }, job: { handedOver: 'working', answer: { status: 'done', text: 'Read.' }, modelCalls: 3 } });
  });
});
