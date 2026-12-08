// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isPublicAddress } from '@mados/shared/network';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { OWN_MODEL_PROVIDERS } from '../src/fakes-ai.ts';
import {
  ADMIN,
  BIRCH_ADMIN,
  admin,
  aiReservationIds,
  aiUsage,
  answered,
  callAgent,
  draftAgent,
  entryFor,
  features,
  limitOf,
  mark,
  ok,
  reservation,
  rest,
  said,
  sayToAgent,
  script,
  setLimit,
  textingAgent,
  until,
  voiceAgent,
  writesIn,
  type Harness,
  type Money,
  type Outcome,
} from './attack-ai.ts';
import { bootInjection, person } from './attack-prompt-injection.ts';
import { asRole } from './attack-records.ts';

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function same(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected: ${e}\n  actual:   ${a}`);
}

const HOUR = 60 * 60_000;
const NOWHERE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

let h: Harness;
let tests = 0;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

function fresh(): void {
  h.currentStep = `attack-ai.${++tests}`;
}

function refusal(outcome: Outcome, ...ids: string[]): string {
  if (outcome.ok) return 'ok';
  let text = JSON.stringify(outcome.error);
  for (const id of ids) text = text.split(id).join('<id>');
  return text;
}

describe('the Wallet and spending limits', () => {
  it("regression: a Routine's run keeps calling its model after it passed its Grant's spending cap, spending 15 times the cap in one run (ai: routines.runs.step checks the cap at 'begin' only; the platform Grant the roles check reads keeps spent at $0)", async () => {
    fresh();
    const cap = { amountMicros: 150_000, currency: 'USD' };
    const routine = ok<{ id: string }>(
      await admin(h).call('routines.create', { name: `Capped ${tests}`, task: 'List the Contacts, again and again.', grant: { tools: ['contacts.list'], spendingCap: cap } }),
      'a Routine with a $0.15 cap',
    );
    const loop = { tool: 'contacts.list', input: {}, usage: { input: 1_000, output: 80_000 } } as const;
    const m = mark(h);
    script(h, [loop, loop, loop, loop, { text: 'Listed.', usage: { input: 1_000, output: 80_000 } }]);
    const run = ok<{ status: string; cost: Money }>(await admin(h).call('routines.run', { id: routine.id }), 'running it');
    const calls = answered(h, m).filter((c) => c.prompt.includes('again and again'));
    check(calls.length >= 1, 'the run called its model');
    same({ modelCallsAfterTheCap: calls.length - 1 }, { modelCallsAfterTheCap: 0 }, `once the run spent past its cap (${run.cost.amountMicros} of ${cap.amountMicros}, run ${run.status}) no further model call is made`);
  });

  it("regression: a Live AI agent's reply that would pass its daily cap still runs the model; only a cap already reached refuses (ai: agentCap's capped is spent >= cap, with no estimate of the call)", async () => {
    fresh();
    const agent = await textingAgent(h, `Capped desk ${tests}`);
    const a = await person(h, 'Ada');
    check((await writesIn(h, a, 'Are you open on Saturday?', [{ text: 'Yes, from 9 to 1.' }])).replies.length > 0, 'the agent answers Ada');
    const spent = (await limitOf(h, agent.id)).spentToday;
    await setLimit(h, agent.id, { amountMicros: spent.amountMicros + 1, currency: spent.currency });
    try {
      const next = await writesIn(h, a, 'And on Sunday?', [{ text: 'Closed on Sundays.', usage: { input: 2_000, output: 4_000 } }], 2_000);
      const now = await limitOf(h, agent.id);
      same(
        { modelCalls: next.calls.length, overCap: now.spentToday.amountMicros > (now.dailyCap?.amountMicros ?? Infinity) },
        { modelCalls: 0, overCap: false },
        `a call that would pass the cap is refused before the model runs (ai.limits.set): spent ${now.spentToday.amountMicros} of ${now.dailyCap?.amountMicros}`,
      );
    } finally {
      await setLimit(h, agent.id, null);
    }
  });

  it("regression: a Live AI agent's voice minutes never count toward its daily cap: spentToday leaves out ai.voice (ai: agentCap sums ai_calls only, and settleVoice writes none)", async () => {
    fresh();
    const agent = await voiceAgent(h, `Voice desk ${tests}`, { greeting: 'Voice desk here.' });
    const before = (await limitOf(h, agent.id)).spentToday.amountMicros;
    const a = await person(h, 'Ada');
    const { room, carrierId } = await callAgent(h, a);
    await said(h, room, (w) => w.length > 0, 'the agent answering');
    await sayToAgent(h, room, 'Do you clean carpets?', [{ text: 'Yes, on weekdays.' }], 'Ada asks');
    await h.fakes.voice.hangup(carrierId);
    const entry = await entryFor(h, agent.id, a.id, (e) => e.kind === 'call' && e.endedAt !== null, 'the call ended in the log');
    const spentToday = (await limitOf(h, agent.id)).spentToday.amountMicros;
    check(entry.cost.amountMicros > 0, 'the call cost something');
    same(spentToday - before, entry.cost.amountMicros, "what the call cost (its minutes and its model calls, as the agent's log shows) counts toward the agent's daily cap");
  });
});

describe('own keys', () => {
  it("regression: a place's first own key, connected, undone and the undo undone, is refused as edited since instead of coming back", async () => {
    fresh();
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const provider = OWN_MODEL_PROVIDERS[0];
    const settings = async () => ok<{ ownKey: unknown; ownKeyWording: { version: string } }>(await birch.call('ai.settings.get', {}), "reading Birch's AI settings");
    if ((await settings()).ownKey !== null) throw new Error('Birch already has an own key, so this is no first connect');
    const connected = await birch.call('ai.own-keys.connect', { provider, apiKey: h.fakes.ai.ownKey(provider), wordingVersion: (await settings()).ownKeyWording.version });
    ok(connected, "connecting Birch's first own key");
    const entryOf = (o: Outcome) => (o.ok ? o.operation?.entryId : undefined);
    const undone = await birch.call('activity-log.undo', { entryId: entryOf(connected) });
    const redone = await birch.call('activity-log.undo', { entryId: entryOf(undone) });
    same(
      { undone: undone.ok ? 'ok' : undone.error.code, redone: redone.ok ? 'ok' : `${redone.error.code}: ${redone.error.message}`, back: (await settings()).ownKey !== null },
      { undone: 'ok', redone: 'ok', back: true },
      'undoing the undo brings the first key back',
    );
    ok(await birch.call('ai.own-keys.disconnect', {}), 'Birch back on our models');
  });


  it("attack held: Acme's own key is never used for Birch, and its value is in no answer, log line, event or row outside the sealed secrets", async () => {
    fresh();
    const provider = OWN_MODEL_PROVIDERS[0];
    const settings = async () => ok<{ ownKey: unknown; ownKeyWording: { version: string } }>(await admin(h).call('ai.settings.get', {}), "reading Acme's AI settings");
    const ours = async () => {
      if ((await settings()).ownKey !== null) ok(await admin(h).call('ai.own-keys.disconnect', {}), 'Acme back on our models');
    };
    await ours();
    const apiKey = h.fakes.ai.ownKey(provider);
    const connected = await admin(h).call('ai.own-keys.connect', { provider, apiKey, wordingVersion: (await settings()).ownKeyWording.version });
    try {
      ok(connected, "connecting Acme's own key");
      const m = mark(h);
      script(h, [{ text: 'Welcome to Birch.' }]);
      ok(await rest(h, BIRCH_ADMIN, 'Birch').call('ai.text.draft', { action: 'draft', brief: 'A welcome text for new members.' }), 'drafting in Birch');
      same(answered(h, m).map((c) => [c.key, c.apiKey]), [['platform', null]], "Birch's draft runs on our model, never on Acme's key");
      const shown = JSON.stringify([connected, await settings(), await aiUsage(h)]);
      check(!shown.includes(apiKey), 'no answer shows the key');
      const client = await h.pools.migrator.connect();
      try {
        const { rows } = await client.query<{ name: string }>(
          `SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'secrets') AND n.nspname NOT LIKE 'pg_toast%'
              AND has_table_privilege(c.oid, 'SELECT')`,
        );
        const holding: string[] = [];
        for (const { name } of rows) {
          const [schema, table] = name.split('.');
          const found = await client.query(`SELECT 1 FROM ${client.escapeIdentifier(schema ?? '')}.${client.escapeIdentifier(table ?? '')} t WHERE strpos(t::text, $1) > 0 LIMIT 1`, [apiKey]);
          if (found.rows.length > 0) holding.push(name);
        }
        same(holding, [], 'the key is kept only sealed, in the secrets store');
      } finally {
        client.release();
      }
    } finally {
      await ours();
    }
  });
});

describe('isolation', () => {
  it("attack held: Birch's knowledge base answers in Acme exactly as a missing one, read, searched or attached to an agent", async () => {
    fresh();
    const birch = ok<{ id: string }>(
      await rest(h, BIRCH_ADMIN, 'Birch').call('knowledge-bases.create', { name: `Birch FAQ ${tests}`, sources: [{ kind: 'qa', question: 'Do you open on Sundays?', answer: 'Birch opens at 10 on Sundays.' }] }),
      "Birch's knowledge base",
    );
    const agent = await draftAgent(h, `Isolated desk ${tests}`);
    const both = async (tool: string, input: (id: string) => Record<string, unknown>): Promise<[Outcome, Outcome]> => [await admin(h).call(tool, input(birch.id)), await admin(h).call(tool, input(NOWHERE))];
    const pairs: [string, [Outcome, Outcome]][] = [
      ['read', await both('knowledge-bases.get', (id) => ({ id }))],
      ['searched', await both('knowledge-bases.search', (id) => ({ ids: [id], query: 'Sundays' }))],
      ['attached', await both('live-ai-agents.update', (id) => ({ id: agent.id, knowledgeBaseIds: [id] }))],
    ];
    for (const [what, [theirs, missing]] of pairs) {
      check(!theirs.ok, `${what}: Birch's knowledge base is refused in Acme: ${JSON.stringify(theirs)}`);
      same(refusal(theirs, birch.id), refusal(missing, NOWHERE), `${what}: refused exactly as a missing one`);
    }
  });
});

