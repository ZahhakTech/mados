// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { socialAvailabilityFromEnv } from '@mados/marketing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
afterEach(() => {
  if (h) setting(undefined);
});

const SLOW = 4 * 60_000;
const ADMIN = 'Acme Admin';
const admin = (): Driver => rest(h, ADMIN, 'Acme');
const sam = (): Driver => rest(h, 'Sam', 'Acme');
const visitor = (): Driver => h.anonymous('Harbor Digital', 'Acme').driver('rest');
const MINUTE = 60_000;

const LATER = ['linkedin', 'linkedin-page', 'pinterest', 'threads', 'tiktok', 'x', 'youtube'];
const FAKES = ['fake-social', 'fake-photos', 'fake-shorts', 'fake-posts'];
const soon = (label: string) => `${label} is not available yet; it is coming soon.`;

function setting(value: string | undefined): readonly string[] | null {
  const names = socialAvailabilityFromEnv(value === undefined ? {} : { MADOS_SOCIAL_NETWORKS: value });
  h.fakes.marketing.available.names = names;
  return names;
}

const fake = (network: string) => {
  const m = h.fakes.marketing;
  return network === 'fake-photos' ? m.photos : network === 'fake-shorts' ? m.shorts : network === 'fake-posts' ? m.posts : m.social;
};

