// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { beforeAll, describe, expect, it } from 'vitest';
import { ACCEPTANCE_STAGE, LIST_STAGE, acceptanceTemplate, loadFeatureLists, runAcceptance } from '../src/acceptance/index.ts';
import type { AcceptancePool, FeatureStatus } from '../src/acceptance/runner.ts';
import { boot } from '../src/index.ts';

const LANES = Number(process.env['E2E_RELAY_LANES'] ?? (process.env['MADOS_ON_TEST_MACHINE'] === '1' ? 5 : 2));

const CONVERSATIONS = ['conversations.channel-account.connect', 'conversations.facebook', 'conversations.instagram', 'conversations.social-comments', 'conversations.whatsapp', 'conversations.whatsapp.template', 'conversations.receive'];
const MARKETING = [
  'marketing.social.connect',
  'marketing.social.invite',
  'marketing.social.draft',
  'marketing.social.schedule',
  'marketing.social.bulk',
  'marketing.social.rss',
  'marketing.social.sync',
  'marketing.social.analytics',
  'marketing.calendar.view',
  'marketing.campaign.approval',
  'marketing.campaign.template',
];

const DIFFERS: Readonly<Record<string, string>> = {};

const TURNED_AWAY: Readonly<Record<string, string>> = {
  'conversations.channel.whatsapp.submitTemplate: 404':
    "The harness's fake WhatsApp connector has no submitTemplate, so the test relay serves none. With no relay whatsapp-templates.submit finds no such method and leaves the template pending; through a relay the provider always has the method, the relay answers 404, and the job throws the refusal (the template stays pending, so no step differs).",
};

function memoryPool(): AcceptancePool & { done: Map<string, FeatureStatus> } {
  const taken = new Set<string>();
  const done = new Map<string, FeatureStatus>();
  return {
    done,
    claim: (id) => !taken.has(id) && taken.add(id).has(id),
    read: (id) => done.get(id),
    publish: (id, status) => void done.set(id, status),
    pollMs: 200,
  };
}

let root: string;
let tools: string[];
let template: Awaited<ReturnType<typeof acceptanceTemplate>>;
let channelsList: string[];
beforeAll(async () => {
  root = workspaceRoot();
  const first = await boot();
  tools = first.registry.tools.map((tool) => tool.name);
  await first.close();
  template = await acceptanceTemplate();
  const lists = loadFeatureLists(path.join(root, 'features'));
  const known = new Set(lists.flatMap((l) => l.features.map((f) => f.id)));
  expect([...CONVERSATIONS, ...MARKETING].filter((id) => !known.has(id)), 'features named here that no list has').toEqual([]);
  channelsList = lists.find((l) => l.module === 'channels')?.features.map((f) => f.id) ?? [];
  expect(channelsList.length, 'the channels list').toBeGreaterThan(5);
}, 10 * 60_000);

interface Seen {
  taken: () => number;
  ran: (seam: RegExp, method?: string) => number;
  finished: () => number;
  odd: () => string[];
}

interface Outcome {
  steps: Map<string, string>;
  seen: Seen[];
}

async function run(ids: ReadonlySet<string>, relay: boolean): Promise<Outcome> {
  const pool = memoryPool();
  const seen: Seen[] = [];
  const lane = () =>
    runAcceptance({
      root,
      tools,
      stage: ACCEPTANCE_STAGE,
      listStage: LIST_STAGE,
      pool,
      only: (f) => ids.has(f.id),
      othersPass: true,
      boot: async () => {
        const h = await boot({ template, engine: true, ...(relay ? { relay: { channels: true, social: true } } : {}) });
        const calls = h.fakes.relay.calls;
        seen.push({
          taken: () => h.fakes.whatsapp.sent.length + h.fakes.facebook.sent.length + h.fakes.instagram.sent.length,
          ran: (seam, method) => calls.filter((c) => c.ran && seam.test(c.seam ?? '') && (method === undefined || c.method === method)).length,
          finished: () => calls.filter((c) => c.seam === 'relay.sign-in' && c.method === 'finish' && c.status === 200).length,
          odd: () => calls.filter((c) => c.status !== 200 && !(c.seam === null && c.status === 302)).map((c) => `${c.seam ?? 'page'}.${c.method ?? 'open'}: ${c.status ?? 'no answer'}`),
        });
        return h;
      },
    });
  await Promise.all(Array.from({ length: LANES }, lane));
  expect([...ids].filter((id) => !pool.done.has(id)), 'features never run').toEqual([]);
  const steps = new Map<string, string>();
  const said = (reason: string | undefined) => (reason ?? '').split('\n').slice(0, 3).join(' | ').slice(0, 600);
  for (const id of ids) {
    for (const [step, result] of Object.entries(pool.done.get(id)?.steps ?? {})) {
      const shown = result.result === 'fail' && result.timing === true ? `timing: ${said(result.reason)}` : result.result === 'fail' || result.result === 'blocked' ? `${result.result}: ${said(result.reason)}` : result.result;
      steps.set(`${id}.${step}`, shown);
    }
  }
  return { steps, seen };
}

