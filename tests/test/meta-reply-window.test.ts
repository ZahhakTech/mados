// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver, Outcome } from '../src/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { internalDriver } from '../src/drivers.ts';
import { OWNER, code, connectPage, fresh, ok, rest, stored } from './attack-conversations.ts';

const HOUR = 3_600_000;
const T = 300_000;

let h: Harness;
const pages = { facebook: '', instagram: '' };
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  pages.facebook = (await connectPage(h, 'Acme', 'facebook')).page;
  pages.instagram = (await connectPage(h, 'Acme', 'instagram')).page;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type Network = 'facebook' | 'instagram';
interface Sent {
  id: string;
  conversationId: string;
  providerTag: string | null;
  commentReply: 'public' | 'private' | null;
}

const digits = (n: number): string => String(10 ** (n - 1) + Math.floor(Math.random() * 9 * 10 ** (n - 1)));
const person = (): string => digits(16);
const post = (network: Network): string => (network === 'facebook' ? `${digits(15)}_${digits(16)}` : digits(17));

async function wrote(network: Network, from: string, hours: number, postId?: string): Promise<{ id: string; conversationId: string; externalId: string }> {
  const body = fresh(postId === undefined ? 'Do you deliver?' : 'How much is it?');
  const at = new Date(h.clock.now() - hours * HOUR).toISOString();
  expect((await h.fakes[network].receive({ account: pages[network], from, body, at, ...(postId === undefined ? {} : { kind: 'comment' as const, postId }) })).status).toBe(200);
  const [row] = await stored(h, body);
  if (!row) throw new Error(`"${body}" was not kept`);
  return { id: row.id, conversationId: row.conversation_id, externalId: row.external_id ?? '' };
}

const user = (): Driver => rest(h, OWNER, 'Acme');
const agent = (): Driver => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');

async function sends(network: Network, who: Driver, input: Record<string, unknown>): Promise<{ outcome: Outcome; went: [string, string, string | null][] }> {
  const before = h.fakes[network].sent.length;
  const outcome = await who.call('conversations.send', { body: fresh('Thanks for asking'), ...input });
  await h.engine?.settle();
  return { outcome, went: h.fakes[network].sent.slice(before).map((s) => [s.reply ?? 'direct', s.to, s.tag ?? null]) };
}

const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message} ${JSON.stringify(outcome.error.fields ?? [])}`);

describe('a reply under a comment on its post has no window', () => {
  for (const network of ['facebook', 'instagram'] as const) {
    it(`${network}: a public reply to a 3-day-old comment from someone who never wrote a direct message goes untagged, from a person and from an agent`, async () => {
      const from = person();
      const older = await wrote(network, from, 3 * 24, post(network));
      const newer = await wrote(network, from, 3 * 24, post(network));
      const byUser = await sends(network, user(), { conversationId: older.conversationId, reply: 'public', commentId: older.id });
      const byAgent = await sends(network, agent(), { conversationId: newer.conversationId, reply: 'public', commentId: newer.id });
      expect({ user: said(byUser.outcome), agent: said(byAgent.outcome) }).toEqual({ user: 'ok', agent: 'ok' });
      expect([byUser.went, byAgent.went]).toEqual([[['public', older.externalId, null]], [['public', newer.externalId, null]]]);
      const kept = [ok<Sent>(byUser.outcome, 'the public reply'), ok<Sent>(byAgent.outcome, "the agent's public reply")];
      expect(kept.map((m) => [m.commentReply, m.providerTag])).toEqual([['public', null], ['public', null]]);
    }, T);
  }
});

describe('a comment opens no direct-message window', () => {
  for (const network of ['facebook', 'instagram'] as const) {
    it(`${network}: with the last direct message 30 hours old and a comment 1 hour old, an agent's direct message is refused and a person's goes tagged HUMAN_AGENT`, async () => {
      const from = person();
      const dm = await wrote(network, from, 30);
      await wrote(network, from, 1, post(network));
      const byAgent = await sends(network, agent(), { conversationId: dm.conversationId });
      expect(code(byAgent.outcome)).toBe('invalid_input');
      expect(said(byAgent.outcome)).toMatch(/24-hour reply window is closed/);
      expect(byAgent.went).toEqual([]);
      const byUser = await sends(network, user(), { conversationId: dm.conversationId });
      expect(said(byUser.outcome)).toBe('ok');
      expect(byUser.went).toEqual([['direct', from, 'HUMAN_AGENT']]);
    }, T);

    it(`${network}: with the last direct message 8 days old and a comment 1 hour old, a person's direct message is refused and nothing is sent`, async () => {
      const from = person();
      const dm = await wrote(network, from, 8 * 24);
      await wrote(network, from, 1, post(network));
      const byUser = await sends(network, user(), { conversationId: dm.conversationId });
      expect(code(byUser.outcome)).toBe('invalid_input');
      expect(said(byUser.outcome)).toMatch(/reply window is closed: the person last wrote more than 7 days ago/);
      expect(byUser.went).toEqual([]);
    }, T);
  }
});

