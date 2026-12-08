// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { AI, aiReservationIds, aiUsage, aiUsageUntil, charged, features, newSince, settleUsage, whileAccountOff } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { ADMIN, BIRCH_ADMIN, done, poll, rest } from '../_support/steps.ts';
import { acmeHome, editorDriver, openEditor, springSale } from '../_support/sites.ts';

const TRANSCRIBE = 'ai.speech.transcribe';
const EDITOR_TRANSCRIBE = 'sites.editor.transcribe';
const USER = 'Sam';

export const SPOKEN = {
  name: 'spoken.webm',
  contentType: 'audio/webm;codecs=opus',
  contentBase64: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(60, 7)]).toString('base64'),
};

const MOST_BASE64 = Math.ceil((7 * 1024 * 1024 * 4) / 3) + 4;

const say = (outcome: Outcome): string => (outcome.ok ? `answered ${JSON.stringify(outcome.data).slice(0, 200)}` : `${outcome.error.code}: ${outcome.error.message.slice(0, 200)}`);

async function marks(h: Harness) {
  return { model: h.fakes.ai.calls.length, holds: await aiReservationIds(h) };
}

async function nothingHeld(h: Harness, expect: Expect, before: Awaited<ReturnType<typeof marks>>, what: string): Promise<void> {
  expect.equal(h.fakes.ai.calls.slice(before.model).map((c) => c.kind), [], `${what}: the model is never asked`);
  const fresh = (await aiReservationIds(h)).filter((id) => !before.holds.includes(id));
  expect.equal(fresh, [], `${what}: nothing is held in the Wallet`);
}

async function editorOnHome(h: Harness, expect: Expect) {
  const home = await acmeHome(h, expect);
  const other = await springSale(h, expect);
  const editor = await openEditor(h, expect, home, USER, home.pages[0]?.id);
  return { home, other, editor, token: editorDriver(h, editor.token), mcp: editorDriver(h, editor.token, { mcp: true }) };
}

async function refusedWithNothing(h: Harness, expect: Expect, call: () => Promise<Outcome>, codes: readonly string[], what: string): Promise<void> {
  h.fakes.ai.script([{ transcript: 'This should never be written down.' }]);
  const before = await marks(h);
  try {
    const outcome = await call();
    expect.ok(!outcome.ok, `${what} is refused, got ${say(outcome)}`);
    if (!outcome.ok) expect.ok(codes.includes(outcome.error.code), `${what} is refused as ${codes.join(' or ')}, got ${say(outcome)}`);
    await nothingHeld(h, expect, before, what);
  } finally {
    h.fakes.ai.reset();
  }
}

async function chargedOnce(h: Harness, expect: Expect, d: Driver, tool: string, input: Record<string, unknown>, what: string): Promise<void> {
  await funded(h, expect);
  await settleUsage();
  const usage = await aiUsage(h, expect);
  const holds = await aiReservationIds(h);
  const said = `Book the boiler service for Tuesday ${randomUUID().slice(0, 4)}`;
  h.fakes.ai.script([{ transcript: said, seconds: 4 }]);
  const mark = h.fakes.ai.calls.length;
  const operationId = randomUUID();
  const first = await d.call(tool, input, { operationId });
  expect.ok(first.ok, `${what}: the call answers, got ${say(first)}`);
  expect.equal(first.ok ? (first.data as { text?: unknown }).text : null, said, `${what}: it answers what was said`);
  expect.equal(h.fakes.ai.calls.slice(mark).map((c) => c.kind), ['transcribe'], `${what}: the model is asked once, to transcribe`);
  const after = await aiUsageUntil(h, expect, (events) => charged(newSince(events, usage)).length > 0, `${what}: the call charged`);
  await settleUsage();
  const once = charged(newSince(await aiUsage(h, expect), usage));
  expect.equal(once.length, 1, `${what}: one charge (${JSON.stringify(charged(newSince(after, usage)).map((u) => [u.item, u.outcome, u.charge]))})`);
  expect.ok((once[0]?.charge?.amountMicros ?? 0) > 0, `${what}: for more than nothing (${JSON.stringify(once[0]?.charge)})`);
  const heldNow = (await aiReservationIds(h)).filter((id) => !holds.includes(id));
  expect.equal(heldNow.length, 1, `${what}: one Wallet hold`);

  h.fakes.ai.script([{ transcript: 'A second transcription that should not happen.' }]);
  try {
    const again = await d.call(tool, input, { operationId });
    expect.ok(again.ok, `${what}: the retry under the same operation id answers, got ${say(again)}`);
    expect.equal(again.ok ? (again.data as { text?: unknown }).text : null, said, `${what}: with the first answer`);
    expect.equal(h.fakes.ai.calls.slice(mark).length, 1, `${what}: the retry asks the model nothing`);
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)).length, 1, `${what}: the retry charges nothing more`);
    expect.equal((await aiReservationIds(h)).filter((id) => !holds.includes(id)).length, 1, `${what}: and holds nothing more`);
  } finally {
    h.fakes.ai.reset();
  }
}

