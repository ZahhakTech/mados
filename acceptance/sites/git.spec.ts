// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { execFileSync, spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { FakeCommit, FakeGit, FakeStatus } from '../../tests/src/fakes-git.ts';
import * as AC from '../contracts/account.ts';
import { OWNER } from '../_support/steps.ts';
import { AWAY_TOOLS, away } from '../_support/workflows.ts';
import {
  ADMIN, BIRCH_ADMIN, NO_PUBLISH, S, USER, acmeHome, addPage, addressOf, asKim, c, call, done, entries, files, firstPage, forbiddenEach, getProject, heading, lastEntry,
  mentions, needsAttention, open, openEditor, pageFile, pageOf, poll, project, publish, refused, rest, savePage, section, siteFake, texts, undo, web, without, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.files.read', 'sites.git.events.receive', 'sites.git.approval'];

async function approved(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], projectId: string, repository: string, branch = 'main', who = ADMIN) {
  const asked = await done(expect, rest(h, who), S.GitApproval, { projectId, repository, branch }, "opening the provider's approval screen");
  const code = new URL(asked.url).searchParams.get('code') ?? '';
  expect.ok(code !== '' && new URL(asked.url).searchParams.get('state') === asked.state, `the approval hands back a code with the state (${asked.url})`);
  return { code, state: asked.state };
}

export const uses: BindingFile['uses'] = {
  'sites.git.sync.ac1': BASE,
  'sites.git.sync.ac2': BASE,
  'sites.git.sync.ac3': [...BASE, 'needs-attention.list'],
  'sites.git.sync.ac4': [...BASE, 'sites.projects.publish'],
  'sites.git.sync.ac5': [...BASE, 'sites.projects.publish', 'sites.builds.start'],
  'sites.git.sync.ac6': [...BASE, 'sites.pages.create', 'sites.pages.update', 'needs-attention.list'],
  'sites.git.sync.ac7': [...BASE, 'sites.versions.list'],
  'sites.git.sync.ac8': BASE,
  'sites.git.sync.ac9': [...BASE, 'sites.pages.update'],
  'sites.git.sync.ac10': [...BASE, 'sites.pages.create', 'sites.pages.update'],
  'sites.git.sync.ac11': [...BASE, 'sites.pages.update'],
  'sites.git.sync.ac12': [...BASE, 'sites.pages.update'],
  'sites.git.sync.ac13': BASE,
  'sites.git.sync.ac14': [...BASE, 'sites.editor.open', 'sites.editor.close', 'needs-attention.list'],
  'sites.git.sync.ac15': [...BASE, 'sites.git.get'],
  'sites.git.preview.ac1': [...BASE, 'sites.git.connect', 'sites.projects.publish'],
  'sites.git.preview.ac2': [...BASE, 'sites.git.connect', 'sites.projects.publish'],
  'sites.git.preview.ac3': [...BASE, 'sites.git.connect', 'sites.projects.publish'],
  'sites.git.preview.ac4': [...BASE, 'sites.git.connect', 'sites.projects.publish', 'needs-attention.list'],
  'sites.git.preview.ac5': [...BASE, 'sites.git.connect', 'sites.projects.publish'],
  'sites.git.preview.ac6': [...BASE, 'sites.git.connect', 'sites.projects.publish', 'activity-log.undo'],
  'sites.git.export.ac1': ['sites.projects.create', 'sites.pages.update', 'sites.versions.list', 'sites.files.read'],
  'sites.git.export.ac2': ['sites.projects.create', 'sites.pages.update'],
  'sites.git.export.ac3': ['sites.projects.create'],
  'sites.git.export.ac4': ['sites.projects.create', 'sites.files.write'],
  'sites.git.sync.ac16': [...BASE, 'sites.pages.create'],
  'sites.git.sync.ac17': [...BASE, 'sites.pages.create', 'needs-attention.list'],
  'sites.git.sync.ac18': BASE,
  'sites.git.sync.ac19': [...BASE, 'sites.pages.update'],
  'sites.git.sync.ac20': [...BASE, 'sites.pages.update', 'needs-attention.list', ...AWAY_TOOLS],
  'sites.git.sync.ac21': [...BASE, 'clients.delete', 'clients.restore', 'clients.resume'],
  'sites.git.export.ac5': ['sites.projects.create', 'sites.pages.create'],
};

async function linked(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], options: { private?: boolean } = {}) {
  const site = await acmeHome(h, expect, { who: ADMIN });
  const git = siteFake(h, 'git');
  const repo = git.repository(`acme-home-${Date.now()}`, options);
  const link = await done(expect, rest(h, ADMIN), S.GitConnect, { projectId: site.id, provider: 'git', repository: repo.repository, branch: 'main', ...(await approved(h, expect, site.id, repo.repository)) }, 'linking the repository');
  return { site, git, repo, link };
}

async function changedHero(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], site: Project, words: string) {
  const page = pageFile(await files(h, expect, site, rest(h, ADMIN)), firstPage(site).id);
  return { [page.path]: JSON.stringify({ ...page.json, body: [section(heading(words))] }, null, 2) };
}

type H = Harness;

const repos = (h: H): FakeGit => h.fakes.git;

const asSaved = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

let named = 0;
const repositoryName = (h: H, what = 'acme-home') => `acme/${what}-${(h.currentStep ?? 'step').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${Date.now().toString(36)}${++named}`;

function changedIn(commits: FakeCommit[], commit: FakeCommit): string[] {
  const parent = commits.find((x) => x.commit === commit.parent)?.files ?? {};
  const keys = new Set([...Object.keys(parent), ...Object.keys(commit.files)]);
  return [...keys].filter((k) => parent[k] !== commit.files[k]).sort();
}

