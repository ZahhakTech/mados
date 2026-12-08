// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import { mcpDriver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { DOT_GIF, LOGO, PNG_SIGNATURE, b64 } from '../../tests/src/images.ts';
import * as M from '../contracts/media.ts';
import { aiReservationIds, aiUsage, aiUsageUntil, charged, logged, newSince, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { developerApp, install, scopedKey } from '../_support/platform.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, done, poll, rest } from '../_support/steps.ts';
import { acmeHome, editorDriver, openEditor } from '../_support/sites.ts';

const TOOL = 'ai.turns.draft';
const STEP = 'sites.generations.step';
const USER = 'Sam';

interface DraftInput {
  brief: string;
  responseSchema: Record<string, unknown>;
  fileIds?: string[];
  turn: { id: string; maxCalls: number };
  timeoutMs?: number;
}

export interface TurnDraftProbe {
  draft?: DraftInput;
  inside?: boolean;
  settle?: { turnId: string; charge: boolean };
}

type Answer = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

const SCHEMA = { type: 'object', properties: { headline: { type: 'string' } }, required: ['headline'] };

const turnId = (): string => `sites.studio:${randomUUID()}`;

const draftOf = (turn: string, extra: Partial<DraftInput> = {}): DraftInput => ({
  brief: 'A home page hero for a family plumber in Denver.',
  responseSchema: SCHEMA,
  turn: { id: turn, maxCalls: 6 },
  ...extra,
});

async function step(h: Harness, expect: Expect, probe: TurnDraftProbe, what: string): Promise<{ drafted: Answer | null; settled: Answer | null }> {
  const tenant = { accountId: h.world.account('Harbor').id, subAccountId: h.world.subAccount('Acme').id, principal: { kind: 'system' as const, id: 'due-events' }, permissionVersion: 1 };
  const input = { eventId: randomUUID(), type: 'sites.generation.step', recordKind: 'sites-generation', recordId: randomUUID(), data: { turnDraft: probe }, activityId: null, occurredAt: new Date(h.clock.now()).toISOString() };
  const ran = await h.runtime.run(STEP, input, { tenant, surface: 'workflow', operationId: randomUUID() });
  if (!ran.ok) throw new Error(`${what}: the stand-in step failed: ${JSON.stringify(ran).slice(0, 600)}`);
  const skipped = (ran.data as { skipped: string | null }).skipped;
  expect.ok(skipped !== null, `${what}: the stand-in step answered what it did`);
  return JSON.parse(skipped ?? '{}') as { drafted: Answer | null; settled: Answer | null };
}

async function turnRows(h: Harness, turn: string): Promise<{ id: string; turnKey: string; open: boolean; waived: boolean }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; turn_key: string; turn_open: boolean; waived: boolean }>(
    'SELECT id::text, turn_key::text, turn_open, waived FROM ai_calls WHERE turn_id = $1 ORDER BY at, id',
    [turn],
  );
  return rows.map((r) => ({ id: r.id, turnKey: r.turn_key, open: r.turn_open, waived: r.waived }));
}

async function openTransactions(h: Harness): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    "SELECT count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'",
  );
  return rows[0]?.n ?? -1;
}

async function heldOpen(h: Harness): Promise<number> {
  let fewest = await openTransactions(h);
  for (let look = 1; look < 8 && fewest > 0; look++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    fewest = Math.min(fewest, await openTransactions(h));
  }
  return fewest;
}

function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

async function whileHeld(h: Harness, expect: Expect, probe: TurnDraftProbe, what: string): Promise<{ seen: number; drafted: Answer | null }> {
  const held = gate();
  h.fakes.ai.script([{ text: JSON.stringify({ headline: 'Same-day plumbing in Denver' }), wait: held.wait }]);
  const mark = h.fakes.ai.calls.length;
  const running = step(h, expect, probe, what);
  let seen = -1;
  try {
    await poll(async () => (h.fakes.ai.calls.length > mark ? true : null), `${what}: the model is asked`, 60_000);
    seen = await heldOpen(h);
  } finally {
    held.open();
  }
  const { drafted } = await running;
  return { seen, drafted };
}

async function marks(h: Harness, turn: string) {
  return { model: h.fakes.ai.calls.length, rows: (await turnRows(h, turn)).length, holds: await aiReservationIds(h) };
}

