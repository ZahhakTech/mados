// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS, type RoleAction } from '@mados/tools';
import { newId } from '@mados/shared';
import { boot, defaultTools, type BootOptions, type Driver, type Harness, type Outcome } from '../src/index.ts';

export const OWNER = 'Owner of Harbor';
export const JUNIPER = 'Owner of Juniper';
export const KESTREL = 'Owner of Kestrel';

export function bootShared(options: Omit<BootOptions, 'tools'> = {}): Promise<Harness> {
  return boot({ tools: defaultTools, ...options });
}

export const sub = (h: Harness, name: string): string => h.world.subAccount(name).id;

export const acct = (h: Harness, who: string = OWNER): Driver => h.as(who, { subAccount: null }).driver('rest');

export const inSub = (h: Harness, subAccount: string, who: string = OWNER): Driver => h.as(who, { subAccount }).driver('rest');

export function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

export const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
export const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : JSON.stringify(outcome.error));

function must(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const MODULES = ['contacts', 'notes', 'shared-items', 'snapshots', 'settings'];

export const ALL_RIGHTS: Record<string, readonly RoleAction[]> = Object.fromEntries(MODULES.map((m) => [m, [...ROLE_ACTIONS]]));

let roles = 0;

export async function asRole<T>(h: Harness, who: string, rights: Record<string, readonly RoleAction[]>, fn: () => Promise<T>): Promise<T> {
  const owner = await h.tenant(OWNER, null);
  const role = await h.roles.create(owner, { name: `Shared attack role ${++roles}`, rights: Object.fromEntries(Object.entries(rights).map(([m, a]) => [m, [...a]])) });
  if (!role.id) throw new Error('the Role has no id');
  await h.roles.assign(owner, h.world.user(who).id, { roleId: role.id });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, { builtIn: 'user' });
  }
}

export interface CopyOut {
  subAccountId: string;
  objectId: string;
  version: number;
  state: string;
}
export interface ItemOut {
  id: string;
  version: number;
  locked: boolean;
  copies: CopyOut[];
}
export interface PushOut {
  id: string;
  status: string;
  entryId: string | null;
  results: { subAccountId: string; status: string; reason: string | null }[];
}

export type Duplicates = 'allowed' | 'not-allowed';

const dupItems = new WeakMap<Harness, Set<string>>();

export async function dupItem(h: Harness, value: Duplicates, linkTo: readonly string[] = []): Promise<ItemOut> {
  const owner = acct(h);
  const item = ok<ItemOut>(await owner.call('shared-items.create', { kind: 'setting', name: `Duplicates ${newId().slice(-6)}`, key: 'contacts.duplicates', definition: { value } }), 'making the item');
  const made = dupItems.get(h) ?? new Set<string>();
  made.add(item.id);
  dupItems.set(h, made);
  if (linkTo.length === 0) return item;
  return ok<{ item: ItemOut }>(await owner.call('shared-items.link', { id: item.id, subAccountIds: linkTo.map((s) => sub(h, s)) }), 'linking the item').item;
}

export async function duplicatesIn(h: Harness, subAccount: string): Promise<Duplicates> {
  return ok<{ duplicates: Duplicates }>(await inSub(h, subAccount).call('contacts.settings.get', {}), `reading ${subAccount}'s duplicate rule`).duplicates;
}

export async function resetDuplicates(h: Harness): Promise<void> {
  for (const id of dupItems.get(h) ?? []) {
    const now = await acct(h).call('shared-items.get', { id });
    if (!now.ok) continue;
    const linked = (now.data as ItemOut).copies.filter((c) => c.state !== 'unlinked').map((c) => c.subAccountId);
    if (linked.length) ok(await acct(h).call('shared-items.unlink', { id, subAccountIds: linked }), 'unlinking an earlier item');
  }
  for (const s of ['Acme', 'Birch', 'Cedar']) {
    const now = await duplicatesIn(h, s);
    if (now !== 'allowed') ok(await inSub(h, s).call('contacts.settings.update', { duplicates: 'allowed' }), 'resetting');
  }
}

export async function itemNow(h: Harness, id: string): Promise<ItemOut> {
  return ok<ItemOut>(await acct(h).call('shared-items.get', { id }), 'reading the item');
}

export const copyIn = (h: Harness, item: ItemOut, subAccount: string): CopyOut | undefined => item.copies.find((c) => c.subAccountId === sub(h, subAccount));

export async function pushNow(h: Harness, id: string): Promise<PushOut> {
  return ok<PushOut>(await acct(h).call('shared-items.pushes.get', { id }), 'reading the push');
}