async function approvedIn(h: H, expect: Expect, projectId: string, repository: string, who: string, subAccount: string) {
  const asked = await done(expect, rest(h, who, subAccount), S.GitApproval, { projectId, repository, branch: 'main' }, `${who} opening the provider's approval screen`);
  return { code: new URL(asked.url).searchParams.get('code') ?? '', state: asked.state };
}

async function linkSite(h: H, expect: Expect, site: Project, before?: Record<string, string>) {
  const git = repos(h);
  const repo = git.repository(repositoryName(h));
  if (before) git.pushQuietly(repo.repository, 'main', before, 'What the branch held before');
  const link = await done(expect, rest(h, ADMIN), S.GitConnect, { projectId: site.id, provider: 'git', repository: repo.repository, branch: 'main', ...(await approved(h, expect, site.id, repo.repository)) }, 'linking the repository');
  return { git, repository: repo.repository, link };
}

async function threePages(h: H, expect: Expect) {
  const site = await acmeHome(h, expect, { who: ADMIN });
  await addPage(h, expect, site, 'About', '/about', [section(heading('About Acme'))], undefined, ADMIN);
  const now = (await addPage(h, expect, site, 'Contact', '/contact', [section(heading('Contact Acme'))], undefined, ADMIN)).project;
  return { site: now, home: firstPage(now).id, about: pageOf(now, '/about').id, contact: pageOf(now, '/contact').id };
}

async function pageChanged(h: H, expect: Expect, site: Project, pageId: string, words: string) {
  const page = pageFile(await files(h, expect, site, rest(h, ADMIN)), pageId);
  return { [page.path]: asSaved({ ...page.json, body: [section(heading(words))] }) };
}

async function wordsOf(h: H, expect: Expect, site: Project, pageId: string, version?: number): Promise<string> {
  const read = await done(expect, rest(h, ADMIN), S.FilesRead, { projectId: site.id, ...(version === undefined ? {} : { version }) }, `reading the files${version === undefined ? '' : ` of version ${version}`}`);
  return texts(pageFile(read, pageId).json.body).join(' | ');
}

function branchWords(git: FakeGit, repository: string, pageId: string): string {
  const content = git.files(repository, 'main')[`pages/${pageId}.json`];
  if (content === undefined) throw new Error(`the branch holds no pages/${pageId}.json`);
  return texts((JSON.parse(content) as { body: Parameters<typeof texts>[0] }).body).join(' | ');
}

async function heroSaved(h: H, expect: Expect, site: Project, pageId: string, words: string, who = ADMIN): Promise<number> {
  return (await savePage(h, expect, site, pageId, { document: web([section(heading(words))]) }, who)).project.version;
}

const versionOf = async (h: H, expect: Expect, site: Project): Promise<number> => (await getProject(h, expect, site.id, ADMIN)).version;

async function versionAfter(h: H, expect: Expect, site: Project, version: number, what: string): Promise<Project> {
  return poll(async () => {
    const now = await getProject(h, expect, site.id, ADMIN);
    return now.version > version ? now : null;
  }, what);
}

async function commitsAfter(h: H, git: FakeGit, repository: string, count: number, what: string): Promise<FakeCommit[]> {
  await poll(async () => (git.commits(repository, 'main').length > count ? true : null), what);
  await h.engine?.settle();
  return git.commits(repository, 'main');
}

function holdingPushes(h: H, projectId: string): () => Promise<void> {
  const relay = h.engine?.relay;
  if (!relay) throw new Error('the harness runs no engine, so no event can be held back');
  const stop = relay.hold((event) => event.kind === 'business' && event.type === 'sites.git.push-due' && event.recordId === projectId);
  return async () => {
    stop();
    await relay.release();
  };
}

function statusOf(git: FakeGit, repository: string, commit: string): Promise<FakeStatus> {
  return poll(async () => git.statuses(repository).find((s) => s.commit === commit) ?? null, `a commit status beside ${commit.slice(0, 12)}`);
}