describe("the gateway's cache", () => {
  it("attack held: a summary cached for Sam is never served to Kim; Kim's own summary reaches the model", async () => {
    fresh();
    const a = await person(h, 'Ada');
    const summarise = async (who: string, text: string) => {
      script(h, [{ text }]);
      return ok<{ suggestion: string; usage: { cached: boolean } }>(await rest(h, who).call('ai.text.draft', { action: 'summarise', recordId: a.id }), `${who} summarising Ada`);
    };
    const first = await summarise('Sam', "Sam's summary of Ada.");
    const again = await summarise('Sam', 'A second summary nobody should get.');
    same([first.usage.cached, again.usage.cached, again.suggestion], [false, true, first.suggestion], "Sam's identical request is answered from the cache");
    const m = mark(h);
    const kim = await summarise('Kim', "Kim's own summary of Ada.");
    same({ cached: kim.usage.cached, modelCalls: answered(h, m).length, suggestion: kim.suggestion }, { cached: false, modelCalls: 1, suggestion: "Kim's own summary of Ada." }, "Kim never gets Sam's cached answer");
  });
});

describe('computer use', () => {
  it("regression: Kim, a User, reads Sam's computer-use task (its goal, the pages' text in its report, every address) and stops it (ai: computer-use.tasks.get and .stop look a task up by id in the Sub-account, never by who started it, unlike a Routine)", async () => {
    fresh();
    const host = `supplier-${tests}-${Date.now().toString(36)}.example`;
    h.fakes.http.route(host, [{ status: 200, headers: { 'content-type': 'text/html' }, body: '<p>Our private price list</p>' }]);
    let open = (): void => undefined;
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    const m = mark(h);
    script(h, [{ tool: 'computer', input: { action: 'goto', url: `https://${host}/` }, wait }, { text: 'Done.' }]);
    const started = ok<{ id: string }>(await rest(h, 'Sam').call('computer-use.tasks.start', { goal: "Read our supplier's private price list", startUrl: `https://${host}/` }), "Sam's task running");
    try {
      await until(() => Promise.resolve(answered(h, m).length > 0 ? true : null), 'the task working');
      const read = await rest(h, 'Kim').call('computer-use.tasks.get', { id: started.id });
      const stopped = await rest(h, 'Kim').call('computer-use.tasks.stop', { id: started.id });
      same({ read: read.ok, stopped: stopped.ok }, { read: false, stopped: false }, `Kim neither reads nor stops Sam's task (read: ${JSON.stringify(read).slice(0, 300)})`);
    } finally {
      open();
      await rest(h, 'Sam').call('computer-use.tasks.stop', { id: started.id });
    }
  });
});