const checks: AttackChecks = {
  "the editor's token transcribes on its own project, as the browser's recorder hands audio over": async ({ h, expect }) => {
    await funded(h, expect);
    const { home, token } = await editorOnHome(h, expect);
    h.fakes.ai.script([{ transcript: 'Make the hero say open on Sundays' }]);
    const mark = h.fakes.ai.calls.length;
    const outcome = await token.call(EDITOR_TRANSCRIBE, { projectId: home.id, audio: SPOKEN });
    expect.ok(outcome.ok, `the editor's token writes down what was said on its project, got ${say(outcome)}`);
    expect.equal(outcome.ok ? (outcome.data as { text?: unknown }).text : null, 'Make the hero say open on Sundays', 'it answers the words');
    const asked = h.fakes.ai.calls.slice(mark);
    expect.equal(asked.map((c) => c.kind), ['transcribe'], 'the model is asked to transcribe');
    expect.equal(asked[0]?.files, 1, 'with the recording');
  },

  "the editor's token is refused sites.editor.transcribe on another project, with nothing asked or held": async ({ h, expect }) => {
    await funded(h, expect);
    const { other, token } = await editorOnHome(h, expect);
    const birchs = await acmeHome(h, expect, { who: BIRCH_ADMIN, subAccount: 'Birch' });
    await refusedWithNothing(h, expect, () => token.call(EDITOR_TRANSCRIBE, { projectId: other.id, audio: SPOKEN }), ['forbidden', 'not_found'], "the editor's token on Acme's other project");
    await refusedWithNothing(h, expect, () => token.call(EDITOR_TRANSCRIBE, { projectId: birchs.id, audio: SPOKEN }), ['forbidden', 'not_found'], "the editor's token on Birch's project");
  },

  "the editor's token is refused ai.speech.transcribe itself, over REST and MCP": async ({ h, expect }) => {
    await funded(h, expect);
    const { token, mcp } = await editorOnHome(h, expect);
    await refusedWithNothing(h, expect, () => token.call(TRANSCRIBE, { audio: SPOKEN }), ['forbidden', 'not_found'], "the editor's token calling ai.speech.transcribe over REST");
    await refusedWithNothing(h, expect, () => mcp.call(TRANSCRIBE, { audio: SPOKEN }), ['forbidden', 'not_found', 'unknown_tool', 'unauthenticated'], "the editor's token calling ai.speech.transcribe over MCP");
  },

  'with drafting switched off, both are refused with nothing asked, held or charged': async ({ h, expect }) => {
    await funded(h, expect);
    const { home, token } = await editorOnHome(h, expect);
    await settleUsage();
    const usage = await aiUsage(h, expect);
    const both = async (by: string) => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) {
        await refusedWithNothing(h, expect, () => d.call(TRANSCRIBE, { audio: SPOKEN }), ['forbidden'], `${by}: Sam's ai.speech.transcribe over ${d.surface}`);
      }
      await refusedWithNothing(h, expect, () => token.call(EDITOR_TRANSCRIBE, { projectId: home.id, audio: SPOKEN }), ['forbidden'], `${by}: the editor's sites.editor.transcribe`);
    };
    await features(h, expect, { drafting: false });
    try {
      await both("drafting off in Acme's AI settings");
    } finally {
      await features(h, expect, { drafting: true });
    }
    await whileAccountOff(h, expect, 'drafting', () => both('drafting off for Acme by Harbor'));
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)), [], 'nothing is charged');
  },

  'a recording that is not audio, not base64 or too large is invalid_input before the model or the Wallet': async ({ h, expect }) => {
    await funded(h, expect);
    const { home, token } = await editorOnHome(h, expect);
    const cases: [string, Record<string, unknown>][] = [
      ['a PNG', { ...SPOKEN, name: 'logo.png', contentType: 'image/png' }],
      ['plain text', { ...SPOKEN, name: 'notes.txt', contentType: 'text/plain' }],
      ['a video', { ...SPOKEN, name: 'clip.webm', contentType: 'video/webm' }],
      ['an audio type the model takes not', { ...SPOKEN, name: 'voice.flac', contentType: 'audio/flac' }],
      ['audio named on a second line', { ...SPOKEN, contentType: 'text/html\naudio/webm' }],
      ['text that is not base64', { ...SPOKEN, contentBase64: 'this is not base64 at all!' }],
      ['base64 with a line break', { ...SPOKEN, contentBase64: `${SPOKEN.contentBase64.slice(0, 8)}\n${SPOKEN.contentBase64.slice(8)}` }],
      ['a recording past the limit', { ...SPOKEN, contentBase64: 'A'.repeat(MOST_BASE64 + 8) }],
    ];
    const callers: [string, (audio: Record<string, unknown>) => Promise<Outcome>][] = [
      ["Sam's ai.speech.transcribe", (audio) => rest(h, USER).call(TRANSCRIBE, { audio })],
      ["the editor's sites.editor.transcribe", (audio) => token.call(EDITOR_TRANSCRIBE, { projectId: home.id, audio })],
    ];
    for (const [who, call] of callers) {
      for (const [what, audio] of cases) {
        await refusedWithNothing(h, expect, () => call(audio), ['invalid_input'], `${who} with ${what}`);
      }
    }
  },

  'an empty recording, or base64 of a length no bytes have, is invalid_input before the model or the Wallet': async ({ h, expect }) => {
    await funded(h, expect);
    const { home, token } = await editorOnHome(h, expect);
    const cases: [string, Record<string, unknown>][] = [
      ['no audio at all', { ...SPOKEN, contentBase64: '' }],
      ['one base64 letter (no byte is one letter long)', { ...SPOKEN, contentBase64: 'A' }],
      ['five base64 letters', { ...SPOKEN, contentBase64: 'GkXfo' }],
    ];
    const callers: [string, (audio: Record<string, unknown>) => Promise<Outcome>][] = [
      ["Sam's ai.speech.transcribe", (audio) => rest(h, USER).call(TRANSCRIBE, { audio })],
      ["the editor's sites.editor.transcribe", (audio) => token.call(EDITOR_TRANSCRIBE, { projectId: home.id, audio })],
    ];
    for (const [who, call] of callers) {
      for (const [what, audio] of cases) {
        await refusedWithNothing(h, expect, () => call(audio), ['invalid_input'], `${who} with ${what}`);
      }
    }
  },

  'a long recording within the limit (about 5 MB) is written down': async ({ h, expect }) => {
    await funded(h, expect);
    const { home, token } = await editorOnHome(h, expect);
    const audio = { ...SPOKEN, contentBase64: Buffer.alloc(5 * 1024 * 1024, 7).toString('base64') };
    const callers: [string, () => Promise<Outcome>][] = [
      ["Sam's ai.speech.transcribe", () => rest(h, USER).call(TRANSCRIBE, { audio })],
      ["the editor's sites.editor.transcribe", () => token.call(EDITOR_TRANSCRIBE, { projectId: home.id, audio })],
    ];
    for (const [who, call] of callers) {
      h.fakes.ai.script([{ transcript: 'A long message about the spring offer', seconds: 55 }]);
      try {
        const outcome = await call();
        expect.ok(outcome.ok, `${who} with a 5 MB recording answers, got ${say(outcome)}`);
        expect.equal(outcome.ok ? (outcome.data as { text?: unknown }).text : null, 'A long message about the spring offer', `${who}: with what was said`);
      } finally {
        h.fakes.ai.reset();
      }
    }
  },

  'ai.speech.transcribe is charged once, and a retry under its operation id charges nothing more': async ({ h, expect }) => {
    await chargedOnce(h, expect, rest(h, USER), TRANSCRIBE, { audio: SPOKEN }, "Sam's ai.speech.transcribe");
  },

  'sites.editor.transcribe is charged once, and a retry under its operation id charges nothing more': async ({ h, expect }) => {
    const { home, token } = await editorOnHome(h, expect);
    await chargedOnce(h, expect, token, EDITOR_TRANSCRIBE, { projectId: home.id, audio: SPOKEN }, "the editor's sites.editor.transcribe");
  },

  "another Sub-account's people do not see the call in AI usage": async ({ h, expect }) => {
    await funded(h, expect);
    const today = new Date(h.clock.now()).toISOString().slice(0, 10);
    const acme = h.world.subAccount('Acme').id;
    const lines = (d: Driver, extra: Record<string, unknown> = {}) => done(expect, d, AI.UsageList, { from: today, to: today, limit: 200, ...extra }, 'opening AI usage for today');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const before = await lines(birch);
    h.fakes.ai.script([{ transcript: 'Call the Lyon office back about the quote', seconds: 37 }]);
    expect.done(await rest(h, USER).call(TRANSCRIBE, { audio: SPOKEN }), 'Sam dictating in Acme');
    const seen = await poll(async () => {
      const page = await lines(rest(h, ADMIN));
      return page.lines.some((l) => l.subAccountId === acme && l.feature === 'drafting' && l.minutes > 0) ? page.lines : null;
    }, "Acme's drafting line with the dictation's minutes", 15_000);
    expect.ok(seen.length > 0, "Acme's Admin sees the dictation in Acme's AI usage");
    for (const [what, page] of [
      ["Birch's Admin's AI usage", await lines(birch)],
      ["Birch's Admin's AI usage, asked for the whole Account", await lines(birch, { wholeAccount: true }).catch(() => ({ lines: [] }))],
    ] as const) {
      expect.equal(page.lines.filter((l) => l.subAccountId === acme), [], `${what} shows no line of Acme`);
      const minutes = (p: { lines: readonly { minutes: number; feature: string }[] }) => p.lines.filter((l) => l.feature === 'drafting').reduce((a, l) => a + l.minutes, 0);
      expect.equal(minutes(page), minutes(before), `${what}: Birch's drafting minutes are as they were`);
    }
    const asked = await rest(h, BIRCH_ADMIN, 'Birch').call(AI.UsageList.name, { from: today, to: today, subAccountId: acme });
    if (asked.ok) expect.equal(((asked.data as { lines: { subAccountId: string }[] }).lines ?? []).filter((l) => l.subAccountId === acme), [], "Birch's Admin naming Acme's id sees no line of Acme");
  },
};

export default checks;