const words = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 300)}` : `${o.error.code} ${o.error.message} ${JSON.stringify(o.error.fields ?? [])}`);

interface Listed {
  networks: { name: string; label: string; kind: string }[];
  comingSoon: { name: string; label: string; kind: string }[];
}
async function listed(): Promise<Listed> {
  return ok<Listed>(await sam().call('social-accounts.networks', {}), 'listing the networks');
}

interface Account {
  id: string;
  network: string;
  status: string;
}

async function connected(network: string): Promise<{ account: Account; ref: string }> {
  const f = fake(network);
  const { ref } = f.account({ name: `Bayside Dental ${network} ${Math.random().toString(36).slice(2, 6)}` });
  const { code } = f.approve([ref]);
  const out = ok<{ accounts: Account[] }>(await admin().call('social-accounts.connect', { network, code }), `connecting an account on ${network}`);
  const account = out.accounts[0];
  if (!account) throw new Error(`no account connected on ${network}`);
  return { account, ref };
}

interface Post {
  id: string;
  status: string;
  targets: { accountId: string; status: string; reason: string | null }[];
}
async function draft(accountIds: string[], text: string): Promise<Post> {
  return ok<Post>(await sam().call('social.posts.create', { accountIds, text }), 'drafting a post');
}
async function post(id: string): Promise<Post> {
  return ok<Post>(await sam().call('social.posts.get', { id }), 'reading the post');
}

describe('the setting', () => {
  it('unset, empty or only commas keeps every network; names are taken in any case with spaces around them, once each; a name no network has matches nothing', () => {
    const read = (value: string | undefined) => socialAvailabilityFromEnv(value === undefined ? {} : { MADOS_SOCIAL_NETWORKS: value });
    expect({
      unset: read(undefined),
      empty: read(''),
      spaces: read('   '),
      commas: read(' , ,'),
      mixed: read(' Facebook, INSTAGRAM ,google-business'),
      twice: read('facebook,Facebook,facebook '),
      unknown: read('myspace'),
      typo: read('facebok,instagram'),
    }).toEqual({
      unset: null,
      empty: null,
      spaces: null,
      commas: null,
      mixed: ['facebook', 'instagram', 'google-business'],
      twice: ['facebook'],
      unknown: ['myspace'],
      typo: ['facebok', 'instagram'],
    });
  });

  it('a setting naming Facebook, Instagram, Google Business Profile and YouTube leaves each of them that is set up available and the others coming soon', async () => {
    const names = ['facebook', 'google-business', 'instagram', 'youtube'];
    setting(undefined);
    const setUp = (await listed()).networks.map((n) => n.name);
    const open = names.filter((n) => setUp.includes(n)).sort();
    setting(names.join(','));
    const l = await listed();
    expect({
      available: l.networks.map((n) => n.name).sort(),
      laterSoon: LATER.filter((n) => l.comingSoon.some((s) => s.name === n)),
      fakesSoon: FAKES.filter((n) => l.comingSoon.some((s) => s.name === n)),
      both: l.networks.filter((n) => l.comingSoon.some((s) => s.name === n.name)).map((n) => n.name),
    }).toEqual({ available: open, laterSoon: LATER.filter((n) => !open.includes(n)), fakesSoon: FAKES, both: [] });
  }, SLOW);

  it('unset lists none coming soon; set, each network the install knows is either available or coming soon, with its label and kind', async () => {
    setting(undefined);
    const all = await listed();
    expect(all.comingSoon).toEqual([]);
    setting('Fake-Social, instagram ,nosuchnetwork');
    const some = await listed();
    expect(some.networks.map((n) => n.name).sort()).toEqual(['fake-social', 'instagram']);
    const known = [...all.networks.map((n) => n.name)].sort();
    expect([...some.networks, ...some.comingSoon].map((n) => n.name).sort()).toEqual(known);
    const photos = some.comingSoon.find((n) => n.name === 'fake-photos');
    expect(photos).toEqual({ name: 'fake-photos', label: 'Fake Photos', kind: 'profile' });
  }, SLOW);

  it('regression: semicolons and spaces separate names as commas do, and a value holding anything that is not a name closes every network', async () => {
    const read = (value: string) => socialAvailabilityFromEnv({ MADOS_SOCIAL_NETWORKS: value });
    expect({ semicolon: read('facebook;instagram'), space: read('facebook instagram'), both: read(' Facebook ; instagram,  google-business '), notAName: read('facebook;insta*gram') }).toEqual({
      semicolon: ['facebook', 'instagram'],
      space: ['facebook', 'instagram'],
      both: ['facebook', 'instagram', 'google-business'],
      notAName: [],
    });
    setting('facebook;instagram');
    const two = (await listed()).networks.map((n) => n.name).sort();
    setting('facebook instagram');
    const spaced = (await listed()).networks.map((n) => n.name).sort();
    setting('facebook;insta*gram');
    const closed = await listed();
    expect({ two, spaced, closed: closed.networks.map((n) => n.name), facebookSoon: closed.comingSoon.some((n) => n.name === 'facebook') }).toEqual({
      two: ['facebook', 'instagram'],
      spaced: ['facebook', 'instagram'],
      closed: [],
      facebookSoon: true,
    });
  }, SLOW);
});

describe('connecting', () => {
  it('a network coming soon is refused with its one message, with a code or for its sign-in link, and connects nothing; one available connects; an unknown name is refused as before', async () => {
    setting('fake-social');
    const f = fake('fake-photos');
    const { ref } = f.account({ name: 'Bayside Dental photos' });
    const { code } = f.approve([ref]);
    const before = ok<{ accounts: Account[] }>(await admin().call('social-accounts.list', {}), 'listing accounts').accounts.length;
    const withCode = await admin().call('social-accounts.connect', { network: 'fake-photos', code });
    const forLink = await admin().call('social-accounts.connect', { network: 'fake-photos' });
    const unknown = await admin().call('social-accounts.connect', { network: 'nosuchnetwork', code: 'x' });
    const after = ok<{ accounts: Account[] }>(await admin().call('social-accounts.list', {}), 'listing accounts').accounts.length;
    expect({ withCode: words(withCode).includes(soon('Fake Photos')) && !withCode.ok && withCode.error.code, forLink: words(forLink).includes(soon('Fake Photos')) && !forLink.ok && forLink.error.code, added: after - before }).toEqual({
      withCode: 'invalid_input',
      forLink: 'invalid_input',
      added: 0,
    });
    expect(unknown.ok ? 'ok' : unknown.error.code).toBe('invalid_input');
    expect(words(unknown)).not.toContain('coming soon');
    const social = await connected('fake-social');
    expect(social.account.status).toBe('connected');
  }, SLOW);

  it("a client's invite lists a network coming soon with no sign-in link, and its connect is refused with the code of a sign-in begun while it was available", async () => {
    setting(undefined);
    const made = ok<{ url: string }>(await admin().call('social-accounts.invites.create', { email: `client.${Date.now()}@baysidedental.example` }), 'inviting the client');
    const invite = decodeURIComponent(new URL(made.url).pathname.split('/').filter(Boolean).at(-1) ?? '');
    const begun = ok<{ signInUrl: string | null }>(await visitor().call('social-accounts.invites.connect', { invite, network: 'fake-photos' }), 'the client starting Fake Photos’s sign-in');
    expect(begun.signInUrl).not.toBeNull();
    const f = fake('fake-photos');
    const { ref } = f.account({ name: 'Client photos' });
    const { code } = f.approve([ref]);
    setting('fake-social');
    const opened = ok<{ networks: { name: string; signInUrl: string }[]; comingSoon: { name: string; label: string; kind: string }[] }>(await visitor().call('social-accounts.invites.open', { invite }), 'opening the invite');
    const finished = await visitor().call('social-accounts.invites.connect', { invite, network: 'fake-photos', code });
    const link = await visitor().call('social-accounts.invites.connect', { invite, network: 'fake-photos' });
    const throughIt = ok<{ accounts: Account[] }>(await visitor().call('social-accounts.invites.open', { invite }), 'opening it again').accounts;
    expect({
      listed: opened.networks.map((n) => n.name),
      soon: opened.comingSoon.some((n) => n.name === 'fake-photos' && n.label === 'Fake Photos'),
      soonHasLink: opened.comingSoon.some((n) => 'signInUrl' in n),
      finished: !finished.ok && finished.error.code === 'invalid_input' && words(finished).includes(soon('Fake Photos')),
      link: !link.ok && link.error.code === 'invalid_input' && words(link).includes(soon('Fake Photos')),
      connectedThroughIt: throughIt.filter((a) => a.network === 'fake-photos').length,
    }).toEqual({ listed: ['fake-social'], soon: true, soonHasLink: false, finished: true, link: true, connectedThroughIt: 0 });
    const social = fake('fake-social');
    const s = social.account({ name: 'Client page' });
    const yes = await visitor().call('social-accounts.invites.connect', { invite, network: 'fake-social', code: social.approve([s.ref]).code });
    expect(yes.ok ? (yes.data as { accounts: Account[] }).accounts.length : words(yes)).toBe(1);
  }, SLOW);
});

describe('posting', () => {
  it('an account connected before its network went coming soon: validate names it, schedule, publish and import refuse it with the one message, nothing reaches the network; the other account’s post goes', async () => {
    setting(undefined);
    const photos = await connected('fake-photos');
    const social = await connected('fake-social');
    setting('fake-social');
    const both = await draft([photos.account.id, social.account.id], 'Free check-ups this week at Bayside Dental.');
    const validated = ok<{ ok: boolean; problems: { accountId: string | null; message: string }[] }>(await sam().call('social.posts.validate', { id: both.id }), 'validating');
    const scheduled = await sam().call('social.posts.schedule', { id: both.id, at: new Date(h.clock.now() + 60 * MINUTE).toISOString() });
    const published = await sam().call('social.posts.publish', { id: both.id });
    const imported = ok<{ rows: { status: string; reason: string | null }[] }>(
      await sam().call('social.posts.import', { csv: `text,at,accounts\nWhitening offer all month,${new Date(h.clock.now() + 2 * 60 * MINUTE).toISOString()},${photos.account.id}\n`, columns: { text: 'text', at: 'at', accounts: 'accounts' }, preview: true }),
      'importing a row for the photos account',
    );
    expect({
      problem: validated.problems.filter((p) => p.accountId === photos.account.id).map((p) => p.message.includes(soon('Fake Photos'))),
      others: validated.problems.filter((p) => p.accountId !== photos.account.id).length,
      scheduled: !scheduled.ok && scheduled.error.code === 'invalid_input' && words(scheduled).includes(soon('Fake Photos')),
      published: !published.ok && words(published).includes(soon('Fake Photos')),
      imported: imported.rows.map((r) => [r.status, (r.reason ?? '').includes(soon('Fake Photos'))]),
      reached: fake('fake-photos').posts(photos.ref).filter((p) => p.payload !== null).length,
    }).toEqual({ problem: [true], others: 0, scheduled: true, published: true, imported: [['rejected', true]], reached: 0 });
    const alone = await draft([social.account.id], 'Free check-ups this week at Bayside Dental.');
    ok(await sam().call('social.posts.publish', { id: alone.id }), 'publishing to the available account');
    expect(fake('fake-social').posts(social.ref).filter((p) => p.payload !== null).length).toBe(1);
  }, SLOW);

  it('a post queued for an account whose network then goes coming soon does not leave, failing with the one message; the account still syncs and disconnects', async () => {
    setting(undefined);
    const photos = await connected('fake-photos');
    const social = await connected('fake-social');
    const p = await draft([photos.account.id, social.account.id], 'New patients welcome: book a check-up.');
    ok(await sam().call('social.posts.schedule', { id: p.id, at: new Date(h.clock.now() + 10 * MINUTE).toISOString() }), 'scheduling while both are available');
    setting('fake-social');
    await h.clock.advance(15 * MINUTE);
    const after = await post(p.id);
    const target = after.targets.find((x) => x.accountId === photos.account.id);
    expect({
      photos: target?.status,
      reason: (target?.reason ?? '').includes(soon('Fake Photos')),
      social: after.targets.find((x) => x.accountId === social.account.id)?.status,
      reached: fake('fake-photos').posts(photos.ref).filter((x) => x.payload !== null).length,
    }).toEqual({ photos: 'failed', reason: true, social: 'published', reached: 0 });
    const synced = await admin().call('social.posts.sync', { accountId: photos.account.id });
    expect(synced.ok ? 'ok' : words(synced)).toBe('ok');
    const gone = ok<Account>(await admin().call('social-accounts.disconnect', { id: photos.account.id }), 'disconnecting the photos account');
    expect(gone.status).toBe('disconnected');
    setting(undefined);
    const again = await connected('fake-photos');
    ok(await sam().call('social.posts.publish', { id: (await draft([again.account.id], 'Back on Fake Photos.')).id }), 'publishing once it is available');
    expect(fake('fake-photos').posts(again.ref).filter((x) => x.payload !== null).length).toBe(1);
  }, SLOW);
});

describe('competitors', () => {
  it('choosing public accounts to compare with on a network coming soon is refused with the one message', async () => {
    setting(undefined);
    await connected('fake-social');
    fake('fake-social').publicAccount('rivaldental', { followers: 1_200 }, 'Rival Dental');
    setting('fake-photos');
    const refused = await admin().call('social.insights.competitors.update', { network: 'fake-social', handles: ['@rivaldental'] });
    expect({ code: refused.ok ? 'ok' : refused.error.code, said: words(refused).includes(soon('Fake Social')) }).toEqual({ code: 'invalid_input', said: true });
    setting(undefined);
    const taken = await admin().call('social.insights.competitors.update', { network: 'fake-social', handles: ['@rivaldental'] });
    expect(taken.ok ? 'ok' : words(taken)).toBe('ok');
    ok(await admin().call('social.insights.competitors.update', { network: 'fake-social', handles: [] }), 'removing it again');
  }, SLOW);
});