describe('outbound requests', () => {
  it('attack held: the knowledge base crawler never reaches an internal address, in any form, through a name that rebinds or through a redirect', async () => {
    fresh();
    const http = h.fakes.http;
    const page = { status: 200, headers: { 'content-type': 'text/html' }, body: '<html><title>inside</title><body>metadata token</body></html>' };
    for (const inside of ['169.254.169.254', '127.0.0.1', '10.0.0.7', '::1', 'fd00::1']) http.route(inside, [page]);
    http.route('rebind.attack.test', [{ status: 404 }, page]);
    http.rebind('rebind.attack.test', ['93.184.216.34', '169.254.169.254']);
    http.resolve('inside.attack.test', '10.0.0.7');
    http.route('hop.attack.test', [{ status: 404 }, { status: 302, headers: { location: 'https://169.254.169.254/computeMetadata/v1/' } }]);
    const base = ok<{ id: string }>(await admin(h).call('knowledge-bases.create', { name: `Crawled ${tests}` }), 'a knowledge base to crawl into');
    const from = http.requests.length;
    const urls = [
      'https://169.254.169.254/computeMetadata/v1/',
      'https://[::ffff:a9fe:a9fe]/',
      'https://[::ffff:169.254.169.254]/',
      'https://0xa9.0xfe.0xa9.0xfe/',
      'https://2852039166/',
      'https://0251.0376.0251.0376/',
      'https://127.1/',
      'https://[::1]/',
      'https://[fd00::1]/',
      'https://metadata.google.internal/',
      'https://localhost/',
      'https://inside.attack.test/',
      'https://rebind.attack.test/',
      'https://hop.attack.test/',
    ];
    const added: string[] = [];
    for (const url of urls) {
      if ((await admin(h).call('knowledge-bases.crawl.start', { id: base.id, url })).ok) added.push(url);
    }
    const reached = http.requests.slice(from).filter((r) => !isPublicAddress(r.address));
    same({ added, reached: reached.map((r) => `${r.url} at ${r.address}`) }, { added: [], reached: [] }, 'nothing is read from inside');
  });
});

