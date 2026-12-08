// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addProviderConnection, AppReachRefused, findProviderConnection, putAppReach, revokeAppReach, revokeProviderConnection, secrets, type ConnectionGate, type ProviderConnection } from '@mados/db';
import { EXAMPLE_ID, Id, actingUser, dbOf, forbidden, invalid, json, kept, one, placeOf, recordTool, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { TenantContext } from '@mados/shared';
import { EventJobInput, ToolError, hmacIngress, sameValue, uuidv7, type AnyTool, type Runtime, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { nowIso } from '../deps.ts';
import { MANIFEST_FILE, fileKind, visibleFile, type Files } from '../format.ts';
import { bundleWriter } from '../git-bundle.ts';
import { zipOf } from '../zip.ts';
import { PROJECT_SHAPE, PUSH_DUE, connectionRef, mergeFiles, repositoryFiles, type GitSetup, type GitSignIn } from '../git.ts';
import { Instant } from '../schemas.ts';
import { MODULE, PROJECT_KIND, requireProject, type ProjectRow } from '../store.ts';
import type { PublishDeps } from './publish.ts';

export interface GitDeps extends PublishDeps {
  git: GitSetup | null;
  runtime: (() => Runtime) | null;
  findConnection: ((provider: string, ref: string) => Promise<ProviderConnection | null>) | null;
  signIn: GitSignIn | null;
  linkStands: (place: Place, appId: string) => Promise<boolean>;
}

export const LINK_KIND = 'sites-git-link';
const TOKEN_PURPOSE = 'sites.git-token';
const CONNECTIONS: ConnectionGate = { add: 'public.sites_git_connection_add', change: 'public.sites_git_connection_change' };
const manage = { module: MODULE, action: 'manage-settings' } as const;
const view = { module: MODULE, action: 'view' } as const;
const APPLY = 'sites.git.apply';
const WRITE = 'sites.files.write';
const APPLIED = 'sites.git.applied';
const MOST_EXPORT_BYTES = 25_000_000;

const Repository = z.string().min(1).max(150).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'Write the repository as its provider names it, such as acme/home.');
const Branch = z.string().min(1).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'Write a branch name such as main.');

const Link = z.object({
  projectId: Id,
  provider: z.string(),
  repository: z.string(),
  branch: z.string(),
  appId: Id,
  status: z.enum(['linked', 'unlinked']),
  publishOnPush: z.boolean(),
  lastCommit: z.string().nullable(),
  lastSyncedAt: Instant.nullable(),
  linkedAt: Instant,
});

const Problem = z.object({ path: z.string(), message: z.string() });
const Applied = z.object({ commit: z.string().nullable(), applied: z.boolean(), version: z.number().int().nullable(), problems: z.array(Problem), conflicts: z.array(z.string()) });
type Applied = z.output<typeof Applied>;

interface LinkRow {
  id: string;
  project_id: string;
  provider: string;
  repository: string;
  branch: string;
  app_id: string;
  status: 'linked' | 'unlinked';
  token_secret_id: string | null;
  connection_id: string | null;
  last_commit: string | null;
  pushed_version: number | null;
  publish_on_push: boolean;
  landed_commit: string | null;
  landed_version: number | null;
  synced_at: Date | null;
  version: string;
  linked_at: Date;
}

const SELECT = `SELECT id, project_id, provider, repository, branch, app_id, status, token_secret_id, connection_id, last_commit, pushed_version, publish_on_push, landed_commit, landed_version, synced_at, version::text AS version, linked_at FROM sites_git_links`;

export async function liveLink(db: ClientBase, place: Place, projectId: string, lock = false): Promise<LinkRow | undefined> {
  return one<LinkRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND status = 'linked' ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, projectId]);
}

const out = (row: LinkRow): z.input<typeof Link> => ({
  projectId: row.project_id,
  provider: row.provider,
  repository: row.repository,
  branch: row.branch,
  appId: row.app_id,
  status: row.status,
  publishOnPush: row.publish_on_push,
  lastCommit: row.last_commit,
  lastSyncedAt: row.synced_at?.toISOString() ?? null,
  linkedAt: row.linked_at.toISOString(),
});

async function newestLink(db: ClientBase, place: Place, projectId: string): Promise<LinkRow | undefined> {
  return one<LinkRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 ORDER BY linked_at DESC, id DESC LIMIT 1`, [place.subAccountId, place.accountId, projectId]);
}

const snapshot = (row: Pick<LinkRow, 'project_id' | 'provider' | 'repository' | 'branch' | 'app_id' | 'status' | 'publish_on_push'>) =>
  json({ projectId: row.project_id, provider: row.provider, repository: row.repository, branch: row.branch, appId: row.app_id, status: row.status, publishOnPush: row.publish_on_push });

const attentionKey = (projectId: string) => `sites-git:${projectId}`;
const conflictKey = (projectId: string) => `sites-git-conflict:${projectId}`;
const buildKey = (projectId: string) => `sites-git-build:${projectId}`;

export const gitUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [LINK_KIND]: {
    async lockVersion(db, place, id) {
      const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM sites_git_links WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, id, state) {
      if (state === null) throw new Error('a repository link is unlinked with sites.git.disconnect, never undone');
      const saved = await one<{ version: string }>(
        db,
        `UPDATE sites_git_links SET publish_on_push = $4, version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
        [place.subAccountId, place.accountId, id, (state as { publishOnPush?: boolean }).publishOnPush === true],
      );
      return { version: Number(saved?.version ?? 0) };
    },
  },
};

function providerOf(deps: GitDeps, name: string, path = 'provider') {
  if (deps.git === null) throw invalid(path, 'No repository provider is set up on this installation.');
  if (deps.git.name !== name) throw invalid(path, `The repository provider here is ${deps.git.name}.`);
  return deps.git.provider;
}

async function tokenOf(db: ClientBase, link: LinkRow): Promise<string | null> {
  return link.token_secret_id === null ? null : secrets.get(db, link.token_secret_id, TOKEN_PURPOSE);
}

