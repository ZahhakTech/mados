// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver, Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { entryOf, ok, rest } from './attack-records.ts';

let h: Harness;
const LONG = 10 * 60_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SAM = 'Sam';
const ADMIN = 'Acme Admin';
const OWNER = 'Acme Owner';
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Payload {
  text: string;
}
interface ApprovalRequest {
  requestId: string;
  status: string;
  contentVersion: number;
  approverIds: string[];
}
interface StoredMedia {
  fileId: string | null;
  url: string;
  kind: 'image' | 'video';
  seconds: number | null;
  bytes: number | null;
  name: string;
}
interface Version {
  text?: string;
  media?: StoredMedia[];
  firstComment?: string | null;
  options?: Record<string, unknown>;
}
interface Post {
  id: string;
  status: string;
  approval: string;
  contentVersion: number;
  text: string;
  scheduledAt: string | null;
  seriesId: string | null;
  accountIds: string[];
  media: StoredMedia[];
  link: string | null;
  firstComment: string | null;
  versions: Record<string, Version>;
  notes: string;
  tags: string[];
  approvalRequest?: ApprovalRequest | null;
}
interface Scheduled {
  post: Post;
  repeats: string[];
}
interface Value {
  id: string;
  name: string;
}
interface Attention {
  kind: string;
  about: { kind: string; id: string } | null;
}
interface Kept {
  id: string;
  approval: string;
  approved: number | null;
  version: number;
  names: Record<string, string> | null;
}

const social = { id: '', name: 'Harbourside Ramen Kitchen', ref: '' };
const bar = { id: '', name: 'Harbourside Ramen Bar', ref: '' };

const sam = (): Driver => rest(h, SAM);
const admin = (): Driver => rest(h, ADMIN);
const owner = (): Driver => rest(h, OWNER);
const visitor = (): Driver => h.anonymous('Harbor Digital', 'Acme').driver('rest');
const tokenOf = (url: string) => decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '');
const read = async (id: string) => ok<Post>(await sam().call('social.posts.get', { id }), 'reading the post');
const readAll = (ids: readonly string[]) => Promise.all(ids.map((id) => read(id)));
const later = (ms: number) => new Date(h.clock.now() + ms).toISOString();
const ownerId = () => h.world.user(OWNER).id;
const code = (out: Outcome) => (out.ok ? 'ok' : out.error.code);
const field = (v: Value) => `{{custom_values.${v.id}}}`;
const mediaIn = (m: StoredMedia) => ({ url: m.url, kind: m.kind, ...(m.bytes === null ? {} : { bytes: m.bytes }), ...(m.seconds === null ? {} : { seconds: m.seconds }) });

const PHOTO = { url: 'https://images.harboursideramen.example/tonkotsu.jpg', kind: 'image', bytes: 120_000 } as const;
const KITCHEN = { url: 'https://images.harboursideramen.example/kitchen.jpg', kind: 'image', bytes: 98_000 } as const;

async function series(text: string, at: string, every: 'day' | 'week', count: number, ask = false, extra: Record<string, unknown> = {}): Promise<string[]> {
  const post = ok<Post>(await sam().call('social.posts.create', { accountIds: [social.id], text, ...extra }), `Sam drafting "${text}"`);
  if (ask) ok(await sam().call('campaigns.approval.request', { id: post.id, approverIds: [ownerId()] }), "Sam sending it to Acme's Owner for approval");
  const done = ok<Scheduled>(await sam().call('social.posts.schedule', { id: post.id, at, repeat: { every, count } }), `Sam repeating it every ${every}, ${count} times`);
  return [post.id, ...done.repeats];
}

async function following(id: string, change: Record<string, unknown>, what: string): Promise<{ alsoChanged: string[] }> {
  return ok<{ alsoChanged: string[] }>(await sam().call('social.posts.update', { id, ...change, series: 'following' }), what);
}

async function decide(id: string, decision: 'approve' | 'reject', what: string, comment?: string): Promise<void> {
  const shown = await read(id);
  ok(await owner().call('campaigns.approval.decide', { id, decision, contentVersion: shown.contentVersion, ...(comment === undefined ? {} : { comment }) }), what);
}

async function stranded(ids: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) {
    const got = await sam().call('social.posts.get', { id });
    if (!got.ok) continue;
    const post = got.data as Post;
    const request = post.approvalRequest;
    if (post.approval === 'requested' && !(request?.status === 'waiting' && request.approverIds.includes(ownerId()))) out.push(id);
  }
  return out;
}

async function told(postId: string, words: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    if (i > 0) {
      await pause(300);
      await h.engine?.settle();
    }
    const listed = ok<{ notifications: { title: string; body: string; recordId: string | null }[] }>(await owner().call('notifications.list', { limit: 200 }), "the Owner's Notifications");
    if (listed.notifications.some((n) => n.recordId === postId && n.body.includes(words))) return true;
  }
  return false;
}

async function kept(ids: readonly string[]): Promise<Kept[]> {
  const { rows } = await h.pools.admin.query<Kept>(
    `SELECT id::text AS id, approval, approved_version AS approved, content_version AS version, content->'valueNames' AS names FROM campaigns WHERE id = ANY ($1::uuid[])`,
    [[...ids]],
  );
  return ids.flatMap((id) => rows.filter((r) => r.id === id).map((r) => ({ ...r, approved: r.approved === null ? null : Number(r.approved), version: Number(r.version) })));
}

async function requestsOn(ids: readonly string[]): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM campaign_approvals WHERE campaign_id = ANY ($1::uuid[])', [[...ids]]);
  return Number(rows[0]?.n ?? 0);
}

async function deadlocks(): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0]?.n ?? 0);
}

function sentTo(start: string, page: typeof social = social): Payload[] {
  return h.fakes.marketing.social
    .posts(page.ref)
    .flatMap((p) => (p.payload !== null && p.payload.text.startsWith(start) ? [p.payload as Payload] : []));
}

async function until(arrived: () => boolean | Promise<boolean>, what: string, step = 20_000): Promise<void> {
  for (let i = 0; i < 45 && !(await arrived()); i++) {
    await pause(700);
    await h.clock.advance(step);
  }
  if (!(await arrived())) throw new Error(`${what}: never happened`);
}