const failing = (outcome: Outcome) => [...outcome.steps].filter(([, result]) => result.startsWith('fail') || result.startsWith('blocked'));
const passing = (outcome: Outcome) => [...outcome.steps].filter(([, result]) => result === 'pass').length;
const sum = (outcome: Outcome, of: (s: Seen) => number) => outcome.seen.reduce((n, s) => n + of(s), 0);

async function bothWays(what: string, features: readonly string[], atLeast: number): Promise<Outcome> {
  const ids = new Set(features);
  const [through, direct] = await Promise.all([run(ids, true), run(ids, false)]);
  for (const [how, outcome] of [['through the relay', through], ['with no relay', direct]] as const) {
    for (const [key, result] of failing(outcome)) console.log(`${what} ${how}: ${key}: ${result}`);
    for (const [key, result] of [...outcome.steps].filter(([, r]) => r.startsWith('timing'))) console.log(`${what} ${how}: ${key}: missed its time budget: ${result}`);
    const counts = Object.fromEntries(['fail', 'blocked', 'timing', 'unbound', 'ui', 'deferred', 'not-built'].map((r) => [r, [...outcome.steps.values()].filter((s) => s.split(':')[0] === r).length]));
    console.log(`${what} ${how}: ${passing(outcome)} steps pass of ${outcome.steps.size} (${JSON.stringify(counts)})`);
  }
  const kind = (result: string | undefined) => {
    const k = (result ?? 'not run').split(':')[0] ?? '';
    return k === 'timing' ? 'pass' : k;
  };
  const differs = [...through.steps].filter(([key, result]) => kind(result) !== kind(direct.steps.get(key))).map(([key]) => key);
  const expected = Object.keys(DIFFERS).filter((key) => ids.has(key.slice(0, key.lastIndexOf('.'))));
  expect(differs.sort(), `steps of ${what} that come out otherwise through the relay`).toEqual(expected.sort());
  expect(passing(through), `steps of ${what} that passed through the relay`).toBeGreaterThan(atLeast);
  expect(sum(direct, (s) => s.ran(/./) + s.finished())).toBe(0);
  expect([...new Set(through.seen.flatMap((s) => s.odd()))].filter((request) => !Object.hasOwn(TURNED_AWAY, request)), `requests of ${what} the relay refused or did not answer`).toEqual([]);
  return through;
}

describe('acceptance features with the networks people sign in to behind the relay', () => {
  it("the channels list: every step comes out as it does with no relay, the accounts connected at the relay, and every message the three networks took was a send the relay ran", async () => {
    const through = await bothWays('channels', channelsList, 40);
    const [finished, taken, sends] = [sum(through, (s) => s.finished()), sum(through, (s) => s.taken()), sum(through, (s) => s.ran(/^send\.(whatsapp|facebook|instagram)$/, 'send'))];
    console.log(`channels through the relay: ${finished} sign-ins finished at the relay, ${sends} sends the relay ran (${taken} messages taken by the three networks)`);
    expect(finished, 'sign-ins finished at the relay').toBeGreaterThan(10);
    expect(taken, 'messages the three networks took').toBeGreaterThan(10);
    expect(sends, `sends the relay ran, for the ${taken} messages the networks took`).toBeGreaterThanOrEqual(taken);
  }, 9 * 60_000);

  it("Conversations' features on WhatsApp, Messenger and Instagram: every step comes out as it does with no relay, and connects, sends and the providers' own calls went through the relay", async () => {
    const through = await bothWays('conversations', CONVERSATIONS, 25);
    const [finished, taken, sends, calls] = [
      sum(through, (s) => s.finished()),
      sum(through, (s) => s.taken()),
      sum(through, (s) => s.ran(/^send\.(whatsapp|facebook|instagram)$/, 'send')),
      sum(through, (s) => s.ran(/^conversations\.channel\./)),
    ];
    console.log(`conversations through the relay: ${finished} sign-ins finished at the relay, ${sends} sends the relay ran (${taken} messages taken by the three networks), ${calls} calls of a Channel's provider`);
    expect(finished, 'sign-ins finished at the relay').toBeGreaterThan(5);
    expect(sends, `sends the relay ran, for the ${taken} messages the networks took`).toBeGreaterThanOrEqual(taken);
    expect(taken, 'messages the three networks took').toBeGreaterThan(5);
    expect(calls, "calls of a Channel's provider the relay ran").toBeGreaterThan(0);
  }, 9 * 60_000);

  it("Marketing's features that connect social accounts and post: every step comes out as it does with no relay, and connects, posts and the networks' reads went through the relay", async () => {
    const through = await bothWays('marketing', MARKETING, 40);
    const [finished, posts, reads] = [sum(through, (s) => s.finished()), sum(through, (s) => s.ran(/^send\.social$/, 'send')), sum(through, (s) => s.ran(/^marketing\.social\./))];
    console.log(`marketing through the relay: ${finished} sign-ins finished at the relay, ${posts} posts the relay ran, ${reads} calls of a network's port`);
    expect(finished, 'sign-ins finished at the relay').toBeGreaterThan(20);
    expect(posts, 'posts the relay ran').toBeGreaterThan(10);
    expect(reads, "calls of a network's port the relay ran").toBeGreaterThan(0);
  }, 9 * 60_000);
});