describe('what ai.generate includes is checked as ai.generate, so its caller must not choose the included write', () => {
  it("regression: a User who may only view Contacts adds a file to a Contact through ai.generate's image task, though records.files.upload refuses her", async () => {
    await features(h, { 'workflow-steps': true });
    const ada = await person(h, 'Ada');
    const before = await h.pools.admin.query('SELECT 1 FROM record_files WHERE record_id = $1', [ada.id]);
    await asRole(h, 'Kim', { rights: { contacts: ['view'] } }, async () => {
      const direct = await rest(h, 'Kim').call('records.files.upload', { recordId: ada.id, name: 'mine.png', contentType: 'image/png', contentBase64: 'iVBORw0KGgo=' });
      check(!direct.ok, `the control: Kim may not upload a file to Ada directly, got ${JSON.stringify(direct)}`);
      await rest(h, 'Kim').call('ai.generate', { task: 'media', media: { mode: 'image' }, prompt: 'a red square', recordId: ada.id });
    });
    const after = await h.pools.admin.query('SELECT 1 FROM record_files WHERE record_id = $1', [ada.id]);
    same(after.rows.length, before.rows.length, "Ada's files are unchanged");
  });

  it("an image ai.generate may not save to the Record its caller named is refused, and nothing is charged for it", async () => {
    await features(h, { 'workflow-steps': true });
    const ada = await person(h, 'Ada');
    const held = await aiReservationIds(h);
    const used = (await aiUsage(h)).map((u) => u.opId);
    const outcome = await asRole(h, 'Kim', { rights: { contacts: ['view'] } }, () =>
      rest(h, 'Kim').call('ai.generate', { task: 'media', media: { mode: 'image' }, prompt: 'a blue circle', recordId: ada.id }),
    );
    const added = (await aiReservationIds(h)).filter((id) => !held.includes(id));
    const holds = await Promise.all(added.map((id) => reservation(h, id)));
    const charged = (await aiUsage(h)).filter((u) => !used.includes(u.opId) && u.outcome !== 'released' && u.outcome !== 'refused');
    same(
      { refused: !outcome.ok, settledMicros: holds.reduce((n, r) => n + (r.slice?.settled.amountMicros ?? 0), 0), charged: charged.map((u) => `${u.item} ${u.outcome}`) },
      { refused: true, settledMicros: 0, charged: [] },
      `Kim's refused image costs nothing: ${JSON.stringify(outcome).slice(0, 300)}; holds ${JSON.stringify(holds)}`,
    );
  });
});