async function aWhile(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await pause(500);
    await h.clock.advance(20_000);
  }
}

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  h.currentStep = 'attack-social-series-approval';
  for (const page of [social, bar]) {
    const made = h.fakes.marketing.social.account({ name: page.name });
    const out = ok<{ accounts: { id: string; name: string }[] }>(await admin().call('social-accounts.connect', { network: 'fake-social', code: made.code }), `connecting ${page.name}`);
    Object.assign(page, { id: out.accounts[0]?.id ?? '', ref: made.ref });
  }
  ok(await admin().call('settings.general.set', { key: 'general.time-zone', value: 'Europe/London' }), 'Acme on London time');
}, LONG);
afterAll(async () => {
  await h?.close();
});

describe('a change while the series waits', () => {
  it("'following' from the second, decided from the first as shown: only the first is approved; the changed posts wait on a request of their own to the same approver, held by the second, who is told of its new words; nothing changed goes until approved from them, then each goes in its own words", async () => {
    const ids = await series('Shoyu Sunday at the harbour', later(HOUR), 'day', 4, true);
    const [p1, p2, p3] = ids as [string, string, string, string];
    const asked = (await read(p1)).approvalRequest?.requestId;
    await following(p2, { text: 'Shoyu Sunday: two bowls for 15 pounds' }, 'Sam changing the series from the second while it waits');
    await decide(p1, 'approve', "Acme's Owner approving the first, as shown");
    const after = await readAll(ids);
    const held = after[1]?.approvalRequest;
    console.log(`SERIES-APPROVAL shown ${JSON.stringify(after.map((p) => ({ status: p.status, approval: p.approval, v: p.contentVersion, request: p.approvalRequest })))}`);
    expect(
      {
        statuses: after.map((p) => p.status),
        approvals: after.map((p) => p.approval),
        held: { status: held?.status, approvers: held?.approverIds, version: held?.contentVersion === after[1]?.contentVersion, fresh: held !== undefined && held !== null && held.requestId !== asked },
        same: after.slice(2).map((p) => p.approvalRequest?.requestId === held?.requestId),
      },
      'the first approved; the second holds a new request to the Owner for its words; the third and fourth wait on it',
    ).toEqual({
      statuses: ['scheduled', 'waiting-approval', 'waiting-approval', 'waiting-approval'],
      approvals: ['approved', 'requested', 'requested', 'requested'],
      held: { status: 'waiting', approvers: [ownerId()], version: true, fresh: true },
      same: [true, true],
    });
    expect(await told(p2, 'two bowls for 15 pounds'), "the Owner is told of the second post's new words").toBe(true);
    await h.clock.advance(HOUR + DAY);
    await until(() => sentTo('Shoyu Sunday').length >= 1, 'the first going out');
    await aWhile();
    expect(sentTo('Shoyu Sunday').map((p) => p.text), 'only the first went, in the words approved; the second waited past its time').toEqual(['Shoyu Sunday at the harbour']);
    await decide(p3, 'approve', "Acme's Owner approving the change, from the third");
    expect((await readAll(ids)).map((p) => p.approval), 'every post approved').toEqual(ids.map(() => 'approved'));
    await until(() => sentTo('Shoyu Sunday').length >= 2, 'the second going out once approved');
    await h.clock.advance(2 * DAY);
    await until(() => sentTo('Shoyu Sunday').length >= 4, 'every post going out', 10 * MINUTE);
    await aWhile();
    expect(sentTo('Shoyu Sunday').map((p) => p.text).sort(), 'the first in its words, the other three in the new, each once').toEqual([
      'Shoyu Sunday at the harbour',
      'Shoyu Sunday: two bowls for 15 pounds',
      'Shoyu Sunday: two bowls for 15 pounds',
      'Shoyu Sunday: two bowls for 15 pounds',
    ]);
  }, LONG);

  it('decided from a changed post as it now reads, the changed posts are approved and the first, never shown, waits on a request of its own; none of its words go until it is approved', async () => {
    const ids = await series('Tantanmen Tuesday', later(HOUR), 'day', 3, true);
    const [p1, p2, p3] = ids as [string, string, string];
    const asked = (await read(p1)).approvalRequest?.requestId;
    await following(p2, { text: 'Tantanmen Tuesday with extra chilli oil' }, 'Sam changing the series from the second while it waits');
    await decide(p3, 'approve', "Acme's Owner approving from the third, as it now reads");
    const after = await readAll(ids);
    const first = after[0]?.approvalRequest;
    console.log(`SERIES-APPROVAL changed ${JSON.stringify(after.map((p) => ({ status: p.status, approval: p.approval, v: p.contentVersion, request: p.approvalRequest })))}`);
    expect(
      {
        statuses: after.map((p) => p.status),
        approvals: after.map((p) => p.approval),
        first: { status: first?.status, approvers: first?.approverIds, fresh: first !== undefined && first !== null && first.requestId !== asked },
      },
      'the second and third approved; the first waits on a new request of its own to the Owner',
    ).toEqual({ statuses: ['waiting-approval', 'scheduled', 'scheduled'], approvals: ['requested', 'approved', 'approved'], first: { status: 'waiting', approvers: [ownerId()], fresh: true } });
    await h.clock.advance(HOUR + DAY);
    await until(() => sentTo('Tantanmen Tuesday').length >= 1, 'the second going out');
    await aWhile();
    expect(sentTo('Tantanmen Tuesday').map((p) => p.text), 'only the second went, in the words approved; the first waited past its time').toEqual(['Tantanmen Tuesday with extra chilli oil']);
    await decide(p1, 'approve', "Acme's Owner approving the first");
    await until(() => sentTo('Tantanmen Tuesday').length >= 2, 'the first going out once approved');
    expect(sentTo('Tantanmen Tuesday').map((p) => p.text).sort(), 'each in the words approved for it').toEqual(['Tantanmen Tuesday', 'Tantanmen Tuesday with extra chilli oil']);
    expect(p2, 'guard').toBe(ids[1]);
  }, LONG);

  it("a 'following' change from the first itself while it waits: a decision on the version shown before is refused, from it or from a later post, saying what it now reads, and nothing is approved; on the version it is at, every post is", async () => {
    const ids = await series('Gyoza Wednesday', later(2 * DAY), 'day', 3, true);
    const [p1, , p3] = ids as [string, string, string];
    const shown = await read(p1);
    await following(p1, { text: 'Gyoza Wednesday: ten for the price of six' }, 'Sam changing the whole series while it waits');
    const fromFirst = await owner().call('campaigns.approval.decide', { id: p1, decision: 'approve', contentVersion: shown.contentVersion });
    const fromThird = await owner().call('campaigns.approval.decide', { id: p3, decision: 'approve', contentVersion: shown.contentVersion });
    const after = await readAll(ids);
    const says = (out: Outcome) => (out.ok ? false : out.error.message.includes('ten for the price of six'));
    console.log(`SERIES-APPROVAL stale ${JSON.stringify({ fromFirst, fromThird })}`);
    expect(
      { codes: [code(fromFirst), code(fromThird)], says: [says(fromFirst), says(fromThird)], approvals: after.map((p) => p.approval), statuses: after.map((p) => p.status) },
      'both refused, saying what it now reads; every post still waits',
    ).toEqual({ codes: ['invalid_input', 'invalid_input'], says: [true, true], approvals: ids.map(() => 'requested'), statuses: ids.map(() => 'waiting-approval') });
    await decide(p1, 'approve', "Acme's Owner approving the first as it now reads");
    expect((await readAll(ids)).map((p) => ({ status: p.status, approval: p.approval })), 'every post approved and scheduled').toEqual(ids.map(() => ({ status: 'scheduled', approval: 'approved' })));
  }, LONG);

  it('rejected from the first while changed posts wait: the posts that send what was shown go back to drafts, rejected; the changed ones are not, and wait on a request of their own; nothing goes', async () => {
    const ids = await series('Chashu Thursday', later(HOUR), 'day', 4, true);
    const [p1, , p3, p4] = ids as [string, string, string, string];
    await following(p3, { text: 'Chashu Thursday: double chashu' }, 'Sam changing the series from the third while it waits');
    await decide(p1, 'reject', "Acme's Owner rejecting from the first", 'Not this week.');
    const after = await readAll(ids);
    const held = after[2]?.approvalRequest;
    console.log(`SERIES-APPROVAL rejected ${JSON.stringify(after.map((p) => ({ status: p.status, approval: p.approval, request: p.approvalRequest })))}`);
    expect(
      { statuses: after.map((p) => p.status), approvals: after.map((p) => p.approval), held: { status: held?.status, approvers: held?.approverIds }, fourth: after[3]?.approvalRequest?.requestId === held?.requestId },
      'the first two rejected back to drafts; the third holds a request to the Owner and the fourth waits on it',
    ).toEqual({
      statuses: ['draft', 'draft', 'waiting-approval', 'waiting-approval'],
      approvals: ['rejected', 'rejected', 'requested', 'requested'],
      held: { status: 'waiting', approvers: [ownerId()] },
      fourth: true,
    });
    expect(await told(p3, 'double chashu'), "the Owner is told of the third post's new words").toBe(true);
    await h.clock.advance(HOUR + 3 * DAY);
    await aWhile();
    expect(sentTo('Chashu Thursday'), 'none went').toEqual([]);
    await decide(p4, 'reject', "Acme's Owner rejecting the change, from the fourth", 'Not this month either.');
    const rejected = await readAll(ids);
    await aWhile();
    expect({ statuses: rejected.map((p) => p.status), approvals: rejected.map((p) => p.approval), stranded: await stranded(ids), sent: sentTo('Chashu Thursday') }, 'all four rejected; none waits; none went').toEqual({
      statuses: ids.map(() => 'draft'),
      approvals: ids.map(() => 'rejected'),
      stranded: [],
      sent: [],
    });
  }, LONG);

  it("two 'following' changes from different posts, and a notes-only 'following' save resending the second post's words: each decision approves only the posts that send what it was shown, three requests in all; each post goes in its own words once", async () => {
    const ids = await series('Counter ramen', later(HOUR), 'day', 5, true);
    const [p1, p2, , p4, p5] = ids as [string, string, string, string, string];
    await following(p2, { text: 'Counter ramen: miso week' }, 'Sam changing the series from the second');
    await following(p4, { text: 'Counter ramen: shio week' }, 'Sam changing it from the fourth');
    const notes = await following(p2, { text: 'Counter ramen: miso week', notes: 'Corn from the farm shop.' }, 'Sam saving notes for the series from the second, resending its words');
    const changed = await readAll(ids);
    expect({ also: notes.alsoChanged, texts: changed.map((p) => p.text), notes: changed.map((p) => p.notes) }, "the notes reach the later posts; the fourth and fifth keep their own words").toEqual({
      also: ids.slice(2),
      texts: ['Counter ramen', 'Counter ramen: miso week', 'Counter ramen: miso week', 'Counter ramen: shio week', 'Counter ramen: shio week'],
      notes: ['', 'Corn from the farm shop.', 'Corn from the farm shop.', 'Corn from the farm shop.', 'Corn from the farm shop.'],
    });
    await decide(p1, 'approve', "Acme's Owner approving from the first");
    const one = await readAll(ids);
    await decide(p2, 'approve', "Acme's Owner approving from the second");
    const two = await readAll(ids);
    await decide(p5, 'approve', "Acme's Owner approving from the fifth");
    const three = await readAll(ids);
    console.log(`SERIES-APPROVAL two changes ${JSON.stringify([one, two, three].map((all) => all.map((p) => ({ approval: p.approval, request: p.approvalRequest?.requestId }))))}`);
    expect(
      {
        one: one.map((p) => p.approval),
        oneHeld: one.slice(2).map((p) => p.approvalRequest?.requestId === one[1]?.approvalRequest?.requestId),
        two: two.map((p) => p.approval),
        twoHeld: two[4]?.approvalRequest?.requestId === two[3]?.approvalRequest?.requestId && two[3]?.approvalRequest?.status === 'waiting',
        three: three.map((p) => ({ status: p.status, approval: p.approval })),
        requests: await requestsOn(ids),
      },
      'from the first, the first alone; from the second, the miso posts; from the fifth, the shio posts; one request each',
    ).toEqual({
      one: ['approved', 'requested', 'requested', 'requested', 'requested'],
      oneHeld: [true, true, true],
      two: ['approved', 'approved', 'approved', 'requested', 'requested'],
      twoHeld: true,
      three: ids.map(() => ({ status: 'scheduled', approval: 'approved' })),
      requests: 3,
    });
    await h.clock.advance(HOUR + 4 * DAY);
    await until(() => sentTo('Counter ramen').length >= 5, 'every post going out', 10 * MINUTE);
    await aWhile();
    expect(sentTo('Counter ramen').map((p) => p.text).sort(), 'each in its own words, once').toEqual([
      'Counter ramen',
      'Counter ramen: miso week',
      'Counter ramen: miso week',
      'Counter ramen: shio week',
      'Counter ramen: shio week',
    ]);
  }, LONG);

  it('a change to the accounts alone, or to the media alone, is asked apart: a decision from the first approves only the first; a custom value renamed and one post scheduled again at its own time (only the names it keeps differ) is decided with the rest', async () => {
    const accounts = await series('Harbour lunch set', later(5 * DAY), 'week', 3, true);
    await following(accounts[1] ?? '', { accountIds: [social.id, bar.id] }, 'Sam adding the bar page to the series from the second');
    const media = await series('Harbour dinner set', later(5 * DAY), 'week', 3, true);
    await following(media[1] ?? '', { media: [KITCHEN] }, 'Sam adding a photo to the series from the second');
    const made = ok<{ id: string }>(await admin().call('custom-values.create', { name: 'Harbour tea', value: 'a pot of genmaicha' }), 'the Acme Admin adding the Harbour tea');
    const tea: Value = { id: made.id, name: 'Harbour tea' };
    const names = await series(`Harbour tea set: ${field(tea)}`, later(5 * DAY), 'week', 3, true);
    ok(await admin().call('custom-values.update', { id: tea.id, name: 'Harbour tea of the day' }), 'the Acme Admin renaming it');
    const third = await read(names[2] ?? '');
    ok(await sam().call('social.posts.schedule', { id: third.id, at: third.scheduledAt }), 'Sam scheduling the third again at its own time');
    const kept_ = await kept(names);
    const versions = (await readAll(names)).map((p) => p.contentVersion);
    console.log(`SERIES-APPROVAL names ${JSON.stringify({ kept: kept_, versions })}`);
    expect(
      { first: kept_[0]?.names?.[tea.id], third: kept_[2]?.names?.[tea.id], versions: new Set(versions).size, texts: new Set((await readAll(names)).map((p) => p.text)).size },
      'guard: the third keeps the new name, the first the old; their words and versions are the same',
    ).toEqual({ first: 'Harbour tea', third: 'Harbour tea of the day', versions: 1, texts: 1 });
    for (const ids of [accounts, media, names]) await decide(ids[0] ?? '', 'approve', "Acme's Owner approving from the first");
    const after = await Promise.all([accounts, media, names].map((ids) => readAll(ids)));
    console.log(`SERIES-APPROVAL apart ${JSON.stringify(after.map((all) => all.map((p) => ({ approval: p.approval, request: p.approvalRequest }))))}`);
    expect(
      { approvals: after.map((all) => all.map((p) => p.approval)), stranded: [...(await stranded(accounts)), ...(await stranded(media))] },
      'the accounts and media changes wait apart, each decidable; the renamed series is approved whole',
    ).toEqual({
      approvals: [
        ['approved', 'requested', 'requested'],
        ['approved', 'requested', 'requested'],
        ['approved', 'approved', 'approved'],
      ],
      stranded: [],
    });
  }, LONG);
});