export interface SnapOut {
  id: string;
  latestVersion: number;
  protected: boolean;
  versions: { version: number; items: { kind: string; sourceId: string; name: string }[] }[];
}
export interface JobOut {
  jobId: string;
  status: string;
  entryId: string | null;
  results: { subAccountId: string; status: string; copied: { kind: string; newId: string; name: string }[]; kept: { kind: string; name: string }[]; error: string | null }[];
}
export async function jobNow(h: Harness, jobId: string): Promise<JobOut> {
  const jobs = ok<{ jobs: JobOut[] }>(await acct(h).call('snapshots.history.get', { jobId }), 'reading the job').jobs;
  const job = jobs[0];
  if (!job) throw new Error(`the job ${jobId} is not in the history`);
  return job;
}

export interface TagOut {
  id: string;
  name: string;
  color: string | null;
}
export interface LinkOut {
  id: string;
  token: string;
  version: number | null;
  status: string;
}

export const uniqueName = (prefix: string): string => `${prefix} ${newId().slice(-8)}`;

export async function tagIn(h: Harness, subAccount: string, name: string, color: string | null = null): Promise<TagOut> {
  return ok<TagOut>(await inSub(h, subAccount).call('tags.create', { name, ...(color === null ? {} : { color }) }), `adding the tag ${name}`);
}

export async function tagsIn(h: Harness, subAccount: string, name?: string): Promise<TagOut[]> {
  const all = ok<{ tags: TagOut[] }>(await inSub(h, subAccount).call('tags.list', {}), `listing ${subAccount}'s tags`).tags;
  return name === undefined ? all : all.filter((t) => t.name.toLowerCase() === name.toLowerCase());
}

export async function fieldsIn(h: Harness, subAccount: string, name: string): Promise<{ id: string; name: string }[]> {
  const all = ok<{ fields: { id: string; name: string }[] }>(await inSub(h, subAccount).call('custom-fields.list', { kind: 'contact' }), `listing ${subAccount}'s fields`).fields;
  return all.filter((f) => f.name.toLowerCase() === name.toLowerCase());
}

export async function tagSnapshot(h: Harness, color = 'red'): Promise<{ snap: SnapOut; tag: TagOut }> {
  const tag = await tagIn(h, 'Acme', uniqueName('Snap tag'), color);
  const snap = ok<SnapOut>(await acct(h).call('snapshots.create', { name: uniqueName('Snapshot'), fromSubAccountId: sub(h, 'Acme'), items: [{ kind: 'tag', id: tag.id }] }), 'making the Snapshot');
  return { snap, tag };
}

export async function shareLink(h: Harness, snapshotId: string, input: Record<string, unknown> = {}): Promise<LinkOut> {
  return ok<LinkOut>(await acct(h).call('snapshots.share-links.create', { id: snapshotId, ...input }), 'sharing the Snapshot');
}

export async function applyStaysInReach(h: Harness): Promise<void> {
  const tag = await tagIn(h, 'Cedar', uniqueName('Snap tag'), 'red');
  const snap = ok<SnapOut>(await acct(h).call('snapshots.create', { name: uniqueName('Snapshot'), fromSubAccountId: sub(h, 'Cedar'), items: [{ kind: 'tag', id: tag.id }] }), 'making the Snapshot from Cedar');
  const outcome = await acct(h, 'Lee').call('snapshots.apply', { id: snap.id, subAccountIds: [sub(h, 'Birch'), sub(h, 'Acme')] });
  must(code(outcome) === 'not_found', `Lee applying to Birch and Acme: ${said(outcome)}`);
  must((await tagsIn(h, 'Birch', tag.name)).length === 0, `Birch got ${tag.name} from an apply that was refused`);
}

export async function applyTwiceCopiesOnce(h: Harness): Promise<void> {
  const { snap, tag } = await tagSnapshot(h);
  const first = await jobNow(h, ok<JobOut>(await acct(h).call('snapshots.apply', { id: snap.id, subAccountIds: [sub(h, 'Cedar')] }), 'the first apply').jobId);
  const second = await jobNow(h, ok<JobOut>(await acct(h).call('snapshots.apply', { id: snap.id, subAccountIds: [sub(h, 'Cedar')] }), 'the second apply').jobId);
  must(first.results[0]?.copied.length === 1, `the first apply copied ${JSON.stringify(first.results[0]?.copied)}`);
  const again = second.results[0];
  must(again?.copied.length === 0 && again.kept.length === 0, `the second apply copied or kept ${JSON.stringify(again)}`);
  must((await tagsIn(h, 'Cedar', tag.name)).length === 1, `Cedar holds ${tag.name} more than once`);
}