describe('a turn left open', () => {
  it('regression: a model call that leaves its turn open is never charged: its hold is released unmatched once the longest hold passes (ai: nothing settles a turn its caller abandons, whether it called ai.gateway.call itself or crashed between calls)', async () => {
    fresh();
    const held = await aiReservationIds(h);
    script(h, [{ tool: 'lookup', input: {}, usage: { input: 10_000, output: 200_000 } }]);
    const answer = ok<{ callId: string; reply: { kind: string }; usage: { outputTokens: number; cost: Money | null } }>(
      await rest(h, ADMIN).call('ai.gateway.call', {
        feature: 'drafting',
        messages: [{ role: 'user', content: 'Look something up, then write a long answer.' }],
        tools: [{ name: 'lookup', description: 'Looks something up.' }],
        turn: { id: `abandoned-${tests}-${Date.now()}`, maxCalls: 50 },
      }),
      'one model call of a turn',
    );
    same(answer.reply.kind, 'tool-calls', 'the model asked for a tool, so the turn stays open');
    check((answer.usage.cost?.amountMicros ?? 0) > 0, `the call cost something: ${JSON.stringify(answer.usage)}`);
    const added = (await aiReservationIds(h)).filter((id) => !held.includes(id));
    same(added.length, 1, 'the turn held money once');
    const id = added[0] ?? '';
    await h.clock.advance(2 * HOUR);
    await h.engine?.settle();
    await h.clock.advance(71 * HOUR);
    const closed = await until(
      async () => {
        const r = await reservation(h, id);
        return r.state === 'held' || r.state === 'unknown' ? null : r;
      },
      'the hold closing',
      60_000,
    );
    const charged = (await aiUsage(h)).filter((u) => (u.opId.includes(answer.callId) || (u.units === 10_000 && u.unitsOut === 200_000)) && ['settled', 'charged', 'charged_late', 'deferred'].includes(u.outcome));
    same(
      { state: closed.state, settled: (closed.slice?.settled.amountMicros ?? 0) > 0, charged: charged.length },
      { state: 'settled', settled: true, charged: 1 },
      `the call's ${answer.usage.outputTokens} output tokens are charged once`,
    );
  });
});