describe('a post leaving the series, or deleted, while it waits', () => {
  it("the first post changed alone: the others keep its request (the second holding it) and the first is asked on its own, its approver told of its words; undone, all is as it was and a decision from the first approves every post", async () => {
    const ids = await series('Tsukemen Friday', later(3 * DAY), 'week', 3, true);
    const [p1] = ids as [string, string, string];
    const asked = (await read(p1)).approvalRequest?.requestId;
    ok(await sam().call('social.posts.update', { id: p1, text: 'Tsukemen Friday: thick noodles, rich dip' }), 'Sam changing the first alone');
    const after = await readAll(ids);
    const own = after[0]?.approvalRequest;
    console.log(`SERIES-APPROVAL first alone ${JSON.stringify(after.map((p) => ({ series: p.seriesId, status: p.status, request: p.approvalRequest })))}`);
    expect(
      {
        first: { series: after[0]?.seriesId, status: after[0]?.status, request: { status: own?.status, approvers: own?.approverIds, fresh: own !== undefined && own !== null && own.requestId !== asked } },
        rest: after.slice(1).map((p) => ({ status: p.status, carried: p.approvalRequest?.requestId === asked && p.approvalRequest?.status === 'waiting' })),
      },
      'the first left, asked on its own; the second and third wait on the request it held',
    ).toEqual({
      first: { series: null, status: 'waiting-approval', request: { status: 'waiting', approvers: [ownerId()], fresh: true } },
      rest: [
        { status: 'waiting-approval', carried: true },
        { status: 'waiting-approval', carried: true },
      ],
    });
    expect(await told(p1, 'thick noodles, rich dip'), "the Owner is told of the first post's new words").toBe(true);
    ok(await sam().call('activity-log.undo', { entryId: await entryOf(h, 'social.posts.update', p1) }), 'Sam undoing the change');
    const back = await readAll(ids);
    expect({ texts: back.map((p) => p.text), series: back.map((p) => p.seriesId), stranded: await stranded(ids) }, 'back in one series in the old words, each decidable').toEqual({
      texts: ids.map(() => 'Tsukemen Friday'),
      series: ids.map(() => p1),
      stranded: [],
    });
    await decide(p1, 'approve', "Acme's Owner approving from the first");
    expect((await readAll(ids)).map((p) => ({ status: p.status, approval: p.approval })), 'every post approved').toEqual(ids.map(() => ({ status: 'scheduled', approval: 'approved' })));
  }, LONG);

  it('a later post changed alone is asked on its own, its approver told; a decision from the first passes it by; approved apart, it goes in its own words', async () => {
    const ids = await series('Hiyashi Monday', later(HOUR), 'day', 4, true);
    const [p1, , p3] = ids as [string, string, string, string];
    const asked = (await read(p1)).approvalRequest?.requestId;
    ok(await sam().call('social.posts.update', { id: p3, text: 'Hiyashi Monday: sesame dressing today' }), 'Sam changing the third alone');
    const left = await read(p3);
    const own = left.approvalRequest;
    expect(
      { series: left.seriesId, status: left.status, request: { status: own?.status, approvers: own?.approverIds, fresh: own !== undefined && own !== null && own.requestId !== asked }, others: (await readAll([ids[1] ?? '', ids[3] ?? ''])).map((p) => p.approvalRequest?.requestId === asked) },
      'the third left, asked on its own; the second and fourth still wait on the first post\'s request',
    ).toEqual({ series: null, status: 'waiting-approval', request: { status: 'waiting', approvers: [ownerId()], fresh: true }, others: [true, true] });
    expect(await told(p3, 'sesame dressing today'), "the Owner is told of the third post's new words").toBe(true);
    await decide(p1, 'approve', "Acme's Owner approving from the first");
    const after = await readAll(ids);
    expect(after.map((p) => p.approval), 'the first, second and fourth approved; the third still waits').toEqual(['approved', 'approved', 'requested', 'approved']);
    await decide(p3, 'approve', "Acme's Owner approving the third");
    await h.clock.advance(HOUR + 3 * DAY);
    await until(() => sentTo('Hiyashi Monday').length >= 4, 'every post going out', 10 * MINUTE);
    await aWhile();
    expect(sentTo('Hiyashi Monday').map((p) => p.text).sort(), 'the third in its own words, the rest in theirs, each once').toEqual(['Hiyashi Monday', 'Hiyashi Monday', 'Hiyashi Monday', 'Hiyashi Monday: sesame dressing today']);
  }, LONG);

  it("the first post deleted alone passes its request to the second, and a decision from the third approves both; a holder of a later request deleted inside a 'following' delete passes it to the post before it that waited on it", async () => {
    const ids = await series('Kakuni Tuesday', later(4 * DAY), 'week', 3, true);
    const [p1, p2, p3] = ids as [string, string, string];
    const asked = (await read(p1)).approvalRequest?.requestId;
    ok(await sam().call('social.posts.delete', { id: p1 }), 'Sam deleting the first alone');
    const rest_ = await readAll([p2, p3]);
    expect(rest_.map((p) => ({ status: p.status, request: p.approvalRequest?.requestId === asked && p.approvalRequest?.status === 'waiting', approvers: p.approvalRequest?.approverIds })), 'the second and third wait on the request the first held').toEqual([
      { status: 'waiting-approval', request: true, approvers: [ownerId()] },
      { status: 'waiting-approval', request: true, approvers: [ownerId()] },
    ]);
    await decide(p3, 'approve', "Acme's Owner approving from the third");
    expect((await readAll([p2, p3])).map((p) => p.approval), 'both approved').toEqual(['approved', 'approved']);

    const more = await series('Kakuni Thursday', later(4 * DAY), 'week', 4, true);
    const [q1, q2, q3] = more as [string, string, string, string];
    await decide(q1, 'approve', "Acme's Owner approving the second series");
    await following(q3, { text: 'Kakuni Thursday: black garlic oil' }, 'Sam changing it from the third after approval');
    await following(q2, { text: 'Kakuni Thursday: spring onion week' }, 'Sam changing it from the second');
    const holder = (await read(q3)).approvalRequest?.requestId;
    const waits = await read(q2);
    expect({ second: waits.status, on: waits.approvalRequest?.requestId === holder }, "guard: the second waits on the third's request").toEqual({ second: 'waiting-approval', on: true });
    const gone = ok<{ alsoDeleted: string[] }>(await sam().call('social.posts.delete', { id: q3, series: 'following' }), 'Sam deleting the third and the later post');
    const second = await read(q2);
    console.log(`SERIES-APPROVAL following delete ${JSON.stringify({ gone, second: { status: second.status, request: second.approvalRequest } })}`);
    expect({ also: gone.alsoDeleted, stranded: await stranded(more), request: second.approvalRequest?.requestId === holder }, "the second still waits on the third's request, now its own").toEqual({ also: [more[3]], stranded: [], request: true });
    await decide(q2, 'approve', "Acme's Owner approving the second as it now reads");
    expect((await readAll([q1, q2])).map((p) => ({ status: p.status, approval: p.approval })), 'both left approved').toEqual([
      { status: 'scheduled', approval: 'approved' },
      { status: 'scheduled', approval: 'approved' },
    ]);
  }, LONG);
});