async function nothingHeld(h: Harness, expect: Expect, turn: string, before: Awaited<ReturnType<typeof marks>>, what: string): Promise<void> {
  expect.equal(h.fakes.ai.calls.length, before.model, `${what}: the model is never asked`);
  expect.equal((await turnRows(h, turn)).length, before.rows, `${what}: no model call is kept for the turn`);
  const fresh = (await aiReservationIds(h)).filter((id) => !before.holds.includes(id));
  expect.equal(fresh, [], `${what}: nothing is held in the Wallet`);
}

function bigPng(): Buffer {
  const width = 1700;
  const height = 1600;
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set([(x * 7) % 256, (x * 13) % 256, (x * 29) % 256], 1 + x * 3);
  const rows = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}

async function upload(h: Harness, expect: Expect, who: string, subAccount: string, name: string, bytes: Buffer, contentType: string) {
  return done(expect, rest(h, who, subAccount), M.MediaUpload, { name, contentType, contentBase64: b64(bytes) }, `${who} uploading ${name} to ${subAccount}'s media library`);
}

const say = (outcome: Outcome): string => (outcome.ok ? 'answered' : `${outcome.error.code}: ${outcome.error.message.slice(0, 160)}`);

const checks: AttackChecks = {
  "no User, App, key, assistant or editor token calls ai.turns.draft directly": async ({ h, expect }) => {
    await funded(h, expect);
    const site = await acmeHome(h, expect);
    const editor = await openEditor(h, expect, site, USER, site.pages[0]?.id);
    const key = await scopedKey(h, expect, { ai: ['view', 'create', 'edit', 'delete'] });
    const dev = await developerApp(h, expect, 'drafting helper', ['ai.view', 'ai.create']);
    const app = await install(h, expect, rest(h, ADMIN), dev.developerApp.id);
    const host = h.world.brand('Harbor Digital').host;
    const asMcp = (token: string): Driver => mcpDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: h.world.subAccount('Acme').id, token: () => Promise.resolve(token) });
    const gate = ['not_found', 'forbidden'];
    const onMcp = [...gate, 'unknown_tool'];
    const signIn = [...onMcp, 'unauthenticated'];
    const callers: [string, Driver, string[]][] = [
      ...([USER, ADMIN, OWNER] as const).flatMap((who) => h.as(who, { subAccount: 'Acme' }).drivers.map((d): [string, Driver, string[]] => [`${who} over ${d.surface}`, d, gate])),
      ['a scoped key with every AI right over rest', key.driver, gate],
      ['a scoped key with every AI right over mcp', asMcp(key.secret), signIn],
      ['an App with the AI scopes over rest', app.driver, gate],
      ['an App with the AI scopes over mcp', asMcp(app.token), signIn],
      ["Sam's Connected assistant over mcp", h.assistant(USER, { subAccount: 'Acme' }).driver('mcp'), onMcp],
      ["the Admin's Connected assistant over mcp", h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp'), onMcp],
      ["Sam's in-app assistant", h.inAppAssistant(USER, { subAccount: 'Acme' }).driver('internal'), gate],
      ["the editor's token over rest", editorDriver(h, editor.token), gate],
      ["the editor's token over mcp", editorDriver(h, editor.token, { mcp: true }), signIn],
    ];
    try {
      for (const [who, d, codes] of callers) {
        const turn = turnId();
        const before = await marks(h, turn);
        h.fakes.ai.script([{ text: JSON.stringify({ headline: 'Taken' }) }]);
        const outcome = await d.call(TOOL, draftOf(turn));
        expect.ok(!outcome.ok, `${who} is refused ai.turns.draft, got ${say(outcome)}`);
        if (!outcome.ok) expect.ok(codes.includes(outcome.error.code), `${who} is refused as ${codes.join(' or ')}, got ${say(outcome)}`);
        await nothingHeld(h, expect, turn, before, who);
      }
    } finally {
      h.fakes.ai.reset();
    }
  },

  'as the studio step will, it answers on a held turn that is charged once when settled': async ({ h, expect }) => {
    await funded(h, expect);
    await settleUsage();
    const usage = await aiUsage(h, expect);
    const holds = await aiReservationIds(h);
    const turn = turnId();
    const first = JSON.stringify({ headline: 'Same-day plumbing in Denver' });
    const second = JSON.stringify({ headline: 'Plumbing you can trust, day and night' });
    h.fakes.ai.script([{ text: first }, { text: second }]);
    const mark = h.fakes.ai.calls.length;

    const one = await step(h, expect, { draft: draftOf(turn) }, 'the first draft on the turn');
    expect.ok(one.drafted?.ok === true, `the first draft answers, got ${JSON.stringify(one.drafted).slice(0, 400)}`);
    const answered = (one.drafted?.ok ? one.drafted.data : {}) as { suggestion?: unknown; usage?: { inputTokens?: number; outputTokens?: number; cost?: unknown; ownKey?: boolean } };
    expect.equal(answered.suggestion, first, 'it answers the model\'s JSON as the suggestion');
    expect.ok((answered.usage?.inputTokens ?? 0) > 0 && (answered.usage?.outputTokens ?? 0) > 0, `it answers the call's usage (${JSON.stringify(answered.usage)})`);
    expect.equal(answered.usage?.ownKey, false, 'on our key');
    expect.equal(h.fakes.ai.calls.slice(mark).filter((c) => c.result === 'answered').length, 1, 'one model call');
    const afterOne = await turnRows(h, turn);
    expect.equal(afterOne.length, 1, 'the call is kept under the run\'s turn');
    expect.ok(afterOne.every((r) => r.open && !r.waived), `the turn is held open, not charged and not waived (${JSON.stringify(afterOne)})`);
    const entry = (await logged(h, TOOL)).at(-1);
    expect.ok(entry !== undefined && entry.text.includes('ai-call') && entry.text.includes(afterOne[0]?.id ?? '-'), `ai.turns.draft's entry holds the ai-call line of its call (${entry?.text.slice(0, 300)})`);
    expect.equal(entry?.principalKind, 'system', 'the entry is the platform\'s, as the Sub-account\'s job');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)).length, 0, 'nothing is charged while the turn is held');

    const two = await step(h, expect, { draft: draftOf(turn) }, 'a second draft on the same turn');
    expect.ok(two.drafted?.ok === true, `the second draft answers, got ${JSON.stringify(two.drafted).slice(0, 400)}`);
    const afterTwo = await turnRows(h, turn);
    expect.equal(afterTwo.length, 2, 'both calls are kept under the turn');
    expect.equal(new Set(afterTwo.map((r) => r.turnKey)).size, 1, 'one turn, one hold: the second call joins the first');
    expect.ok(afterTwo.every((r) => r.open && !r.waived), `the turn is still held (${JSON.stringify(afterTwo)})`);
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)).length, 0, 'still nothing charged');

    const settled = await step(h, expect, { settle: { turnId: turn, charge: true } }, 'the step settling the turn');
    expect.equal(settled.settled?.ok ? (settled.settled.data as { settled: unknown }).settled : settled.settled, 'charged', 'the turn is settled as charged');
    const closed = await turnRows(h, turn);
    expect.ok(closed.length === 2 && closed.every((r) => !r.open && !r.waived), `its calls are closed and charged, none waived (${JSON.stringify(closed)})`);
    const now = await aiUsageUntil(h, expect, (events) => charged(newSince(events, usage)).length > 0, 'the settled turn charged');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)).length, 1, `the turn's two calls are charged once (${JSON.stringify(charged(newSince(now, usage)))})`);
    const fresh = (await aiReservationIds(h)).filter((id) => !holds.includes(id));
    expect.equal(fresh.length, 1, 'one Wallet hold for the whole turn');
  },

  'a picture the model cannot take is refused before anything is held': async ({ h, expect }) => {
    await funded(h, expect);
    const gif = await upload(h, expect, USER, 'Acme', 'dot.gif', DOT_GIF, 'image/gif');
    const big = await upload(h, expect, USER, 'Acme', 'site-plan.png', bigPng(), 'image/png');
    expect.ok(big.size > 7 * 1024 * 1024, `the PNG is past 7 MB (${big.size} bytes)`);
    const logo = await upload(h, expect, USER, 'Acme', 'logo.png', LOGO, 'image/png');
    const birchs = await upload(h, expect, BIRCH_ADMIN, 'Birch', 'birch-logo.png', LOGO, 'image/png');
    const cases: [string, string[], string][] = [
      ['a GIF', [gif.id], 'invalid_input'],
      ['a PNG of 8 MB', [big.id], 'invalid_input'],
      ['five pictures', [logo.id, logo.id, logo.id, logo.id, logo.id], 'invalid_input'],
      ["another Sub-account's picture", [birchs.id], 'not_found'],
    ];
    for (const [what, fileIds, code] of cases) {
      const turn = turnId();
      const before = await marks(h, turn);
      h.fakes.ai.script([{ text: JSON.stringify({ headline: 'Taken' }) }]);
      const { drafted } = await step(h, expect, { draft: draftOf(turn, { fileIds }) }, `a draft with ${what}`);
      expect.ok(drafted !== null && !drafted.ok, `a draft with ${what} is refused, got ${JSON.stringify(drafted).slice(0, 300)}`);
      if (drafted !== null && !drafted.ok) expect.equal(drafted.error.code, code, `a draft with ${what} is refused as ${code} (${drafted.error.message})`);
      await nothingHeld(h, expect, turn, before, `a draft with ${what}`);
      if (h.fakes.ai.pending() > 0) h.fakes.ai.reset();
    }
  },

  'a picture reaches the model': async ({ h, expect }) => {
    await funded(h, expect);
    const logo = await upload(h, expect, USER, 'Acme', 'storefront.png', LOGO, 'image/png');
    const turn = turnId();
    h.fakes.ai.script([{ text: JSON.stringify({ headline: 'Built from your picture' }) }]);
    const mark = h.fakes.ai.calls.length;
    const { drafted } = await step(h, expect, { draft: draftOf(turn, { fileIds: [logo.id] }) }, 'a draft with a picture');
    expect.ok(drafted?.ok === true, `the draft answers, got ${JSON.stringify(drafted).slice(0, 300)}`);
    const sent = h.fakes.ai.calls.slice(mark);
    expect.equal(sent.length, 1, 'one model call');
    expect.equal(sent[0]?.files, 1, 'the model is sent the picture');
    expect.ok(sent[0]?.prompt.includes('storefront.png') === true, 'by its name in the media library');
    await step(h, expect, { settle: { turnId: turn, charge: false } }, 'the step dropping the turn');
  },

  'no connection waits in a transaction while the model answers the first call': async ({ h, expect }) => {
    await funded(h, expect);
    const { seen, drafted } = await whileHeld(h, expect, { draft: draftOf(turnId()) }, 'the first call on a turn');
    expect.ok(drafted?.ok === true, `the draft answers, got ${JSON.stringify(drafted).slice(0, 300)}`);
    expect.equal(seen, 0, 'no connection is idle in a transaction while the model answers');
  },

  'no connection waits in a transaction while the model answers a call with a picture': async ({ h, expect }) => {
    await funded(h, expect);
    const logo = await upload(h, expect, USER, 'Acme', 'van.png', LOGO, 'image/png');
    const { seen, drafted } = await whileHeld(h, expect, { draft: draftOf(turnId(), { fileIds: [logo.id] }) }, 'a call with a picture');
    expect.ok(drafted?.ok === true, `the draft answers, got ${JSON.stringify(drafted).slice(0, 300)}`);
    expect.equal(seen, 0, 'no connection is idle in a transaction while the model answers');
  },

  'no connection waits in a transaction while the model answers a second call on the held turn': async ({ h, expect }) => {
    await funded(h, expect);
    const turn = turnId();
    h.fakes.ai.script([{ text: JSON.stringify({ headline: 'First' }) }]);
    const first = await step(h, expect, { draft: draftOf(turn) }, 'the first call on the turn');
    expect.ok(first.drafted?.ok === true, `the first draft answers, got ${JSON.stringify(first.drafted).slice(0, 300)}`);
    const { seen, drafted } = await whileHeld(h, expect, { draft: draftOf(turn) }, 'the second call on the held turn');
    expect.ok(drafted?.ok === true, `the second draft answers, got ${JSON.stringify(drafted).slice(0, 300)}`);
    expect.equal(seen, 0, 'no connection is idle in a transaction while the model answers');
    expect.equal((await turnRows(h, turn)).filter((r) => r.open).length, 2, 'both calls are on the held turn');
  },

  'the probe sees a transaction held open while the model answers inside it': async ({ h, expect }) => {
    await funded(h, expect);
    const { seen, drafted } = await whileHeld(h, expect, { draft: draftOf(turnId()), inside: true }, 'a call made inside the step\'s transaction');
    expect.ok(drafted?.ok === true, `the draft answers, got ${JSON.stringify(drafted).slice(0, 300)}`);
    expect.ok(seen >= 1, `the step's own transaction is seen idle while the model answers inside it (${seen})`);
  },
};

export default checks;