describe("a comment's private reply goes once, within 7 days of the comment", () => {
  for (const network of ['facebook', 'instagram'] as const) {
    it(`${network}: a private reply to a 2-day-old comment from someone who never wrote a direct message goes once, untagged; a second is refused`, async () => {
      const from = person();
      const comment = await wrote(network, from, 2 * 24, post(network));
      const first = await sends(network, user(), { conversationId: comment.conversationId, reply: 'private', commentId: comment.id });
      expect(said(first.outcome)).toBe('ok');
      expect(first.went).toEqual([['private', from, null]]);
      expect(ok<Sent>(first.outcome, 'the private reply').providerTag).toBeNull();
      const second = await sends(network, user(), { conversationId: comment.conversationId, reply: 'private', commentId: comment.id });
      expect(code(second.outcome)).toBe('invalid_input');
      expect(said(second.outcome)).toMatch(/already has its one private reply/);
      expect(second.went).toEqual([]);
    }, T);

    it(`${network}: an agent's private reply to a 2-day-old comment goes; one to an 8-day-old comment is refused`, async () => {
      const from = person();
      const recent = await wrote(network, from, 2 * 24, post(network));
      const old = await wrote(network, from, 8 * 24, post(network));
      const toRecent = await sends(network, agent(), { conversationId: recent.conversationId, reply: 'private', commentId: recent.id });
      expect(said(toRecent.outcome)).toBe('ok');
      expect(toRecent.went).toEqual([['private', from, null]]);
      const toOld = await sends(network, agent(), { conversationId: old.conversationId, reply: 'private', commentId: old.id });
      expect(code(toOld.outcome)).toBe('invalid_input');
      expect(said(toOld.outcome)).toMatch(/private reply only within 7 days of the comment/);
      expect(toOld.went).toEqual([]);
    }, T);
  }
});

describe('the HUMAN_AGENT tag goes only on a direct message 24 hours to 7 days after the last one', () => {
  for (const network of ['facebook', 'instagram'] as const) {
    it(`${network}: a person's direct message 2 hours, 30 hours and 8 days after the last one: untagged, tagged, refused; a public and a private reply beside the tagged one go untagged`, async () => {
      const [a, b, c] = [person(), person(), person()];
      const recent = await wrote(network, a, 2);
      const lapsed = await wrote(network, b, 30);
      const comment = await wrote(network, b, 30, post(network));
      const gone = await wrote(network, c, 8 * 24);
      const results = {
        recent: await sends(network, user(), { conversationId: recent.conversationId }),
        lapsed: await sends(network, user(), { conversationId: lapsed.conversationId }),
        publicly: await sends(network, user(), { conversationId: comment.conversationId, reply: 'public', commentId: comment.id }),
        privately: await sends(network, user(), { conversationId: comment.conversationId, reply: 'private', commentId: comment.id }),
        gone: await sends(network, user(), { conversationId: gone.conversationId }),
      };
      expect(Object.fromEntries(Object.entries(results).map(([k, r]) => [k, [code(r.outcome), r.went]]))).toEqual({
        recent: ['ok', [['direct', a, null]]],
        lapsed: ['ok', [['direct', b, 'HUMAN_AGENT']]],
        publicly: ['ok', [['public', comment.externalId, null]]],
        privately: ['ok', [['private', b, null]]],
        gone: ['invalid_input', []],
      });
      const tags = [results.recent, results.lapsed, results.publicly, results.privately].map((r) => ok<Sent>(r.outcome, 'a send').providerTag);
      expect(tags).toEqual([null, 'HUMAN_AGENT', null, null]);
    }, T);
  }
});