describe('races', () => {
  it("a decision from the first post racing a 'following' change from it, its change alone, its deletion, or a 'following' change from the second, over rounds: no deadlock, each round one of the two orders, no post approved in words its approver was not shown, none of them sent, every post still waiting decidable", async () => {
    const kinds = ['following from the first', 'the first alone', 'the first deleted', 'following from the second'] as const;
    const start = await deadlocks();
    const problems: string[] = [];
    const orders: Record<string, { decidedFirst: number; changedFirst: number }> = {};
    let goes = 0;
    let n = 0;
    for (const kind of kinds) {
      orders[kind] = { decidedFirst: 0, changedFirst: 0 };
      for (let round = 0; round < 6; round++) {
        n++;
        const words = `Ramen race ${n}`;
        const changed = `Ramen race ${n}, changed while it waits`;
        const ids = await series(words, later(2 * DAY + n * MINUTE), 'day', 3, true);
        const [p1, p2] = ids as [string, string, string];
        const shown = await read(p1);
        const decision = () => owner().call('campaigns.approval.decide', { id: p1, decision: 'approve', contentVersion: shown.contentVersion });
        const change = () =>
          kind === 'the first deleted'
            ? sam().call('social.posts.delete', { id: p1 })
            : sam().call('social.posts.update', { id: kind === 'following from the second' ? p2 : p1, text: changed, ...(kind === 'the first alone' ? {} : { series: 'following' }) });
        const held = (round % 3) * 20;
        const [d, c] = round % 2 === 0 ? await Promise.all([decision(), pause(held).then(change)]) : await Promise.all([pause(held).then(decision), change()]);
        const posts = (await Promise.all(ids.map(async (id) => sam().call('social.posts.get', { id })))).flatMap((got) => (got.ok ? [got.data as Post] : []));
        const unseen = posts.filter((p) => p.text === changed && p.approval === 'approved').map((p) => p.id);
        const stale = (await kept(ids)).filter((r) => r.approval === 'approved' && r.approved !== r.version).map((r) => r.id);
        const left = await stranded(ids);
        const order = orders[kind];
        if (order) order[code(d) === 'ok' ? 'decidedFirst' : 'changedFirst'] += 1;
        goes += posts.filter((p) => p.status === 'scheduled' && p.approval === 'approved').length;
        if (code(c) !== 'ok' || !['ok', 'invalid_input', 'not_found'].includes(code(d)) || unseen.length > 0 || stale.length > 0 || left.length > 0) {
          problems.push(JSON.stringify({ kind, round, decision: d.ok ? 'ok' : d.error, change: c.ok ? 'ok' : c.error, unseen, stale, stranded: left }));
        }
      }
    }
    await pause(10_500);
    const deadlocked = (await deadlocks()) - start;
    console.log(`SERIES-APPROVAL races ${JSON.stringify({ orders, goes, deadlocked, problems })}`);
    expect({ problems, deadlocked }, 'every round one of the serial orders: no unseen approval, none stranded, no deadlock').toEqual({ problems: [], deadlocked: 0 });
    await h.clock.advance(2 * DAY + HOUR);
    await h.clock.advance(2 * DAY);
    await until(() => sentTo('Ramen race ').length >= goes, 'every approved post going out', 10 * MINUTE);
    await aWhile();
    const sent = sentTo('Ramen race ');
    expect({ count: sent.length, changed: sent.filter((p) => p.text.includes('changed while it waits')).map((p) => p.text) }, 'each approved post went once; none in the changed words').toEqual({ count: goes, changed: [] });
  }, LONG);
});