async function signedPush(h: H, event: Record<string, unknown>): Promise<number> {
  const body = JSON.stringify(event);
  const signature = `sha256=${createHmac('sha256', repos(h).provider.signingSecret).update(body).digest('hex')}`;
  const host = h.world.brands[0]?.host ?? '';
  const response = await h.fetch(`https://${host}/${'sites.git.events.receive'.split('.').join('/')}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-github-delivery': randomUUID(), 'x-hub-signature-256': signature },
    body,
  });
  await response.text();
  return response.status;
}

async function linkIdOf(h: H, projectId: string): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ id: string }>(`SELECT id::text AS id FROM sites_git_links WHERE project_id = $1 AND status = 'linked'`, [projectId]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('the project has no live repository link');
  return id;
}

async function liveAndLinked(h: H, expect: Expect) {
  const site = await acmeHome(h, expect, { who: ADMIN });
  const live = await publish(h, expect, site, ADMIN);
  const { git, repository, link } = await linkSite(h, expect, site);
  return { site, live, git, repository, link };
}

async function onlyPreviews(h: H, expect: Expect, site: Project, live: Project & { live: NonNullable<Project['live']> }, git: FakeGit, repository: string, words: string): Promise<void> {
  const pushed = await git.push(repository, 'main', await pageChanged(h, expect, site, firstPage(site).id, words));
  const status = await statusOf(git, repository, pushed.commit);
  expect.equal(status.state, 'success', `the commit shows a passing status (${status.description})`);
  if (status.url === null) throw new Error(`the passing status has no preview link: ${status.description}`);
  const shown = await open(h, status.url);
  expect.ok(shown.status === 200 && shown.body.includes(words), `the preview link shows the change (${shown.status})`);
  await h.engine?.settle();
  const now = await getProject(h, expect, site.id, ADMIN);
  expect.equal(now.live?.version, live.live.version, 'the live version stays as it was');
  expect.ok(!(await open(h, addressOf(live))).body.includes(words), 'the live site does not show the change');
}

const THROWS = {
  path: 'components/BrokenPrice.jsx',
  content: ['export const editable = {};', "export default function BrokenPrice() { throw new Error('price table missing'); }"].join('\n'),
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
}
const gitEnv = () => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });

async function inFolder<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'acme-home-history-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function saved(dir: string, out: { fileName: string; bundle?: string | undefined }, as = out.fileName): string {
  if (out.bundle === undefined) throw new Error(`the history came back with no bundle (${out.fileName})`);
  const file = path.join(dir, as);
  writeFileSync(file, Buffer.from(out.bundle, 'base64'));
  return file;
}

function cloned(expect: Expect, dir: string, bundle: string, into = 'acme-home'): string {
  git(dir, 'clone', '--quiet', bundle, into);
  const at = path.join(dir, into);
  const fsck = spawnSync('git', ['fsck', '--full', '--strict'], { cwd: at, encoding: 'utf8', env: gitEnv() });
  const said = `${fsck.stdout}${fsck.stderr}`;
  expect.ok(fsck.status === 0 && !/error|missing|broken|bad|warning/i.test(said), `git fsck is clean (exit ${String(fsck.status)}): ${said.slice(0, 400)}`);
  return at;
}

export default {
  'sites.git.sync.ac1': async ({ h, expect }) => {
    const { site, git, repo, link } = await linked(h, expect);
    const pushed = git.files(repo.repository, 'main');
    expect.ok(Object.keys(pushed).some((p) => p === 'styles.json') && Object.keys(pushed).some((p) => p.startsWith('pages/')), 'the repository holds the project\'s files');
    await git.push(repo.repository, 'main', await changedHero(h, expect, site, 'Pushed from the repository'));
    const now = await poll(async () => {
      const p = await getProject(h, expect, site.id, ADMIN);
      return p.version > site.version ? p : null;
    }, 'the pushed change to arrive as a version');
    expect.ok(texts(firstPage(now).document.body).includes('Pushed from the repository'), 'the pushed change appears as a new version');
    const last = await lastEntry(h, site.id);
    expect.equal([last.principalKind, last.principalId], ['app', link.appId], 'the Activity log names the repository link as an App');
  },
  'sites.git.sync.ac2': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const repo = siteFake(h, 'git').repository(`acme-${Date.now()}`);
    const approval = await approved(h, expect, site.id, repo.repository);
    await asKim(h, without('manage-settings'), async (kim) => {
      forbiddenEach(expect, await call(kim, S.GitConnect, { projectId: site.id, provider: 'git', repository: repo.repository, branch: 'main', ...approval }), 'linking a repository');
    });
    expect.equal(Object.keys(siteFake(h, 'git').files(repo.repository, 'main')).length, 0, 'nothing is linked');
  },
  'sites.git.sync.ac3': async ({ h, expect }) => {
    const { site, git, repo } = await linked(h, expect);
    const page = pageFile(await files(h, expect, site, rest(h, ADMIN)), firstPage(site).id);
    await git.push(repo.repository, 'main', { [page.path]: JSON.stringify({ ...page.json, body: [{ type: 'Carousel3D', props: {} }] }) }, 'a broken page');
    await done(expect, rest(h, ADMIN), S.GitSync, { projectId: site.id }, 'syncing now');
    const now = await getProject(h, expect, site.id, ADMIN);
    expect.equal(now.version, site.version, 'the commit is not applied and the draft stays as it was');
    mentions(expect, await needsAttention(h), [page.path, 'Carousel3D'], 'Needs attention says which file failed and why');
  },
  'sites.git.sync.ac4': async ({ h, expect }) => {
    const { site, git, repo } = await linked(h, expect);
    await git.push(repo.repository, 'main', await changedHero(h, expect, site, 'Before unlinking'));
    const synced = await poll(async () => {
      const p = await getProject(h, expect, site.id, ADMIN);
      return p.version > site.version ? p : null;
    }, 'the first push to arrive');
    await done(expect, rest(h, ADMIN), S.GitDisconnect, { projectId: site.id }, 'unlinking');
    await git.push(repo.repository, 'main', await changedHero(h, expect, synced, 'After unlinking'));
    await done(expect, rest(h, ADMIN), S.VersionsList, { projectId: site.id }, 'reading the versions');
    const now = await getProject(h, expect, site.id, ADMIN);
    expect.equal(now.version, synced.version, 'the new commit is ignored');
    const live = await publish(h, expect, now, ADMIN);
    expect.ok((await open(h, addressOf(live))).body.includes('Before unlinking'), 'the project keeps publishing');
  },
  'sites.git.sync.ac5': async ({ h, expect }) => {
    const { site, git, repo } = await linked(h, expect, { private: true });
    const secrets = git.credentials(repo.repository);
    expect.ok(secrets.length > 0, 'the provider handed over credentials');
    const build = await done(expect, rest(h, ADMIN), S.BuildStart, { projectId: site.id }, 'building');
    const live = await publish(h, expect, site, ADMIN);
    const seen = [JSON.stringify(build), JSON.stringify(await files(h, expect, site, rest(h, ADMIN))), (await open(h, addressOf(live))).body].join('\n');
    for (const secret of secrets) expect.ok(!seen.includes(secret), 'no repository credential is in the build\'s environment, files or output');
  },

  'sites.git.sync.ac6': async ({ h, expect }) => {
    const { site, home, about, contact } = await threePages(h, expect);
    const { git, repository } = await linkSite(h, expect, site);
    const theirs = { ...(await pageChanged(h, expect, site, home, 'Spring menu, from the repository')), ...(await pageChanged(h, expect, site, about, 'About the bakers, from the repository')) };
    const release = holdingPushes(h, site.id);
    let admins = 0;
    try {
      await heroSaved(h, expect, site, home, 'Spring menu, from Acme');
      admins = await heroSaved(h, expect, site, contact, 'Call us on weekdays');
      await git.push(repository, 'main', theirs, 'A new spring menu');
      await versionAfter(h, expect, site, admins, "the repository's commit to come in");
    } finally {
      await release();
    }
    const now = await getProject(h, expect, site.id, ADMIN);
    expect.equal(now.version, admins + 1, "the repository's commit is the next version, after the Admin's");
    mentions(expect, await wordsOf(h, expect, site, home), ['Spring menu, from the repository'], "the draft holds the repository's home page");
    mentions(expect, await wordsOf(h, expect, site, home, admins), ['Spring menu, from Acme'], "the version before it holds the Admin's");
    mentions(expect, await wordsOf(h, expect, site, about), ['About the bakers, from the repository'], "the repository's other change is in the draft");
    mentions(expect, await wordsOf(h, expect, site, contact), ['Call us on weekdays'], "the Admin's other change is in the draft");
    mentions(expect, await needsAttention(h), [`pages/${home}.json`, `version ${admins}`, `version ${now.version}`], 'Needs attention names the file and both versions');
  },

  'sites.git.sync.ac7': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const home = firstPage(site).id;
    const read = await files(h, expect, site, rest(h, ADMIN));
    const styles = read.files.find((f) => f.path === 'styles.json');
    if (!styles) throw new Error('the project has no styles.json');
    const page = pageFile(read, home);
    const held = { 'styles.json': styles.content, [page.path]: asSaved({ ...page.json, body: [section(heading('Fresh bread every morning'))] }) };
    const { git, repository, link } = await linkSite(h, expect, site, held);
    const before = git.commits(repository, 'main');
    expect.ok(link.imported !== null && link.imported.version === site.version + 1, `the repository's files come in as the next version (${JSON.stringify(link.imported)})`);
    await h.engine?.settle();
    const now = await getProject(h, expect, site.id, ADMIN);
    expect.equal(now.version, site.version + 1, "the draft is the Site's next version");
    const draft = await done(expect, rest(h, ADMIN), S.FilesRead, { projectId: site.id }, 'reading the draft');
    for (const [file, content] of Object.entries(held)) expect.equal(draft.files.find((f) => f.path === file)?.content, content, `the draft holds the repository's ${file}`);
    expect.equal(await wordsOf(h, expect, site, home, site.version), texts(page.json.body).join(' | '), 'the earlier draft stays a version, as it was');
    const versions = await done(expect, rest(h, ADMIN), S.VersionsList, { projectId: site.id, limit: 200 }, 'listing the versions');
    expect.ok(versions.versions.some((v) => v.version === site.version), 'the earlier draft is still listed');
    const after = git.commits(repository, 'main');
    expect.equal(after.slice(0, before.length).map((x) => [x.commit, x.by]), before.map((x) => [x.commit, x.by]), "the branch's own commits are as they were");
    const written = after.slice(before.length).flatMap((x) => changedIn(after, x));
    expect.ok(written.every((f) => f === 'pages.json'), `the link writes none of the repository's files over, at most the pages manifest (${written.join(', ')})`);
    for (const [file, content] of Object.entries(held)) expect.equal(git.files(repository, 'main')[file], content, `the branch's ${file} is as it was`);
  },

  'sites.git.sync.ac8': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const readme = '# Acme home\n\nThe website of Acme, a bakery on Mill Street. Changes here go live after a review.\n';
    const { git, repository } = await linkSite(h, expect, site, { 'README.md': readme });
    const branch = git.files(repository, 'main');
    expect.equal(branch['README.md'], readme, 'the README is as it was');
    const read = await files(h, expect, site, rest(h, ADMIN));
    for (const file of read.files) expect.equal(branch[file.path], file.content, `the branch holds the Site's ${file.path}`);
  },

  'sites.git.sync.ac9': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const { git, repository } = await linkSite(h, expect, site);
    const before = git.commits(repository, 'main').length;
    const home = firstPage(site).id;
    const version = await heroSaved(h, expect, site, home, 'Open late on Fridays');
    const added = (await commitsAfter(h, git, repository, before, "the Admin's version to reach the branch")).slice(before);
    expect.equal(added.length, 1, `the branch gets one commit (${added.map((x) => x.message).join(' / ')})`);
    const [commit] = added;
    expect.equal(commit?.by, 'us', 'the module wrote it');
    mentions(expect, commit?.message ?? '', [`version ${version}`, `pages/${home}.json`, h.world.user(ADMIN).name], 'its message names the version, the page file and the Admin');
  },

  'sites.git.sync.ac10': async ({ h, expect }) => {
    const { site, home, about } = await threePages(h, expect);
    const { git, repository } = await linkSite(h, expect, site);
    const theirs = git.pushQuietly(repository, 'main', await pageChanged(h, expect, site, about, 'Meet the bakers'), 'The About page');
    const before = git.commits(repository, 'main').length;
    await heroSaved(h, expect, site, home, 'Open late on Fridays');
    const commits = await commitsAfter(h, git, repository, before, "the Admin's change to reach the branch");
    const last = commits.at(-1);
    expect.ok(last?.by === 'us' && last.parent === theirs.commit, `the Admin's commit goes on top of the pushed one (${commits.map((x) => `${x.by}:${x.commit.slice(0, 7)}<-${x.parent?.slice(0, 7) ?? 'none'}`).join(', ')})`);
    mentions(expect, `${branchWords(git, repository, home)} ${branchWords(git, repository, about)}`, ['Open late on Fridays', 'Meet the bakers'], 'the branch holds both changes');
    mentions(expect, `${await wordsOf(h, expect, site, home)} ${await wordsOf(h, expect, site, about)}`, ['Open late on Fridays', 'Meet the bakers'], 'the draft holds both changes');
  },

  'sites.git.sync.ac11': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const { git, repository } = await linkSite(h, expect, site);
    const before = git.commits(repository, 'main').length;
    const home = firstPage(site).id;
    const release = holdingPushes(h, site.id);
    const versions: number[] = [];
    try {
      for (const words of ['Open at seven', 'Open at seven, closed on Mondays', 'Open at seven, closed on Mondays and Tuesdays']) versions.push(await heroSaved(h, expect, site, home, words));
    } finally {
      await release();
    }
    const added = (await commitsAfter(h, git, repository, before, 'the three versions to reach the branch')).slice(before);
    expect.equal(added.length, 1, `the branch gets one commit (${added.map((x) => x.message).join(' / ')})`);
    mentions(expect, added[0]?.message ?? '', versions.map((v) => `version ${v}`), 'it names each of the three versions');
  },

  'sites.git.sync.ac12': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const { git, repository } = await linkSite(h, expect, site);
    const before = git.commits(repository, 'main').map((x) => x.commit);
    const renamed = (await savePage(h, expect, site, firstPage(site).id, { name: 'Welcome' }, ADMIN)).project;
    expect.ok(renamed.version > site.version, 'the rename is a version');
    await h.engine?.settle();
    const pushed = await poll(async () => {
      const { rows } = await h.pools.migrator.query<{ pushed: number | null }>(`SELECT pushed_version AS pushed FROM sites_git_links WHERE project_id = $1 AND status = 'linked'`, [site.id]);
      return (rows[0]?.pushed ?? 0) >= renamed.version ? rows[0]?.pushed ?? null : null;
    }, 'the push for the rename to run');
    expect.ok(pushed !== null, 'the push ran');
    const all = git.commits(repository, 'main');
    const added = all.filter((x) => !before.includes(x.commit));
    expect.equal(added.length, 1, 'the branch gets one commit');
    const first = added[0];
    expect.equal(first ? changedIn(all, first) : [], ['pages.json'], 'it changes the pages manifest and no page file');
    const manifest = JSON.parse(git.files(repository, 'main')['pages.json'] ?? '{}') as { pages?: { id: string; name: string }[] };
    expect.equal(manifest.pages?.find((p) => p.id === firstPage(site).id)?.name, 'Welcome', 'the manifest holds the new name');
  },

  'sites.git.sync.ac13': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const { git, repository } = await linkSite(h, expect, site);
    const home = firstPage(site).id;
    const words = await wordsOf(h, expect, site, home);
    await git.push(repository, 'preview', await pageChanged(h, expect, site, home, 'A draft on another branch'), 'Work in progress');
    const head = git.commits(repository, 'main').at(-1)?.commit ?? '';
    const status = await signedPush(h, { ref: 'refs/heads/main', before: head, after: '0'.repeat(40), created: false, deleted: true, forced: false, repository: { full_name: repository }, head_commit: null, commits: [] });
    expect.ok(status >= 200 && status < 300, `the deleted branch's push is taken (${status})`);
    await h.engine?.settle();
    const now = await getProject(h, expect, site.id, ADMIN);
    expect.equal(now.version, site.version, 'neither changes the draft');
    expect.equal(await wordsOf(h, expect, site, home), words, 'the home page is as it was');
  },

  'sites.git.sync.ac14': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const { git, repository } = await linkSite(h, expect, site);
    const home = firstPage(site).id;
    const sams = await openEditor(h, expect, site, USER, home);
    expect.equal(sams.mode, 'edit', 'Sam has the home page open to edit');
    const pushed = await git.push(repository, 'main', await pageChanged(h, expect, site, home, 'Gluten-free loaves on Saturdays'), 'Saturday loaves');
    await h.engine?.settle();
    expect.equal((await getProject(h, expect, site.id, ADMIN)).version, site.version, "Sam's page is not changed under him");
    mentions(expect, await needsAttention(h), ['waits', repository], 'Needs attention says the commit waits for the page');
    await done(expect, rest(h, USER), S.EditorClose, { token: sams.token }, 'Sam closing the page');
    const synced = await done(expect, rest(h, ADMIN), S.GitSync, { projectId: site.id }, 'the next sync');
    expect.ok(synced.applied.includes(pushed.commit), `the sync brings the commit in (${JSON.stringify(synced)})`);
    mentions(expect, await wordsOf(h, expect, site, home), ['Gluten-free loaves on Saturdays'], 'nothing is lost: the draft holds the commit');
  },

  'sites.git.sync.ac15': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const { git, repository } = await linkSite(h, expect, site);
    const acmes = (await done(expect, rest(h, ADMIN), S.GitGet, { projectId: site.id }, "reading Acme's link")).link;
    const birch = await project(h, expect, 'website', 'Birch home', { who: BIRCH_ADMIN, subAccount: 'Birch' });
    const linking = await call(rest(h, BIRCH_ADMIN, 'Birch'), S.GitConnect, { projectId: birch.id, provider: 'git', repository, branch: 'main', ...(await approvedIn(h, expect, birch.id, repository, BIRCH_ADMIN, 'Birch')) });
    refused(expect, linking, 'invalid_input', "Birch's Admin linking the branch Acme's Site is linked to", 'branch');
    expect.equal((await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), S.GitGet, { projectId: birch.id }, "reading Birch's link")).link, null, 'Birch links nothing');
    const now = (await done(expect, rest(h, ADMIN), S.GitGet, { projectId: site.id }, "reading Acme's link again")).link;
    expect.equal(now, acmes, "Acme's link is unchanged");
    await git.push(repository, 'main', await pageChanged(h, expect, site, firstPage(site).id, 'Still Acme'));
    await versionAfter(h, expect, site, site.version, "the next push to reach Acme's Site");
    expect.equal((await getProject(h, expect, birch.id, BIRCH_ADMIN, 'Birch')).version, birch.version, "Birch's Site is untouched");
  },

  'sites.git.preview.ac1': async ({ h, expect }) => {
    const { site, live, git, repository, link } = await liveAndLinked(h, expect);
    expect.equal(link.publishOnPush, false, 'the link does not publish on push');
    await onlyPreviews(h, expect, site, live, git, repository, 'Hot cross buns are back');
  },

  'sites.git.preview.ac2': async ({ h, expect }) => {
    const { site, live, git, repository, link } = await liveAndLinked(h, expect);
    const on = await done(expect, rest(h, ADMIN), S.GitUpdate, { projectId: site.id, publishOnPush: true }, 'turning on publish on push');
    expect.equal(on.publishOnPush, true, 'publish on push is on');
    const words = 'Hot cross buns are back';
    await git.push(repository, 'main', await pageChanged(h, expect, site, firstPage(site).id, words));
    await poll(async () => ((await open(h, addressOf(live))).body.includes(words) ? true : null), 'the live site to show the change');
    const published = (await entries(h, site.id)).filter((e) => e.action === S.ProjectPublish.name);
    expect.ok(published.some((e) => e.principalKind === 'app' && e.principalId === link.appId), `the Activity log names the repository link as the App that published it (${JSON.stringify(published.map((e) => [e.principalKind, e.principalId]))})`);
  },

  'sites.git.preview.ac3': async ({ h, expect }) => {
    const { site, live, git, repository } = await liveAndLinked(h, expect);
    await asKim(h, NO_PUBLISH, async (kim) => forbiddenEach(expect, await call(kim, S.GitUpdate, { projectId: site.id, publishOnPush: true }), 'turning on publish on push without publish'));
    expect.equal((await done(expect, rest(h, ADMIN), S.GitGet, { projectId: site.id }, 'reading the link')).link?.publishOnPush, false, 'publish on push stays off');
    await onlyPreviews(h, expect, site, live, git, repository, 'Hot cross buns are back');
  },

  'sites.git.preview.ac4': async ({ h, expect }) => {
    const { site, live, git, repository } = await liveAndLinked(h, expect);
    await done(expect, rest(h, ADMIN), S.GitUpdate, { projectId: site.id, publishOnPush: true }, 'turning on publish on push');
    const page = pageFile(await files(h, expect, site, rest(h, ADMIN)), firstPage(site).id);
    const pushed = await git.push(repository, 'main', { [THROWS.path]: THROWS.content, [page.path]: asSaved({ ...page.json, body: [section(heading('Our prices')), c('custom/BrokenPrice', {})] }) }, 'A price table');
    const status = await statusOf(git, repository, pushed.commit);
    expect.equal(status.state, 'failure', `the commit shows a failing status (${status.description})`);
    mentions(expect, status.description, ['price table missing'], 'the status says why');
    await h.engine?.settle();
    const said = await poll(async () => {
      const now = await needsAttention(h);
      return now.includes('did not build') ? now : null;
    }, "Needs attention to say the commit did not build");
    mentions(expect, said, ['did not build', pushed.commit.slice(0, 12)], 'Needs attention says the commit did not build');
    const now = await getProject(h, expect, site.id, ADMIN);
    expect.equal(now.live?.version, live.live.version, 'the live version stays as it was');
    expect.ok(!(await open(h, addressOf(live))).body.includes('Our prices'), 'the live site is unchanged');
  },

  'sites.git.preview.ac5': async ({ h, expect }) => {
    const { site, live, git, repository } = await liveAndLinked(h, expect);
    await done(expect, rest(h, ADMIN), S.GitUpdate, { projectId: site.id, publishOnPush: true }, 'the Admin turning on publish on push');
    const off = await asKim(h, NO_PUBLISH, async (kim) => done(expect, kim, S.GitUpdate, { projectId: site.id, publishOnPush: false }, 'turning publish on push off without publish'));
    expect.equal(off.publishOnPush, false, 'it is off');
    await onlyPreviews(h, expect, site, live, git, repository, 'Hot cross buns are back');
  },

  'sites.git.preview.ac6': async ({ h, expect }) => {
    const { site, live, git, repository } = await liveAndLinked(h, expect);
    await done(expect, rest(h, ADMIN), S.GitUpdate, { projectId: site.id, publishOnPush: true }, 'turning on publish on push');
    await h.clock.advance(60_000);
    await undo(h, expect, await linkIdOf(h, site.id), ADMIN);
    expect.equal((await done(expect, rest(h, ADMIN), S.GitGet, { projectId: site.id }, 'reading the link')).link?.publishOnPush, false, 'publish on push is off again');
    await onlyPreviews(h, expect, site, live, git, repository, 'Hot cross buns are back');
  },

  'sites.git.export.ac1': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const home = firstPage(site).id;
    await heroSaved(h, expect, site, home, 'Fresh bread daily', USER);
    await heroSaved(h, expect, site, home, 'Fresh bread and cakes daily', ADMIN);
    const versions = (await done(expect, rest(h, ADMIN), S.VersionsList, { projectId: site.id, limit: 200 }, 'listing the versions')).versions;
    expect.equal(versions.length, 3, 'the Site has three saved versions');
    const draft = await files(h, expect, site, rest(h, ADMIN));
    const out = await done(expect, rest(h, ADMIN), S.GitExport, { projectId: site.id }, 'downloading its history');
    await inFolder(async (dir) => {
      const at = cloned(expect, dir, saved(dir, out));
      const log = git(at, 'log', '--reverse', '--format=%an').trim().split('\n');
      expect.equal(log.length, versions.length, 'one commit per version');
      expect.equal(log, [ADMIN, USER, ADMIN].map((who) => h.world.user(who).name), 'oldest first, each naming who saved it');
      const tracked = git(at, 'ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n').sort();
      const own = ['site.json', 'pages.json'].filter((f) => !draft.files.some((d) => d.path === f));
      expect.equal(tracked, [...draft.files.map((f) => f.path), ...own].sort(), "the newest commit holds the draft's files and its settings");
      for (const file of draft.files) {
        const held = execFileSync('git', ['show', `HEAD:${file.path}`], { cwd: at, env: gitEnv(), maxBuffer: 64 * 1024 * 1024 });
        const expected = file.kind === 'asset' ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf8');
        expect.ok(held.equals(expected), `the newest commit holds the draft's ${file.path} as it is`);
      }
    });
  },

  'sites.git.export.ac2': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const home = firstPage(site).id;
    await heroSaved(h, expect, site, home, 'Fresh bread daily');
    const first = await done(expect, rest(h, ADMIN), S.GitExport, { projectId: site.id }, 'downloading its history');
    const again = await done(expect, rest(h, ADMIN), S.GitExport, { projectId: site.id }, 'downloading it again, unchanged');
    expect.equal(again.head, first.head, 'the same history gives the same commits');
    await heroSaved(h, expect, site, home, 'Fresh bread and cakes daily');
    const later = await done(expect, rest(h, ADMIN), S.GitExport, { projectId: site.id }, 'downloading its history after another save');
    await inFolder(async (dir) => {
      const at = cloned(expect, dir, saved(dir, first));
      const before = git(at, 'rev-list', 'HEAD').trim().split('\n');
      const newer = saved(dir, later, 'acme-home-later.bundle');
      git(at, 'pull', '--ff-only', '--quiet', newer, 'main');
      const after = git(at, 'rev-list', 'HEAD').trim().split('\n');
      expect.equal(after.length, before.length + 1, 'one commit on top');
      expect.equal(after.slice(1), before, "every commit of the earlier history, unchanged");
      expect.equal(git(at, 'rev-parse', 'HEAD').trim(), later.head, 'the pull fast-forwards to the newer head');
    });
  },

  'sites.git.export.ac3': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    await asKim(h, without('view'), async (kim) => forbiddenEach(expect, await call(kim, S.GitExport, { projectId: site.id }), 'downloading its history without view'));
  },

  'sites.git.export.ac4': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    let previous: string[] = [];
    for (const round of [1, 2, 3]) {
      const photos = [1, 2, 3].map((n) => ({ path: `assets/photos/shop-${round}-${n}.jpg`, content: randomBytes(3_300_000).toString('base64') }));
      await done(expect, rest(h, ADMIN), S.FilesWrite, { projectId: site.id, files: photos, remove: previous }, `saving the shop photos, round ${round}`);
      previous = photos.map((p) => p.path);
    }
    const out = await call(rest(h, ADMIN), S.GitExport, { projectId: site.id });
    const message = refused(expect, out, 'invalid_input', 'downloading a history of more than 25 MB');
    mentions(expect, message, ['MB', 'repository'], 'it says the history is too large for one download and that a linked repository keeps it');
    expect.ok(!out.ok, 'nothing is answered');
  },
  'sites.git.sync.ac16': async ({ h, expect }) => {
    const { site, about } = await threePages(h, expect);
    const { git, repository } = await linkSite(h, expect, site);
    await commitsAfter(h, git, repository, 0, 'the link writing the Site');
    const manifest = JSON.parse(git.files(repository, 'main')['pages.json'] ?? '{}') as { pages: { id: string; name: string; path: string }[]; redirects?: unknown[] };
    const pages = manifest.pages.map((p) => (p.id === about ? { ...p, name: 'About us', path: '/about-us' } : p));
    const redirects = [...(manifest.redirects ?? []), { from: '/about', to: '/about-us', permanent: true }];
    const before = await versionOf(h, expect, site);
    await git.push(repository, 'main', { 'pages.json': asSaved({ ...manifest, pages, redirects }) }, 'About moves to /about-us');
    const after = await versionAfter(h, expect, site, before, 'the manifest change to come in');
    const moved = after.pages.find((p) => p.id === about);
    expect.equal([moved?.name, moved?.path], ['About us', '/about-us'], 'the page has its new name and address');
    const live = await publish(h, expect, after, ADMIN);
    const old = await open(h, addressOf(live, '/about'));
    expect.ok([301, 308].includes(old.status) && (old.response.headers.get('location') ?? '').endsWith('/about-us'), `and the redirect from /about (${old.status} ${old.response.headers.get('location') ?? ''})`);
    expect.equal(after.pages.filter((p) => p.id !== about).map((p) => [p.name, p.path]), site.pages.filter((p) => p.id !== about).map((p) => [p.name, p.path]), 'nothing else changes');
  },

  'sites.git.sync.ac17': async ({ h, expect }) => {
    const { site, about, contact } = await threePages(h, expect);
    const { git, repository } = await linkSite(h, expect, site);
    await commitsAfter(h, git, repository, 0, 'the link writing the Site');
    const manifest = JSON.parse(git.files(repository, 'main')['pages.json'] ?? '{}') as { pages: { id: string; path: string }[] };
    const pages = manifest.pages.map((p) => (p.id === contact ? { ...p, path: '/about' } : p));
    const before = await versionOf(h, expect, site);
    const { commit } = await git.push(repository, 'main', { 'pages.json': asSaved({ ...manifest, pages }) }, 'Contact on /about too');
    const status = await statusOf(git, repository, commit);
    expect.equal(status.state, 'failure', 'the commit shows a failing status');
    mentions(expect, status.description, ['pages.json'], 'the status names the manifest');
    await h.engine?.settle();
    expect.equal(await versionOf(h, expect, site), before, 'the draft stays as it was');
    expect.equal((await getProject(h, expect, site.id, ADMIN)).pages.find((p) => p.id === about)?.path, '/about', 'About keeps its address');
    mentions(expect, await needsAttention(h, ADMIN), ['pages.json'], 'Needs attention names the manifest');
  },

  'sites.git.sync.ac18': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const repository = repositoryName(h, 'new');
    await done(expect, rest(h, ADMIN), S.GitConnect, { projectId: site.id, provider: 'git', repository, branch: 'main', create: true, ...(await approved(h, expect, site.id, repository)) }, 'linking it to a new repository');
    const git = repos(h);
    await commitsAfter(h, git, repository, 0, 'the new repository to hold the Site');
    const held = Object.keys(git.files(repository, 'main'));
    expect.ok(held.includes('pages.json') && held.includes('styles.json') && held.some((f) => f.startsWith('pages/')), `the repository holds the Site's files and its pages manifest (${held.join(', ')})`);
    const other = await acmeHome(h, expect, { who: ADMIN });
    const again = await call(rest(h, ADMIN), S.GitConnect, { projectId: other.id, provider: 'git', repository, branch: 'main', create: true, ...(await approved(h, expect, other.id, repository)) });
    mentions(expect, refused(expect, again, 'invalid_input', 'making a repository of the same name again'), ['exist'], 'it says the repository exists');
  },

  'sites.git.sync.ac19': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const { git, repository } = await linkSite(h, expect, site);
    const count = (await commitsAfter(h, git, repository, 0, 'the link writing the Site')).length;
    const before = await versionOf(h, expect, site);
    const { commit: theirs } = await git.push(repository, 'main', await changedHero(h, expect, site, 'Pushed from the repository'), 'Hero from the repository');
    const pushedIn = await versionAfter(h, expect, site, before, 'the push to come in');
    const saved = await heroSaved(h, expect, pushedIn, firstPage(site).id, 'Saved in the app');
    const after = await commitsAfter(h, git, repository, count + 1, 'the save to go out');
    const ours = after.filter((x) => x.by === 'us').at(-1)?.commit;
    const versions = (await done(expect, rest(h, ADMIN), S.VersionsList, { projectId: site.id, limit: 200 }, 'listing the versions')).versions;
    expect.equal(versions.find((v) => v.version === pushedIn.version)?.commit, theirs, 'the version the push brought names its commit');
    expect.equal(versions.find((v) => v.version === saved)?.commit, ours, 'the version that went out names the commit it made');
  },

  'sites.git.sync.ac21': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const { git, repository } = await linkSite(h, expect, site);
    await commitsAfter(h, git, repository, 0, 'the link writing the Site');
    const home = firstPage(site).id;
    const before = await versionOf(h, expect, site);
    const owner = rest(h, OWNER, null);
    const acme = h.world.subAccount('Acme');
    const intoTrash = await changedHero(h, expect, site, 'Pushed into the trash');
    await done(expect, owner, AC.ClientsDelete, { id: acme.id, confirmName: acme.name }, 'putting Acme in the trash');
    try {
      await git.push(repository, 'main', intoTrash, 'Into the trash');
      await h.engine?.settle();
    } finally {
      await done(expect, owner, AC.ClientsRestore, { id: acme.id }, 'restoring Acme');
      const resumed = await call(owner, AC.ClientsResume, { id: acme.id });
      expect.ok(resumed.ok || JSON.stringify(resumed).includes('not paused'), `Acme is running again (${JSON.stringify(resumed).slice(0, 200)})`);
    }
    const read = async () => (await getProject(h, expect, site.id, OWNER)).version;
    expect.equal(await read(), before, 'the push into the trash changed nothing');
    const path = `pages/${home}.json`;
    const onBranch = JSON.parse(git.files(repository, 'main')[path] ?? '{}') as Record<string, unknown>;
    await git.push(repository, 'main', { [path]: asSaved({ ...onBranch, body: [section(heading('Pushed into the trash')), section(heading('And after the restore'))] }) }, 'After the restore');
    await poll(async () => ((await read()) > before ? true : null), 'the push after the restore');
    const words = JSON.stringify((await getProject(h, expect, site.id, OWNER)).pages.find((p) => p.id === home)?.document ?? null);
    expect.ok(words.includes('Pushed into the trash') && words.includes('And after the restore'), `both commits' changes are in (${words})`);
  },

  'sites.git.export.ac5': async ({ h, expect }) => {
    const { site } = await threePages(h, expect);
    const out = await done(expect, rest(h, ADMIN), S.GitExport, { projectId: site.id, format: 'zip' }, 'downloading its code');
    expect.ok(out.content !== undefined, 'the code comes as a file');
    const zip = Buffer.from(out.content ?? '', 'base64');
    expect.equal(zip.subarray(0, 4).toString('latin1'), 'PK\u0003\u0004', 'it is a zip');
    const names = new Set<string>();
    for (let at = zip.indexOf('PK\u0001\u0002', 0, 'latin1'); at !== -1; at = zip.indexOf('PK\u0001\u0002', at + 4, 'latin1')) {
      const length = zip.readUInt16LE(at + 28);
      names.add(zip.subarray(at + 46, at + 46 + length).toString('utf8'));
    }
    const draft = (await files(h, expect, site, rest(h, ADMIN))).files.map((f) => f.path);
    for (const file of [...draft, 'pages.json']) expect.ok(names.has(file), `the zip holds ${file} (${[...names].join(', ')})`);
    expect.ok(!names.has('site.json'), "the project's own settings file is left out");
  },
  'sites.git.sync.ac20': async ({ h, expect }) => {
    const site = await acmeHome(h, expect, { who: ADMIN });
    const { git, repository } = await linkSite(h, expect, site);
    const count = (await commitsAfter(h, git, repository, 0, 'the link writing the Site')).length;
    const afterLeaving = await changedHero(h, expect, site, 'Pushed after the Admin left');
    await away(h, ADMIN, async () => {
      await heroSaved(h, expect, site, firstPage(site).id, 'Saved after the Admin left', USER);
      await h.engine?.settle();
      expect.equal(git.commits(repository, 'main').length, count, 'nothing more goes to the repository');
      const before = (await getProject(h, expect, site.id, OWNER)).version;
      await git.push(repository, 'main', afterLeaving, 'After the Admin left');
      await h.engine?.settle();
      expect.equal((await getProject(h, expect, site.id, OWNER)).version, before, 'the push changes nothing');
      mentions(expect, await needsAttention(h, OWNER), ['stopped', 'link'], 'Needs attention says the link stopped and how to link again');
    });
  },
} satisfies Bindings;