export async function closedLinksOpenNothing(h: Harness): Promise<void> {
  const { snap } = await tagSnapshot(h);
  const kestrel = acct(h, KESTREL);
  const revoked = await shareLink(h, snap.id);
  ok(await acct(h).call('snapshots.share-links.revoke', { id: revoked.id }), 'revoking');
  const expired = await shareLink(h, snap.id, { expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await h.pools.admin.query(`UPDATE snapshot_share_links SET expires_at = now() - interval '1 day' WHERE id = $1`, [expired.id]);
  const before = (await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM snapshots WHERE account_id = $1', [h.world.account('Kestrel').id])).rows[0]?.n;
  for (const [label, token] of [
    ['a revoked link', revoked.token],
    ['an expired link', expired.token],
    ['a made-up token', `${revoked.token.slice(0, -4)}AAAA`],
  ] as const) {
    const outcome = await kestrel.call('snapshots.import', { token });
    must(!outcome.ok, `Kestrel imported through ${label}`);
  }
  const after = (await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM snapshots WHERE account_id = $1', [h.world.account('Kestrel').id])).rows[0]?.n;
  must(before === after, `Kestrel's Snapshots went from ${before} to ${after}`);
}

export async function protectedStaysProtected(h: Harness): Promise<void> {
  const { snap } = await tagSnapshot(h);
  const link = await shareLink(h, snap.id, { protected: true });
  const kestrel = acct(h, KESTREL);
  const copy = ok<SnapOut>(await kestrel.call('snapshots.import', { token: link.token }), 'importing');
  const share = await kestrel.call('snapshots.share-links.create', { id: copy.id });
  must(code(share) === 'forbidden', `sharing a protected copy on: ${said(share)}`);
  const files = await kestrel.call('snapshots.get', { id: copy.id, files: true });
  must(code(files) === 'forbidden', `exporting a protected copy's files: ${said(files)}`);
}

export async function healthcareStarterHidden(h: Harness): Promise<void> {
  const owner = acct(h);
  const listed = ok<{ starters: { id: string; healthcare: boolean }[] }>(await owner.call('snapshots.starters.list', {}), 'listing starters');
  must(listed.starters.every((s) => !s.healthcare && s.id !== 'medical-clinic'), `a healthcare starter is listed: ${JSON.stringify(listed.starters)}`);
  for (const [tool, input] of [
    ['snapshots.copy', { starterId: 'medical-clinic' }],
    ['snapshots.apply', { starterId: 'medical-clinic', subAccountIds: [sub(h, 'Cedar')] }],
    ['snapshots.apply.preview', { starterId: 'medical-clinic', subAccountIds: [sub(h, 'Cedar')] }],
  ] as const) {
    const outcome = await owner.call(tool, input);
    must(code(outcome) === 'invalid_input', `${tool} of the healthcare starter: ${said(outcome)}`);
  }
}

export async function overridesSurvivePush(h: Harness): Promise<void> {
  await resetDuplicates(h);
  const item = await dupItem(h, 'not-allowed', ['Acme', 'Birch']);
  ok(await inSub(h, 'Birch', 'Birch Admin').call('shared-items.override', { id: item.id }), 'Birch overriding');
  ok(await inSub(h, 'Birch', 'Birch Admin').call('contacts.settings.update', { duplicates: 'allowed' }), "Birch's own change");
  const out = ok<{ push: PushOut }>(await acct(h).call('shared-items.publish', { id: item.id, definition: { value: 'not-allowed' } }), 'publishing');
  const birch = (await pushNow(h, out.push.id)).results.find((r) => r.subAccountId === sub(h, 'Birch'));
  must(birch === undefined || birch.status === 'skipped', `the push reached Birch's overridden copy: ${JSON.stringify(birch)}`);
  must((await duplicatesIn(h, 'Birch')) === 'allowed', "the push overwrote Birch's override");
  await resetDuplicates(h);
}

export async function undoTakesApplyBack(h: Harness): Promise<void> {
  const { snap, tag } = await tagSnapshot(h);
  const job = ok<JobOut>(await acct(h).call('snapshots.apply', { id: snap.id, subAccountIds: [sub(h, 'Birch'), sub(h, 'Cedar')] }), 'applying');
  must(job.entryId !== null, 'the job names no entry');
  ok(await acct(h).call('activity-log.undo', { entryId: job.entryId }), 'undoing the apply');
  for (const s of ['Birch', 'Cedar']) must((await tagsIn(h, s, tag.name)).length === 0, `${s} still holds ${tag.name} after the undo`);
}