describe("'following' saves sending unchanged fields", () => {
  it("through the API, a 'following' save sending every field of the post as read changes the later posts only where it changes this post: notes alone keep them approved with their own accounts, media, link, first comment, versions and tags; new words reach their words alone, and they are asked again", async () => {
    const draft = ok<Post>(
      await sam().call('social.posts.create', {
        accountIds: [social.id],
        text: 'Kaedama club',
        media: [PHOTO],
        link: 'https://harboursideramen.example/club',
        firstComment: 'Book a stool at the counter.',
        versions: { [social.id]: { text: 'Kaedama club in the kitchen', media: [PHOTO] } },
        notes: 'Club night',
        tags: ['club'],
      }),
      "Sam drafting the club post with a photo, a link, a first comment and the kitchen page's own version",
    );
    ok(await sam().call('campaigns.approval.request', { id: draft.id, approverIds: [ownerId()] }), "Sam sending it to Acme's Owner");
    const done = ok<Scheduled>(await sam().call('social.posts.schedule', { id: draft.id, at: later(2 * DAY), repeat: { every: 'week', count: 4 } }), 'Sam repeating it weekly, four times');
    const ids = [draft.id, ...done.repeats];
    const [p1, p2, p3, p4] = ids as [string, string, string, string];
    await decide(p1, 'approve', "Acme's Owner approving the series");
    await following(
      p3,
      { accountIds: [social.id, bar.id], media: [KITCHEN], link: 'https://harboursideramen.example/bar', firstComment: 'Walk-ins welcome at the bar.', versions: { [bar.id]: { text: 'Kaedama club at the bar' } }, notes: 'Bar night', tags: ['bar'] },
      'Sam moving the series from the third to both pages, with its own photo, link, first comment, version, notes and tags',
    );
    await decide(p3, 'approve', "Acme's Owner approving the change from the third");
    const own = await read(p3);
    const second = await read(p2);
    const resend = (p: Post) => ({
      accountIds: p.accountIds,
      text: p.text,
      media: p.media.map(mediaIn),
      link: p.link,
      firstComment: p.firstComment,
      versions: Object.fromEntries(Object.entries(p.versions).map(([id, v]) => [id, { ...v, ...(v.media === undefined ? {} : { media: v.media.map(mediaIn) }) }])),
      notes: p.notes,
      tags: p.tags,
    });
    const parts = (p: Post | undefined) => ({ accounts: p?.accountIds, media: p?.media.map((m) => m.url), link: p?.link, firstComment: p?.firstComment, versions: p?.versions, tags: p?.tags });
    expect({ own: parts(own), approvals: (await readAll(ids)).map((p) => p.approval) }, 'guard: the third holds its own parts; all approved').toEqual({
      own: { accounts: [social.id, bar.id], media: [KITCHEN.url], link: 'https://harboursideramen.example/bar', firstComment: 'Walk-ins welcome at the bar.', versions: { [bar.id]: { text: 'Kaedama club at the bar' } }, tags: ['bar'] },
      approvals: ids.map(() => 'approved'),
    });

    const noted = await following(p2, { ...resend(second), notes: 'Club night: corn butter on the house' }, 'Sam resending the second as read, with new notes, for the series');
    const one = await readAll(ids);
    console.log(`SERIES-APPROVAL resend notes ${JSON.stringify(one.map((p) => ({ ...parts(p), text: p.text, notes: p.notes, status: p.status, approval: p.approval })))}`);
    expect(
      { also: noted.alsoChanged, texts: one.map((p) => p.text), notes: one.map((p) => p.notes), second: parts(one[1]), later: [parts(one[2]), parts(one[3])], statuses: one.map((p) => p.status), approvals: one.map((p) => p.approval) },
      'the notes reach the later posts; each keeps its own parts and stays approved',
    ).toEqual({
      also: [p3, p4],
      texts: ids.map(() => 'Kaedama club'),
      notes: ['Club night', 'Club night: corn butter on the house', 'Club night: corn butter on the house', 'Club night: corn butter on the house'],
      second: parts(second),
      later: [parts(own), parts(own)],
      statuses: ids.map(() => 'scheduled'),
      approvals: ids.map(() => 'approved'),
    });

    const again = await read(p2);
    await following(p2, { ...resend(again), text: 'Kaedama club: second bowl free' }, 'Sam resending the second as read, with new words, for the series');
    const two = await readAll(ids);
    console.log(`SERIES-APPROVAL resend words ${JSON.stringify(two.map((p) => ({ ...parts(p), text: p.text, status: p.status, request: p.approvalRequest })))}`);
    expect(
      {
        texts: two.map((p) => p.text),
        second: parts(two[1]),
        later: [parts(two[2]), parts(two[3])],
        statuses: two.map((p) => p.status),
        oneRequest: two.slice(2).every((p) => p.approvalRequest?.requestId === two[1]?.approvalRequest?.requestId) && two[1]?.approvalRequest?.status === 'waiting',
      },
      'the new words reach the later posts, which keep their own parts; they wait on one request',
    ).toEqual({
      texts: ['Kaedama club', 'Kaedama club: second bowl free', 'Kaedama club: second bowl free', 'Kaedama club: second bowl free'],
      second: parts(second),
      later: [parts(own), parts(own)],
      statuses: ['scheduled', 'waiting-approval', 'waiting-approval', 'waiting-approval'],
      oneRequest: true,
    });
  }, LONG);
});