function problemsOf(fields: readonly { path: string; message: string }[] | undefined, message: string, written: readonly string[], removed: readonly string[]): z.output<typeof Problem>[] {
  if (!fields || fields.length === 0) return [{ path: '', message }];
  return fields.map((field) => {
    const m = /^(files|remove)\.(\d+)/.exec(field.path);
    const path = m ? ((m[1] === 'files' ? written : removed)[Number(m[2])] ?? field.path) : field.path;
    return { path, message: field.message.startsWith(path) ? field.message : `${path}: ${field.message}` };
  });
}
const problemText = (problems: readonly z.output<typeof Problem>[]) => problems.map((p) => (p.message.startsWith(p.path) ? p.message : `${p.path}: ${p.message}`)).join(' ');

function changesTo(files: Readonly<Record<string, string>>, next: Readonly<Record<string, string>>) {
  const written = Object.keys(next).filter((path) => !Object.hasOwn(files, path) || files[path] !== next[path]).sort();
  const removed = Object.keys(files).filter((path) => !Object.hasOwn(next, path)).sort();
  return { written, removed };
}

const short = (commit: string) => commit.slice(0, 12);

async function recordCommit(db: ClientBase, place: Place, projectId: string, version: number, commit: string, repository: string, cameFrom: 'repository' | 'site'): Promise<void> {
  await db.query(
    `INSERT INTO sites_git_commits (sub_account_id, account_id, project_id, version, commit, repository, came_from) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
    [place.subAccountId, place.accountId, projectId, version, commit, repository, cameFrom],
  );
}

function writesOf(ours: Readonly<Record<string, string>>, next: Readonly<Record<string, string>>) {
  const { written, removed } = changesTo(ours, next);
  return { written, removed: removed.filter((path) => path !== MANIFEST_FILE) };
}

const KIND_WORDS: Readonly<Record<string, string>> = {
  'connected-assistant': 'an AI assistant',
  'in-app-assistant': 'the AI assistant',
  'live-ai-agent': 'a Live AI agent',
  routine: 'a Routine',
  'workflow-ai-step': 'a workflow AI step',
  workflow: 'a workflow',
  app: 'an App',
  operator: 'support staff',
  import: 'an import',
  system: 'the platform',
};

export function gitTools(deps: GitDeps): AnyTool[] {
  async function applyAllAsApps(context: ToolContext, place: Place, links: readonly LinkRow[]): Promise<Applied[]> {
    const runtime = deps.runtime;
    if (runtime === null) throw new ToolError({ code: 'internal', message: 'This server has no runtime to save a commit through, so commits cannot come back yet.' });
    const results = await context.outside(async () => {
      const done: Awaited<ReturnType<Runtime['run']>>[] = [];
      for (const link of links) done.push(await runtime().run(APPLY, { projectId: link.project_id }, { tenant: appTenant(place, link), surface: 'rest' }));
      return done;
    }, { again: 'checks-first' });
    return results.map((result) => {
      if (!result.ok) throw new ToolError(result.error);
      return result.data as Applied;
    });
  }
  async function applyAsApp(context: ToolContext, place: Place, link: LinkRow): Promise<Applied> {
    const [only] = await applyAllAsApps(context, place, [link]);
    if (!only) throw new Error('the repository link answered nothing');
    return only;
  }
  const appTenant = (place: Place, link: LinkRow): TenantContext => ({ accountId: place.accountId, subAccountId: place.subAccountId, principal: { kind: 'app', id: link.app_id }, permissionVersion: 1 });

  async function whoSaved(context: ToolContext, link: LinkRow | null, saved: { kind: string; id: string; onBehalfOf: string | null }, names: Map<string, string | null>): Promise<string> {
    if (saved.kind === 'app' && link !== null && saved.id === link.app_id) return 'the repository';
    const person = saved.kind === 'user' ? saved.id : saved.onBehalfOf;
    let name: string | null = null;
    if (person !== null) {
      if (!names.has(person)) {
        const user = await context.tools.call('users.get', { id: person });
        const named = user.ok ? (user.data as { name?: unknown }).name : null;
        names.set(person, typeof named === 'string' && named !== '' ? named : null);
      }
      name = names.get(person) ?? null;
    }
    if (saved.kind === 'user') return name ?? 'a person';
    const what = KIND_WORDS[saved.kind] ?? 'an agent';
    return name === null ? what : `${what} for ${name}`;
  }

  async function messageFor(context: ToolContext, db: ClientBase, place: Place, row: ProjectRow, link: LinkRow | null, since: number | null): Promise<string> {
    const { rows } = await db.query<{ version: number; note: string; changed: string[]; saved_by_kind: string; saved_by_id: string; on_behalf_of: string | null }>(
      `SELECT version, note, changed, saved_by_kind, saved_by_id, on_behalf_of FROM sites_versions
        WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND version > $4 AND version <= $5 AND deleted_at IS NULL ORDER BY version DESC LIMIT 20`,
      [place.subAccountId, place.accountId, row.id, since ?? 0, row.draft_version],
    );
    const names = new Map<string, string | null>();
    const lines: string[] = [];
    for (const v of rows.reverse()) {
      const who = await whoSaved(context, link, { kind: v.saved_by_kind, id: v.saved_by_id, onBehalfOf: v.on_behalf_of }, names);
      const files = [...new Set(v.changed.map((path) => (visibleFile(path) ? path : MANIFEST_FILE)))];
      lines.push(`Version ${v.version}, by ${who}: ${v.note}${files.length > 0 ? ` (${files.slice(0, 10).join(', ')}${files.length > 10 ? `, and ${files.length - 10} more` : ''})` : ''}`);
    }
    const first = rows[0];
    const last = rows[rows.length - 1];
    if (first === undefined || last === undefined) return `${row.name}: version ${row.draft_version}`;
    const subject = rows.length === 1 ? `${row.name}: ${first.note} (version ${first.version})` : `${row.name}: versions ${first.version} to ${last.version}`;
    return `${subject}\n\n${lines.join('\n')}\n`;
  }

  const connect = recordTool({
    name: 'sites.git.connect',
    title: 'Link a Site to a repository',
    description:
      "Links a Site to a branch of a repository the business controls, with the code the provider's approval screen gave and the state sites.git.approval made (for this Sub-account and Site, and unexpired; any other is refused). With create, makes the repository first, through the provider's App, as a new private one. A branch that already holds a Site in our format (styles.json, pages/, components/, and pages.json, the pages manifest: names, addresses and redirects) comes in as the Site's next version, after the same checks as any agent's write (imported); any other branch gets the Site's files at once, every other file of it staying as it is. From then on each saved version goes to the branch as a commit naming who changed what, and a commit pushed to the branch comes back as a new version saved by the link's own App, then built and previewed. The provider's token is kept only for this and never shown again. Unlink it any time with sites.git.disconnect.",
    input: z.object({ projectId: Id, provider: z.string().min(1).max(64), repository: Repository, branch: Branch, code: z.string().min(1).max(2000), state: z.string().min(1).max(2000), create: z.boolean().optional() }),
    output: Link.extend({ imported: z.object({ commit: z.string(), version: z.number().int() }).nullable() }),
    tables: ['sites_git_links'],
    actionClass: 'compensatable',
    undo: { none: 'Unlink it with sites.git.disconnect: the token is deleted and later pushes are ignored.' },
    sensitive: { kind: 'keys-permissions-payments' },
    permission: manage,
    includes: [WRITE],
    examples: [{ projectId: EXAMPLE_ID, provider: 'git', repository: 'acme/home', branch: 'main', code: 'git-code', state: 'the-state-sites.git.approval-answered' }],
    handler: async (input, context) => {
      const provider = providerOf(deps, input.provider);
      const user = actingUser(context.tenant);
      if (user === null) throw forbidden('Only a User, or an agent acting for one, links a repository.');
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, nowIso(deps), { lock: true });
      if (deps.signIn === null || !deps.signIn.check(input.state, place, input.provider, row.id)) {
        throw invalid('state', "This approval was not started for this Site, or it expired. Start linking again from the Site's Repository part.");
      }
      const existing = await liveLink(db, place, row.id, true);
      if (existing) {
        if (existing.provider === input.provider && existing.repository.toLowerCase() === input.repository.toLowerCase() && existing.branch === input.branch) return kept(context, { ...out(existing), imported: null });
        throw invalid('repository', `This Site is linked to ${existing.repository} (${existing.branch}); unlink it first.`);
      }
      if (input.create === true && provider.create === undefined) throw invalid('create', `${input.provider} does not make repositories here: make it there, then link it.`);
      const granted = input.create === true && provider.create ? await provider.create(input.code, input.repository) : await provider.exchange(input.code, input.repository);
      if (!granted) throw invalid('code', `${input.provider} did not give access to ${input.repository}. Try again from its approval screen.`);
      if ('refused' in granted) throw invalid('repository', granted.refused);
      const repository = granted.repository ?? input.repository;
      const ref = connectionRef(repository, input.branch);
      const shared = provider.signingSecret === undefined ? null : await findProviderConnection(db, input.provider, ref);
      if (shared !== null && (shared.accountId !== place.accountId || shared.subAccountId !== place.subAccountId)) {
        throw invalid('branch', `The branch ${input.branch} of ${repository} is linked in another Sub-account; unlink it there first.`);
      }
      const ours = repositoryFiles(row.files);
      const head = await provider.read(granted.token, repository, input.branch, PROJECT_SHAPE, ours);
      if ('revoked' in head) throw invalid('code', `${input.provider} took its access to ${repository} back. Try again from its approval screen.`);
      const held = Object.keys(head.files);
      const importing = head.commit !== null && held.some((path) => fileKind(path) === 'style' || fileKind(path) === 'page');
      if (!importing && held.length > 0) {
        throw invalid('branch', `The branch ${input.branch} of ${repository} holds ${held.slice(0, 3).join(', ')}${held.length > 3 ? ' and more' : ''} where a Site keeps its own files, but no Site in our format (styles.json and pages/), so nothing was linked. Link an empty branch, or one holding a Site.`);
      }
      let commit = head.commit;
      if (!importing) {
        const pushed = await provider.write(granted.token, repository, input.branch, ours, `${row.name}: linked at version ${row.draft_version}\n`, head.commit, PROJECT_SHAPE);
        if ('revoked' in pushed) throw invalid('code', `${input.provider} took its access to ${repository} back. Try again from its approval screen.`);
        if ('moved' in pushed) throw invalid('branch', `Someone pushed to ${input.branch} as it was being linked. Link it again.`);
        commit = pushed.commit;
        if (commit !== null) await recordCommit(db, place, row.id, row.draft_version, commit, repository, 'site');
      }
      const tokenId = await secrets.put(db, { purpose: TOKEN_PURPOSE, value: granted.token });
      const connectionId = provider.signingSecret === undefined ? null : (shared?.id ?? (await addProviderConnection(db, { provider: input.provider, ref, secrets: [provider.signingSecret] }, CONNECTIONS)));
      const appId = uuidv7();
      await putAppReach(db, { appId, subAccountIds: [place.subAccountId] });
      const id = uuidv7();
      await db.query(
        `INSERT INTO sites_git_links (sub_account_id, account_id, id, project_id, provider, repository, branch, app_id, linked_by, status, token_secret_id, connection_id, last_commit, pushed_version, synced_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'linked', $10, $11, $12, $13, now())`,
        [place.subAccountId, place.accountId, id, row.id, input.provider, repository, input.branch, appId, user, tokenId, connectionId, commit, row.draft_version],
      );
      let imported: { commit: string; version: number } | null = null;
      if (importing && head.commit !== null) {
        const { written, removed } = writesOf(ours, head.files);
        let version = row.draft_version;
        if (written.length + removed.length > 0) {
          const saved = await context.tools.call(WRITE, { projectId: row.id, files: written.map((path) => ({ path, content: head.files[path] ?? '' })), remove: removed, expectedVersion: row.draft_version });
          if (!saved.ok) {
            if (saved.error.code !== 'invalid_input' && saved.error.code !== 'not_found') throw new ToolError(saved.error);
            throw invalid('repository', `The Site on ${input.branch} of ${repository} fails our checks, so nothing was linked: ${problemText(problemsOf(saved.error.fields, saved.error.message, written, removed))}`);
          }
          version = (saved.data as { version: number }).version;
          const now = await requireProject(db, place, row.id, nowIso(deps));
          if (sameValue(repositoryFiles(now.files), head.files)) {
            await db.query(`UPDATE sites_git_links SET pushed_version = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id, version]);
          }
        }
        imported = { commit: head.commit, version };
        await recordCommit(db, place, row.id, version, head.commit, repository, 'repository');
      }
      const link = await liveLink(db, place, row.id);
      if (!link) throw new Error('the repository link vanished as it was made');
      context.activity.change({ recordKind: LINK_KIND, recordId: link.id, before: null, after: snapshot(link), versionBefore: null, versionAfter: 1 });
      context.activity.event({ type: 'sites.git.linked', schemaVersion: 1, recordKind: PROJECT_KIND, recordId: row.id, data: { projectId: row.id, repository: link.repository, branch: link.branch, appId, imported: imported?.version ?? null } });
      return { ...out(link), imported };
    },
  });

  const update = recordTool({
    name: 'sites.git.update',
    title: "Change how a Site's repository link publishes",
    description:
      "Sets whether a push to the linked branch also publishes what it brings (publishOnPush, off until set). Off, a push is saved as a version, built and previewed, and the live site stays as it is. On, the link's App also publishes it, with the same checks and holds as any publish, capped by the Role of whoever linked the repository. Turning it on needs the right to publish in Sites.",
    input: z.object({ projectId: Id, publishOnPush: z.boolean() }),
    output: Link,
    tables: ['sites_git_links'],
    actionClass: 'reversible',
    permission: manage,
    performs: (input) => (input.publishOnPush ? [{ tool: 'sites.projects.publish', input: { id: input.projectId } }] : []),
    examples: [{ projectId: EXAMPLE_ID, publishOnPush: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, nowIso(deps));
      const link = await liveLink(db, place, row.id, true);
      if (!link) throw invalid('projectId', 'This Site is not linked to a repository: link one with sites.git.connect first.');
      if (link.publish_on_push === input.publishOnPush) return kept(context, out(link));
      const saved = await one<{ version: string }>(
        db,
        `UPDATE sites_git_links SET publish_on_push = $4, version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
        [place.subAccountId, place.accountId, link.id, input.publishOnPush],
      );
      const after = { ...link, publish_on_push: input.publishOnPush, version: saved?.version ?? link.version };
      context.activity.change({ recordKind: LINK_KIND, recordId: link.id, before: snapshot(link), after: snapshot(after), versionBefore: Number(link.version), versionAfter: Number(after.version) });
      return out(after);
    },
  });

  const disconnect = recordTool({
    name: 'sites.git.disconnect',
    title: 'Unlink a Site from its repository',
    description:
      'Unlinks a Site from its repository: the token is deleted, the link\'s App ends, and commits pushed later are ignored. The Site keeps every version and keeps publishing; what is in the repository stays there.',
    input: z.object({ projectId: Id }),
    output: Link,
    tables: ['sites_git_links'],
    actionClass: 'irreversible',
    undo: { none: "The token is deleted; linking again needs the provider's approval." },
    permission: manage,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, nowIso(deps));
      const link = await liveLink(db, place, row.id, true);
      if (!link) {
        const earlier = await newestLink(db, place, row.id);
        if (!earlier) throw invalid('projectId', 'This Site is not linked to a repository.');
        return kept(context, out(earlier));
      }
      const token = await tokenOf(db, link);
      const provider = deps.git?.name === link.provider ? deps.git.provider : null;
      if (token !== null && provider?.revoke) await provider.revoke(token).catch(() => undefined);
      const after = await one<{ version: string }>(
        db,
        `UPDATE sites_git_links SET status = 'unlinked', token_secret_id = NULL, connection_id = NULL, version = version + 1, updated_at = now()
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
        [place.subAccountId, place.accountId, link.id],
      );
      if (link.token_secret_id !== null) await secrets.delete(db, link.token_secret_id);
      const others = link.connection_id === null ? null : await one<{ n: string }>(db, `SELECT count(*)::text AS n FROM sites_git_links WHERE sub_account_id = $1 AND account_id = $2 AND connection_id = $3 AND status = 'linked'`, [place.subAccountId, place.accountId, link.connection_id]);
      if (link.connection_id !== null && Number(others?.n ?? 0) === 0) await revokeProviderConnection(db, link.connection_id, CONNECTIONS);
      await revokeAppReach(db, link.app_id).catch((error: unknown) => {
        if (!(error instanceof AppReachRefused)) throw error;
      });
      context.activity.change({ recordKind: LINK_KIND, recordId: link.id, before: snapshot(link), after: snapshot({ ...link, status: 'unlinked' }), versionBefore: Number(link.version), versionAfter: Number(after?.version ?? 0) });
      context.activity.event({ type: 'sites.git.unlinked', schemaVersion: 1, recordKind: PROJECT_KIND, recordId: row.id, data: { projectId: row.id, repository: link.repository, branch: link.branch, attentionResolved: attentionKey(row.id) } });
      const now = await newestLink(db, place, row.id);
      if (!now) throw new Error('the repository link vanished as it was unlinked');
      return out(now);
    },
  });

  const get = recordTool({
    name: 'sites.git.get',
    title: "Read a Site's repository link",
    description: "Whether a Site is linked to a repository: the provider, repository and branch, the link's App, whether it publishes on push, and the newest commit both sides hold. Never the token.",
    input: z.object({ projectId: Id }),
    output: z.object({ link: Link.nullable() }),
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, nowIso(deps));
      const link = await liveLink(db, place, row.id);
      return { link: link ? out(link) : null };
    },
  });

  const sync = recordTool({
    name: 'sites.git.sync',
    title: "Bring in a repository's newest commit now",
    description:
      "Reads the linked branch now and brings its newest commit in as a new version, saved by the link's App, as a push would: merged with what changed here since, a file both sides changed taking the repository's (conflicts names them; the version before keeps this Site's). A commit that fails our checks is not applied: the answer and Needs attention say which file and why.",
    input: z.object({ projectId: Id }),
    output: z.object({ link: Link, applied: z.array(z.string()), refused: z.array(z.object({ commit: z.string(), file: z.string(), reason: z.string() })), conflicts: z.array(z.string()) }),
    tables: ['sites_git_links'],
    actionClass: 'irreversible',
    undo: { none: 'What a commit brings is a version of its own, undone through its own entry.' },
    permission: manage,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const row = await requireProject(dbOf(context), place, input.projectId, nowIso(deps));
      const link = await liveLink(dbOf(context), place, row.id);
      if (!link) throw invalid('projectId', 'This Site is not linked to a repository: link one with sites.git.connect first.');
      const done = await applyAsApp(context, place, link);
      const now = (await liveLink(dbOf(context), place, row.id)) ?? link;
      const commit = done.commit ?? '';
      return kept(context, {
        link: out(now),
        applied: done.applied && done.commit !== null ? [done.commit] : [],
        refused: done.problems.map((problem) => ({ commit, file: problem.path, reason: problem.message })),
        conflicts: done.conflicts,
      });
    },
  });

  const apply = recordTool({
    name: APPLY,
    title: "Save a repository's newest commit",
    description:
      "For a repository link's own App only: reads the linked branch and saves its newest commit as the Site's next version through sites.files.write, with the same checks as any agent's write, merged file by file with what changed here since the commit both last held (a file both changed takes the repository's and is named). A commit that fails the checks is not applied and Needs attention says which file and why; one that changes a page someone is editing waits for the next push or sync.",
    input: z.object({ projectId: Id }),
    output: Applied,
    tables: ['sites_git_links'],
    actionClass: 'reversible',
    principals: ['app'],
    permission: { module: MODULE, action: 'edit' },
    includes: [WRITE],
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, nowIso(deps), { lock: true });
      const link = await liveLink(db, place, row.id, true);
      if (!link || link.app_id !== context.tenant.principal.id) throw forbidden('Only the repository link of this Site saves its commits.');
      const provider = providerOf(deps, link.provider);
      const token = await tokenOf(db, link);
      if (token === null) throw invalid('projectId', 'This link keeps no token; link the repository again.');
      const revoked = () => invalid('projectId', `${link.provider} took its access to ${link.repository} back: link the repository again.`);
      const ours = repositoryFiles(row.files);
      const head = await provider.read(token, link.repository, link.branch, PROJECT_SHAPE, ours);
      if ('revoked' in head) throw revoked();
      if (head.commit === null || head.commit === link.last_commit) return kept(context, { commit: head.commit, applied: false, version: null, problems: [], conflicts: [] });
      const commit = head.commit;
      const base = link.last_commit === null ? { files: {} } : await provider.read(token, link.repository, link.last_commit, PROJECT_SHAPE, ours);
      if ('revoked' in base) throw revoked();
      const { files: merged, conflicts } = mergeFiles(base.files, ours, head.files);
      const { written, removed } = writesOf(ours, merged);
      const markCommit = (pushed: number | null, landed: number | null) =>
        db.query(
          `UPDATE sites_git_links SET last_commit = $4, pushed_version = coalesce($5, pushed_version), landed_commit = CASE WHEN $6::integer IS NULL THEN landed_commit ELSE $4 END, landed_version = coalesce($6, landed_version), synced_at = now(), updated_at = now()
            WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
          [place.subAccountId, place.accountId, link.id, commit, pushed, landed],
        );
      if (written.length === 0 && removed.length === 0) {
        await markCommit(sameValue(ours, head.files) ? row.draft_version : null, null);
        return kept(context, { commit, applied: false, version: null, problems: [], conflicts: [] });
      }
      const saved = await context.tools.call(WRITE, { projectId: row.id, files: written.map((path) => ({ path, content: merged[path] ?? '' })), remove: removed, expectedVersion: row.draft_version });
      if (!saved.ok) {
        if (saved.error.code !== 'invalid_input' && saved.error.code !== 'not_found') throw new ToolError(saved.error);
        const problems = problemsOf(saved.error.fields, saved.error.message, written, removed);
        if ((saved.error.fields ?? []).length > 0 && (saved.error.fields ?? []).every((field) => field.path === 'expectedVersion')) {
          context.activity.event({
            type: 'sites.git.waiting',
            schemaVersion: 1,
            recordKind: PROJECT_KIND,
            recordId: row.id,
            data: json({
              projectId: row.id,
              commit,
              attention: {
                key: attentionKey(row.id),
                kind: 'sites-git-waiting',
                title: `A commit to ${link.repository} waits to come into '${row.name}'`,
                detail: `Commit ${short(commit)} on ${link.branch} changes a page being edited now: ${problemText(problems)} It comes in with the next push, or sync it once the page is free.`,
                fix: { label: 'Bring the commit in now', tool: 'sites.git.sync', input: { projectId: row.id }, url: null },
                about: { kind: PROJECT_KIND, id: row.id },
                right: manage,
              },
            }),
          });
          return { commit, applied: false, version: null, problems, conflicts: [] };
        }
        await markCommit(null, null);
        await provider.report?.(token, link.repository, commit, { state: 'failure', description: `Not applied: ${problemText(problems)}`, url: null }).catch(() => undefined);
        context.activity.event({
          type: 'sites.git.refused',
          schemaVersion: 1,
          recordKind: PROJECT_KIND,
          recordId: row.id,
          data: json({
            projectId: row.id,
            commit,
            problems,
            attention: {
              key: attentionKey(row.id),
              kind: 'sites-git-refused',
              title: `A commit to ${link.repository} was not applied to '${row.name}'`,
              detail: `Commit ${short(commit)} on ${link.branch} failed our checks, so the draft stays as it was: ${problemText(problems)}`,
              fix: { label: 'Fix the file in the repository and push again', tool: 'sites.git.sync', input: { projectId: row.id }, url: null },
              about: { kind: PROJECT_KIND, id: row.id },
              right: manage,
            },
          }),
        });
        return { commit, applied: false, version: null, problems, conflicts: [] };
      }
      const version = (saved.data as { version: number }).version;
      const now = await requireProject(db, place, row.id, nowIso(deps));
      await markCommit(sameValue(repositoryFiles(now.files), head.files) ? version : null, version);
      await recordCommit(db, place, row.id, version, commit, link.repository, 'repository');
      context.activity.event({ type: APPLIED, schemaVersion: 1, recordKind: PROJECT_KIND, recordId: row.id, data: { projectId: row.id, commit, version, conflicts, attentionResolved: attentionKey(row.id) } });
      if (conflicts.length > 0) {
        const named = conflicts.slice(0, 10).join(', ') + (conflicts.length > 10 ? `, and ${conflicts.length - 10} more` : '');
        context.activity.event({
          type: 'sites.git.conflict',
          schemaVersion: 1,
          recordKind: PROJECT_KIND,
          recordId: row.id,
          data: json({
            projectId: row.id,
            commit,
            conflicts,
            kept: { project: row.draft_version, repository: version },
            attention: {
              key: conflictKey(row.id),
              kind: 'sites-git-conflict',
              title: `'${row.name}' and ${link.repository} both changed the same file${conflicts.length === 1 ? '' : 's'}`,
              detail: `Both this Site and commit ${short(commit)} on ${link.branch} changed ${named}. Both are kept: version ${row.draft_version} has this Site's, and version ${version}, the draft now, has the repository's with every other change from both sides. To keep this Site's instead, copy ${conflicts.length === 1 ? 'that file' : 'those files'} back from version ${row.draft_version}.`,
              about: { kind: PROJECT_KIND, id: row.id },
              right: manage,
            },
          }),
        });
      }
      return { commit, applied: true, version, problems: [], conflicts };
    },
  });

  const push = recordTool({
    name: 'sites.git.push',
    title: 'Write a saved version to the linked branch',
    description:
      "The platform's own job: once a linked Site's save commits, writes its draft to the linked branch as a commit naming each version since and who saved it, unless the branch holds that version already (one the branch itself brought). When someone pushed to the branch first, their commit comes in first, merged, and the draft goes on top of it.",
    input: EventJobInput,
    output: z.object({ commit: z.string().nullable() }),
    tables: ['sites_git_links'],
    actionClass: 'irreversible',
    undo: { none: 'A commit in the repository stays there; a later version goes on top of it.' },
    principals: ['system'],
    permission: view,
    onEvents: [PUSH_DUE],
    platformCalls: ['users.get'],
    examples: [{ eventId: EXAMPLE_ID, type: PUSH_DUE, recordKind: PROJECT_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordId === null) return kept(context, { commit: null });
      const projectId = input.recordId;
      const place = placeOf(context.tenant);
      const attempt = async (): Promise<{ done: string | null } | { moved: LinkRow } | { stopped: LinkRow; why: 'linker' | 'access' }> => {
        const db = dbOf(context);
        const link = await liveLink(db, place, projectId, true);
        if (!link) return { done: null };
        const row = await requireProject(db, place, link.project_id, nowIso(deps)).catch(() => null);
        if (!row || (link.pushed_version !== null && row.draft_version <= link.pushed_version)) return { done: link.last_commit };
        const provider = deps.git?.name === link.provider ? deps.git.provider : null;
        const token = await tokenOf(db, link);
        if (provider === null || token === null) return { done: link.last_commit };
        if (!(await deps.linkStands(place, link.app_id))) return { stopped: link, why: 'linker' };
        const message = await messageFor(context, db, place, row, link, link.pushed_version);
        const pushed = await provider.write(token, link.repository, link.branch, repositoryFiles(row.files), message, link.last_commit, PROJECT_SHAPE);
        if ('revoked' in pushed) return { stopped: link, why: 'access' };
        if ('moved' in pushed) return { moved: link };
        if (pushed.commit !== link.last_commit) await recordCommit(db, place, row.id, row.draft_version, pushed.commit, link.repository, 'site');
        await db.query(`UPDATE sites_git_links SET last_commit = $4, pushed_version = $5, synced_at = now(), updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [
          place.subAccountId,
          place.accountId,
          link.id,
          pushed.commit,
          row.draft_version,
        ]);
        return { done: pushed.commit };
      };
      const stopped = (link: LinkRow, why: 'linker' | 'access') => {
        context.activity.event({
          type: 'sites.git.stopped',
          schemaVersion: 1,
          recordKind: PROJECT_KIND,
          recordId: link.project_id,
          data: json({
            projectId: link.project_id,
            attention: {
              key: attentionKey(link.project_id),
              kind: 'sites-git-stopped',
              title: `The link to ${link.repository} stopped`,
              detail:
                why === 'linker'
                  ? `Whoever linked ${link.repository} no longer works here, so saves no longer go to it and its pushes are not taken. Unlink it and link it again to go on.`
                  : `${link.provider} no longer lets this Site reach ${link.repository} (its App was uninstalled, or the repository was taken out of it), so saves no longer go to it. Unlink it and link it again to go on.`,
              fix: { label: 'Unlink it', tool: 'sites.git.disconnect', input: { projectId: link.project_id }, url: null },
              about: { kind: PROJECT_KIND, id: link.project_id },
              right: manage,
            },
          }),
        });
        return { commit: link.last_commit };
      };
      const first = await attempt();
      if ('done' in first) return kept(context, { commit: first.done });
      if ('stopped' in first) return stopped(first.stopped, first.why);
      await applyAsApp(context, place, first.moved);
      const second = await attempt();
      if ('moved' in second) throw new ToolError({ code: 'internal', message: `${second.moved.repository} kept moving while the draft was written to it; it is tried again.` });
      if ('stopped' in second) return stopped(second.stopped, second.why);
      return kept(context, { commit: second.done });
    },
  });

  const preview = recordTool({
    name: 'sites.git.preview',
    title: 'Build what a commit brought',
    description:
      "The platform's own job: once a commit from the linked branch is saved as a version, builds that version in the sandbox as the link's App and gives a preview link, publishes it when the link publishes on push, and shows the outcome beside the commit on the provider (a commit status with the preview link, which works for 15 minutes). A build that fails says why there and in Needs attention.",
    input: EventJobInput,
    output: z.object({ built: z.boolean(), published: z.boolean() }),
    tables: ['sites_git_links'],
    actionClass: 'irreversible',
    undo: { none: 'A build and its preview change no file; a publish it made is undone through its own entry.' },
    principals: ['system'],
    permission: view,
    onEvents: [APPLIED],
    examples: [{ eventId: EXAMPLE_ID, type: APPLIED, recordKind: PROJECT_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordId === null) return kept(context, { built: false, published: false });
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const link = await liveLink(db, place, input.recordId);
      const runtime = deps.runtime;
      if (!link || link.landed_commit === null || link.landed_version === null || runtime === null) return kept(context, { built: false, published: false });
      const provider = deps.git?.name === link.provider ? deps.git.provider : null;
      const token = await tokenOf(db, link);
      const projectId = link.project_id;
      const commit = link.landed_commit;
      const version = link.landed_version;
      const name = (await requireProject(db, place, projectId, nowIso(deps)).catch(() => null))?.name ?? 'the Site';
      const tenant = appTenant(place, link);
      const outcome = await context.outside(async () => {
        const built = await runtime().run('sites.previews.create', { projectId, version }, { tenant, surface: 'rest' });
        const published = built.ok && link.publish_on_push ? await runtime().run('sites.projects.publish', { id: projectId, version }, { tenant, surface: 'rest' }) : null;
        const live = published === null ? '' : published.ok ? ' and is live' : `; not put live: ${published.error.message}`;
        const said = built.ok
          ? { state: 'success' as const, description: `Version ${version} built${live}. The preview link works for 15 minutes.`, url: (built.data as { url: string }).url }
          : { state: 'failure' as const, description: `Version ${version} did not build: ${built.error.message}`, url: null };
        if (provider?.report && token !== null) await provider.report(token, link.repository, commit, said).catch(() => undefined);
        return { built: built.ok, error: built.ok ? null : built.error.message, published: published?.ok === true };
      }, { again: 'checks-first' });
      if (outcome.built) {
        context.activity.event({ type: 'sites.git.built', schemaVersion: 1, recordKind: PROJECT_KIND, recordId: projectId, data: { projectId, commit, version, published: outcome.published, attentionResolved: buildKey(projectId) } });
      } else {
        context.activity.event({
          type: 'sites.git.build-failed',
          schemaVersion: 1,
          recordKind: PROJECT_KIND,
          recordId: projectId,
          data: json({
            projectId,
            commit,
            version,
            attention: {
              key: buildKey(projectId),
              kind: 'sites-git-build-failed',
              title: `Commit ${short(commit)} to ${link.repository} did not build`,
              detail: `Version ${version} of '${name}', from commit ${short(commit)} on ${link.branch}, did not build: ${outcome.error ?? 'the build failed'}. Nothing went live. Fix it in the repository and push again.`,
              about: { kind: PROJECT_KIND, id: projectId },
              right: manage,
            },
          }),
        });
      }
      return { built: outcome.built, published: outcome.published };
    },
  });

  const Push = z.looseObject({
    ref: z.string().min(1).max(250),
    after: z.string().min(1).max(100).optional(),
    deleted: z.boolean().optional(),
    repository: z.looseObject({ full_name: z.string().min(1).max(150) }),
  });
  const PushOut = z.object({ received: z.boolean(), applied: z.boolean(), commit: z.string().nullable() });
  type PushOut = z.output<typeof PushOut>;
  const branchOf = (ref: string) => (ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null);

  const receive = recordTool({
    name: 'sites.git.events.receive',
    title: "Receive a repository's pushes",
    description:
      "Takes the repository provider's signed push events. A push to a linked branch brings its newest commit in as a new version, saved by the link's App with the same checks as any agent's write and merged with what changed here since; a push to any other branch, a branch deleted, or a push after unlinking changes nothing. Trusted only through the provider's signature; each push applies once.",
    input: Push,
    output: PushOut,
    tables: ['sites_git_links'],
    actionClass: 'irreversible',
    undo: { none: 'A commit brought in is a version of its own, undone through its own entry.' },
    principals: ['provider'],
    sensitive: false,
    permission: { module: MODULE, action: 'edit' },
    ingress: hmacIngress<z.output<typeof Push>, PushOut>({
      find: (provider, ref) => deps.findConnection?.(provider, ref) ?? Promise.resolve(null),
      connection: (event) => {
        const branch = branchOf(event.ref);
        return deps.git === null || branch === null ? null : { provider: deps.git.name, ref: connectionRef(event.repository.full_name, branch) };
      },
      accepts: (provider) => deps.git !== null && provider === deps.git.name,
      signed: (_event, request) => request.body,
      signature: (_event, request) => {
        const given = request.headers['x-hub-signature-256'];
        return given?.startsWith('sha256=') ? given.slice('sha256='.length) : null;
      },
      eventId: (_signed, event) => (event.after === undefined ? null : `${event.repository.full_name} ${event.ref} ${event.after}`),
      replayed: (saved) => ({ ...saved, applied: false }),
    }),
    examples: [{ ref: 'refs/heads/main', after: 'abc123', repository: { full_name: 'acme/home' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const branch = input.deleted === true ? null : branchOf(input.ref);
      const links =
        branch === null
          ? []
          : (
              await db.query<LinkRow>(`${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND repository = $3 AND branch = $4 AND status = 'linked' ORDER BY linked_at, id`, [
                place.subAccountId,
                place.accountId,
                input.repository.full_name,
                branch,
              ])
            ).rows;
      if (links.length === 0) return kept(context, { received: true, applied: false, commit: null });
      const live = await one<{ live: boolean }>(db, 'SELECT tenancy.sub_account_live($1, $2) AS live', [place.accountId, place.subAccountId]);
      if (live?.live !== true) throw forbidden("This Site's Sub-account is in the trash, so pushes to its repository are not taken.");
      const standing: LinkRow[] = [];
      for (const link of links) if (await deps.linkStands(place, link.app_id)) standing.push(link);
      if (standing.length === 0) throw forbidden(`The link to ${input.repository.full_name} stopped: whoever linked it no longer works here.`);
      const results = await applyAllAsApps(context, place, standing);
      return kept(context, { received: true, applied: results.some((r) => r.applied), commit: results.find((r) => r.commit !== null)?.commit ?? null });
    },
  });

  const approval = recordTool({
    name: 'sites.git.approval',
    title: "The repository provider's approval screen",
    description:
      "The address of the repository provider's approval screen for linking a Site to a branch of a repository, and the state it carries (made for this Sub-account and Site, working an hour), and where the business first installs the provider's App on the account that holds the repository (installUrl, when it has one). The screen sends the person back to our page, which hands the code and state to the page that asked; sites.git.connect then links with both.",
    input: z.object({ projectId: Id, repository: Repository, branch: Branch }),
    output: z.object({ provider: z.string(), url: z.url(), state: z.string(), callbackOrigin: z.string(), installUrl: z.url().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: manage,
    examples: [{ projectId: EXAMPLE_ID, repository: 'acme/home', branch: 'main' }],
    handler: async (input, context) => {
      if (deps.git === null) throw invalid('projectId', 'No repository provider is set up on this installation.');
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, nowIso(deps));
      const provider = deps.git.provider;
      if (deps.signIn === null || provider.approvalUrl === undefined) throw invalid('projectId', `${deps.git.name} has no approval screen set up here; link with a code from it through sites.git.connect.`);
      const host = await one<{ host: string | null }>(db, "SELECT current_setting('mados.request_host', true) AS host");
      const origin = host?.host ? `https://${host.host}` : null;
      const state = deps.signIn.state({ ...place, startedBy: actingUser(context.tenant) }, deps.git.name, origin, row.id);
      const redirectUri = deps.signIn.redirectUri(deps.git.name);
      return { provider: deps.git.name, url: provider.approvalUrl(state, redirectUri, input.repository), state, callbackOrigin: new URL(redirectUri).origin, installUrl: provider.installUrl ?? null };
    },
  });

  const exportHistory = recordTool({
    name: 'sites.git.export',
    title: "Download a Site's code or history",
    description:
      "Downloads a Site, whether or not a repository is linked, as a base64 file to save under fileName (bundle for a Git bundle, content for a zip). format bundle (the default): its whole history as a Git bundle, each saved version one commit on main, by whoever saved it and when, with what it changed, holding every file of the Site (site.json, its settings, too; assets as their bytes); clone it with git clone <file>, and the same versions give the same commits every time, so a later export pulls on top of an earlier one. format zip: the draft's code as a zip, the files a linked repository holds (with pages.json, the pages manifest).",
    input: z.object({ projectId: Id, format: z.enum(['bundle', 'zip']).optional() }),
    output: z.object({ fileName: z.string(), contentType: z.string(), bundle: z.string().optional(), content: z.string().optional(), commits: z.number().int().nullable(), head: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: view,
    includes: ['users.get'],
    examples: [{ projectId: EXAMPLE_ID }, { projectId: EXAMPLE_ID, format: 'zip' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, nowIso(deps));
      const slug = row.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'site';
      const asBytes = (files: Files) => Object.fromEntries(Object.entries(files).map(([path, content]) => [path, fileKind(path) === 'asset' ? Buffer.from(content, 'base64') : content]));
      if (input.format === 'zip') {
        return { fileName: `${slug}.zip`, contentType: 'application/zip', content: zipOf(asBytes(repositoryFiles(row.files)), row.saved_at).toString('base64'), commits: null, head: null };
      }
      const link = (await liveLink(db, place, row.id)) ?? null;
      const writer = bundleWriter();
      const names = new Map<string, string | null>();
      let head: string | null = null;
      let commits = 0;
      let after = 0;
      for (;;) {
        const { rows } = await db.query<{ version: number; files: Files; note: string; changed: string[]; restored_from: number | null; saved_by_kind: string; saved_by_id: string; on_behalf_of: string | null; saved_at: Date; commit: string | null }>(
          `SELECT v.version, v.files, v.note, v.changed, v.restored_from, v.saved_by_kind, v.saved_by_id, v.on_behalf_of, v.saved_at,
                  (SELECT c.commit FROM sites_git_commits c WHERE c.sub_account_id = v.sub_account_id AND c.account_id = v.account_id AND c.project_id = v.project_id AND c.version = v.version ORDER BY c.recorded_at DESC LIMIT 1) AS commit
             FROM sites_versions v
            WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.project_id = $3 AND v.version > $4 AND v.deleted_at IS NULL ORDER BY v.version LIMIT 25`,
          [place.subAccountId, place.accountId, row.id, after],
        );
        if (rows.length === 0) break;
        for (const v of rows) {
          after = v.version;
          const who = await whoSaved(context, link, { kind: v.saved_by_kind, id: v.saved_by_id, onBehalfOf: v.on_behalf_of }, names);
          const changed = v.changed.length > 0 ? `\n\nChanged ${v.changed.join(', ')}.` : '';
          const restored = v.restored_from === null ? '' : `, restored from version ${v.restored_from}`;
          const matched = v.commit === null ? '' : `\n\nRepository-Commit: ${v.commit}`;
          head = writer.commit({ files: asBytes({ ...v.files, [MANIFEST_FILE]: repositoryFiles(v.files)[MANIFEST_FILE] ?? '' }), author: { name: who, email: `${v.saved_by_id}@${v.saved_by_kind}.invalid` }, at: v.saved_at, message: `${v.note} (version ${v.version}${restored})${changed}${matched}` });
          commits += 1;
        }
        if (writer.bytes > MOST_EXPORT_BYTES) throw invalid('projectId', `This Site's history is over ${MOST_EXPORT_BYTES / 1_000_000} MB, more than one export answers. Link a repository to keep its history there, or download its code as a zip.`);
      }
      const bundle = writer.finish();
      return { fileName: `${slug}.bundle`, contentType: 'application/octet-stream', bundle: bundle?.toString('base64') ?? '', commits, head };
    },
  });

  return [connect, approval, update, disconnect, get, sync, apply, push, preview, receive, exportHistory];
}