describe('only a person replying in the web app sends with the HUMAN_AGENT tag', () => {
  const REASON = 'After 24 hours only a person replying in the app may answer, for up to 7 days.';
  let key = { id: '', secret: '' };
  beforeAll(async () => {
    const made = ok<{ key: { id: string }; secret: string }>(await rest(h, OWNER, 'Acme').call('keys.create', { name: fresh('Inbox script'), kind: 'master' }), "the Owner's key in Acme");
    key = { id: made.key.id, secret: made.secret };
  }, T);

  const SENDERS: Record<string, () => Driver> = {
    'the web app': () => user(),
    'an API key': () => h.app(key, { subAccount: 'Acme' }).driver('rest'),
    'the User over REST': () => internalDriver({ registry: h.registry, runtime: h.runtime, tenant: () => h.tenant(OWNER, 'Acme'), surface: 'rest' }),
    'the CLI': () => h.as(OWNER, { subAccount: 'Acme' }).driver('cli'),
    'a Connected assistant': () => agent(),
    'the in-app assistant': () => h.inAppAssistant(OWNER, { subAccount: 'Acme' }).driver('internal'),
  };

  async function eachSends(network: Network, hours: number): Promise<Record<string, unknown[]>> {
    const out: Record<string, unknown[]> = {};
    for (const [who, driver] of Object.entries(SENDERS)) {
      const dm = await wrote(network, person(), hours);
      const { outcome, went } = await sends(network, driver(), { conversationId: dm.conversationId });
      out[who] = outcome.ok ? ['ok', went.map(([how, , tag]) => [how, tag])] : [outcome.error.code, (outcome.error.fields ?? []).map((f) => f.path), outcome.error.message, went];
    }
    return out;
  }

  for (const network of ['facebook', 'instagram'] as const) {
    it(`${network}: 30 hours after the last direct message, a person's in the web app goes tagged; an API key's, the User's over REST, the CLI's and an agent's are refused, saying why`, async () => {
      const refused = ['invalid_input', ['channelAccountId'], expect.stringContaining(REASON), []];
      expect(await eachSends(network, 30)).toEqual({
        'the web app': ['ok', [['direct', 'HUMAN_AGENT']]],
        'an API key': refused,
        'the User over REST': refused,
        'the CLI': refused,
        'a Connected assistant': refused,
        'the in-app assistant': refused,
      });
    }, T);

    it(`${network}: 2 hours after the last direct message, every sender's goes untagged`, async () => {
      const untagged = ['ok', [['direct', null]]];
      expect(await eachSends(network, 2)).toEqual(Object.fromEntries(Object.keys(SENDERS).map((who) => [who, untagged])));
    }, T);

    it(`${network}: 8 days after the last direct message, every sender's is refused and nothing is sent`, async () => {
      const refused = ['invalid_input', ['channelAccountId'], expect.stringMatching(/reply window is closed: the person last wrote more than 7 days ago/), []];
      expect(await eachSends(network, 8 * 24)).toEqual(Object.fromEntries(Object.keys(SENDERS).map((who) => [who, refused])));
    }, T);
  }
});