describe('pinned', () => {
  it('regression: the first post changed alone while its series waits, the rest approved from the second, then the change undone: the first is back in its series waiting on no request, and no one can decide it (the undo withdraws the request it was asked on its own, and its series\' request was decided)', async () => {
    const ids = await series('Abura soba Saturday', later(3 * DAY), 'week', 3, true);
    const [p1, p2] = ids as [string, string, string];
    ok(await sam().call('social.posts.update', { id: p1, text: 'Abura soba Saturday: extra garlic' }), 'Sam changing the first alone');
    await decide(p2, 'approve', "Acme's Owner approving from the second");
    const undone = await sam().call('activity-log.undo', { entryId: await entryOf(h, 'social.posts.update', p1) });
    const after = await readAll(ids);
    console.log(`SERIES-APPROVAL first undone ${JSON.stringify({ undone, after: after.map((p) => ({ text: p.text, series: p.seriesId, status: p.status, approval: p.approval, request: p.approvalRequest })) })}`);
    const decided = await owner().call('campaigns.approval.decide', { id: p1, decision: 'approve' });
    expect({ stranded: await stranded(ids), decided: code(decided) }, 'every post waiting can be decided, and the first is').toEqual({ stranded: [], decided: 'ok' });
  }, LONG);

  it('regression: a later post changed alone while its series waits, the rest approved from the first, then the change undone: it is back in its series waiting on no request, and no one can decide it (the undo withdraws the request it was asked on its own, and its series\' request was decided)', async () => {
    const ids = await series('Kara miso Sunday', later(3 * DAY), 'week', 4, true);
    const [p1, , p3] = ids as [string, string, string, string];
    ok(await sam().call('social.posts.update', { id: p3, text: 'Kara miso Sunday: extra hot' }), 'Sam changing the third alone');
    await decide(p1, 'approve', "Acme's Owner approving from the first");
    const undone = await sam().call('activity-log.undo', { entryId: await entryOf(h, 'social.posts.update', p3) });
    const after = await readAll(ids);
    console.log(`SERIES-APPROVAL later undone ${JSON.stringify({ undone, after: after.map((p) => ({ text: p.text, series: p.seriesId, status: p.status, approval: p.approval, request: p.approvalRequest })) })}`);
    const decided = await owner().call('campaigns.approval.decide', { id: p3, decision: 'approve' });
    expect({ stranded: await stranded(ids), decided: code(decided) }, 'every post waiting can be decided, and the third is').toEqual({ stranded: [], decided: 'ok' });
  }, LONG);

  it('regression: the first post changed alone while its series waits, approved on its own request, then the change undone: the request it held passes back to it outside the series, and the later posts wait on no request no one can decide', async () => {
    const ids = await series('Mazemen Monday', later(3 * DAY), 'week', 3, true);
    const [p1] = ids as [string, string, string];
    ok(await sam().call('social.posts.update', { id: p1, text: 'Mazemen Monday: extra yolk' }), 'Sam changing the first alone');
    await decide(p1, 'approve', "Acme's Owner approving the first on its own request");
    const undone = await sam().call('activity-log.undo', { entryId: await entryOf(h, 'social.posts.update', p1) });
    const after = await readAll(ids);
    console.log(`SERIES-APPROVAL first approved undone ${JSON.stringify({ undone, after: after.map((p) => ({ text: p.text, series: p.seriesId, status: p.status, approval: p.approval, request: p.approvalRequest })) })}`);
    const decided = await owner().call('campaigns.approval.decide', { id: ids[1], decision: 'approve' });
    expect({ stranded: await stranded(ids), decided: code(decided) }, 'the second and third still wait on a request that can decide them, and the second is decided').toEqual({ stranded: [], decided: 'ok' });
  }, LONG);

  it('regression: the first and second posts each changed alone at the same moment while their series waits leave the later posts waiting on no request, and no one can decide them (each change reads the other post as still in the series: the first post\'s request passes to the second, which has left it)', async () => {
    const problems: string[] = [];
    for (let round = 0; round < 8; round++) {
      const ids = await series(`Pair ${round} ramen`, later(3 * DAY + round * MINUTE), 'day', 4, true);
      const [p1, p2] = ids as [string, string, string, string];
      const [a, b] = await Promise.all([
        sam().call('social.posts.update', { id: p1, text: `Pair ${round} ramen: the first changed` }),
        sam().call('social.posts.update', { id: p2, text: `Pair ${round} ramen: the second changed` }),
      ]);
      const left = await stranded(ids);
      if (code(a) !== 'ok' || code(b) !== 'ok' || left.length > 0) {
        const posts = await readAll(ids);
        problems.push(JSON.stringify({ round, a: code(a), b: code(b), stranded: left.map((id) => ids.indexOf(id) + 1), posts: posts.map((p) => ({ series: p.seriesId, approval: p.approval, request: p.approvalRequest?.status ?? null })) }));
      }
    }
    console.log(`SERIES-APPROVAL pairs ${JSON.stringify(problems)}`);
    expect(problems, 'no round leaves a post waiting on nothing').toEqual([]);
  }, LONG);

  it('a revised link-only series gives staff a sharing task and the client can approve the new wording from a fresh review link', async () => {
    const original = 'Shio Saturday by the harbour';
    const revised = 'Shio Saturday: yuzu shio this week';
    const reviewer = 'owner@harboursideramen.example';
    const draft = ok<Post>(await sam().call('social.posts.create', { accountIds: [social.id], text: original }), 'Sam drafting');
    const firstLink = ok<{ url: string }>(await sam().call('campaigns.review-links.create', { id: draft.id, email: reviewer }), 'make the first client review link');
    const scheduled = ok<Scheduled>(await sam().call('social.posts.schedule', { id: draft.id, at: later(2 * DAY), repeat: { every: 'week', count: 3 } }), 'repeat the original');
    const [second, third] = scheduled.repeats;
    if (!second || !third) throw new Error('the two following posts should exist');
    await following(second, { text: revised }, 'change the last two posts');
    ok(await visitor().call('campaigns.approval.decide', { id: draft.id, decision: 'approve', link: tokenOf(firstLink.url) }), 'client signs off the original');

    const waiting = await read(second);
    expect(waiting.text).toBe(revised);
    expect(waiting.status).toBe('waiting-approval');
    expect((await read(third)).status).toBe('waiting-approval');
    const sharingTask = async () => {
      await h.engine?.settle();
      return ok<{ items: (Attention & { title: string; fix: { url: string | null } })[] }>(
        await sam().call('needs-attention.list', {}), 'read the author’s sharing tasks',
      ).items.find(item => item.about?.id === second && item.fix.url);
    };
    await expect.poll(async () => Boolean(await sharingTask()), { timeout: 6000 }).toBe(true);
    const task = await sharingTask();
    if (!task?.fix.url) throw new Error('the sharing task must lead to the revised post');
    const browser = await h.browser();
    const staff = await browser.page({ as: SAM, subAccount: 'Acme' });
    try {
      await staff.goto(task.fix.url);
      expect(await staff.locator('#post-text').inputValue()).toBe(revised);
      await staff.getByRole('button', { name: /get review link/i }).click();
      const address = (await staff.getByTestId('review-link-url').innerText()).trim();
      expect(address !== firstLink.url, 'a fresh client review link is available').toBe(true);
      const fresh = new URL(address);
      const client = await browser.page({ host: fresh.host, phone: { width: 390, height: 844 } });
      try {
        await client.goto(fresh.href);
        await client.getByText(revised, { exact: true }).first().waitFor();
        expect((await read(second)).status, 'viewing both sides leaves client sign-off outstanding').toBe('waiting-approval');
        await client.getByTestId('campaign-review-approve').click();
        await client.getByTestId('campaign-review-done').waitFor();
      } finally {
        await client.context().close();
      }
    } finally {
      await staff.context().close();
    }
    expect((await read(draft.id)).text).toBe(original);
    expect((await read(draft.id)).approval).toBe('approved');
    for (const id of [second, third]) {
      const post = await read(id);
      expect(post.text).toBe(revised);
      expect(post.approval).toBe('approved');
    }
  }, LONG);

  it('editing a post after client sign-off asks staff to share the revised post for another client decision', async () => {
    const draft = ok<Post>(await sam().call('social.posts.create', {
      accountIds: [social.id], text: 'Ramen tasting starts at seven',
    }), 'draft the tasting invitation');
    const { url } = ok<{ url: string }>(await sam().call('campaigns.review-links.create', {
      id: draft.id, email: 'events@harboursideramen.example',
    }), 'ask the client to check the invitation');
    const link = tokenOf(url);
    ok(await sam().call('social.posts.schedule', { id: draft.id, at: later(3 * DAY) }), 'schedule the draft');
    ok(await visitor().call('campaigns.approval.decide', { id: draft.id, decision: 'approve', link }), 'client approves the original time');
    const approved = await read(draft.id);
    expect(approved.approval).toBe('approved');

    ok(await sam().call('social.posts.update', { id: draft.id, text: 'Ramen tasting starts at eight' }), 'agency corrects the time');
    const edited = await read(draft.id);
    expect(edited.contentVersion).toBeGreaterThan(approved.contentVersion);
    expect(edited.status).toBe('waiting-approval');
    const oldPreview = await visitor().call('campaigns.review-links.open', { link });
    if (oldPreview.ok) expect((oldPreview.data as { waiting: boolean }).waiting).toBe(false);
    await visitor().call('campaigns.approval.decide', { id: draft.id, decision: 'approve', link });
    expect((await read(draft.id)).status, 'a repeated click on the old link cannot clear the new hold').toBe('waiting-approval');
    await expect.poll(async () => {
      await h.engine?.settle();
      const { items } = ok<{ items: (Attention & { fix: { url: string | null } })[] }>(
        await sam().call('needs-attention.list', {}), 'read the author’s sharing tasks',
      );
      return items.some((item) => item.about?.id === draft.id && Boolean(item.fix.url));
    }, { timeout: 6000 }).toBe(true);

    const browser = await h.browser();
    const staff = await browser.page({ as: SAM, subAccount: 'Acme', phone: { width: 390, height: 844 } });
    try {
      await staff.goto('/s/' + h.world.subAccount('Acme').id + '/contacts');
      await staff.getByTestId('needs-attention').click();
      const menu = staff.getByTestId('needs-attention-list');
      const task = menu.getByRole('listitem').filter({ hasText: 'events@harboursideramen.example' });
      await task.getByRole('button', { name: 'Share review link' }).click();
      expect(await staff.locator('#post-text').inputValue()).toBe('Ramen tasting starts at eight');
      await menu.waitFor({ state: 'hidden', timeout: 4000 });
      await staff.getByRole('button', { name: /get review link/i }).click();
      await staff.getByTestId('review-link-url').waitFor();
    } finally {
      await staff.context().close();
    }
  }, LONG);

  it('a client can reopen an undecided mixed review link after the agency edits the draft', async () => {
    const original = 'Ramen workshop opens Friday';
    const revised = 'Ramen workshop opens Saturday';
    const draft = ok<Post>(await sam().call('social.posts.create', {
      accountIds: [social.id], text: original, scheduledAt: later(7 * DAY),
    }), 'draft a future invitation');
    ok(await sam().call('campaigns.approval.request', { id: draft.id, approverIds: [ownerId()] }), 'ask a staff reviewer');
    const { url } = ok<{ url: string }>(await sam().call('campaigns.review-links.create', {
      id: draft.id, email: 'workshop@harboursideramen.example',
    }), 'share the same undecided request with the client');
    const browser = await h.browser();
    const client = await browser.page({ host: new URL(url).host, phone: { width: 390, height: 844 } });
    try {
      await client.goto(url);
      await client.getByText(original, { exact: true }).first().waitFor();
      const before = await read(draft.id);
      await following(draft.id, { text: revised }, 'change the day while both reviewers are still considering the invitation');
      const stale = await visitor().call('campaigns.approval.decide', {
        id: draft.id, link: tokenOf(url), decision: 'approve', contentVersion: before.contentVersion,
      });
      expect(stale.ok, 'the client cannot approve Saturday based on the Friday version they saw').toBe(false);
      const pending = await read(draft.id);
      expect(pending.approval).toBe('requested');
      expect(pending.approvalRequest?.status).toBe('waiting');
      await client.reload();
      await client.getByText(revised, { exact: true }).first().waitFor();
      await client.getByTestId('campaign-review-approve').click();
      await client.getByTestId('campaign-review-done').waitFor();
      expect((await read(draft.id)).approval).toBe('approved');
    } finally {
      await client.context().close();
    }
  }, LONG);
});
