// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import type { Network } from '@mados/code-runtime';
import { callerFor, obj, str, type Answer, type Call } from './http.ts';

const API = 'https://api.github.com';
const WEB = 'https://github.com';

export interface GitHubAppSettings {
  slug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  webhookSecret: string;
}

export function githubFromEnv(env: Readonly<Record<string, string | undefined>>): GitHubAppSettings | null {
  const read = (name: string) => {
    const value = env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  };
  const slug = read('MADOS_GITHUB_APP_SLUG');
  const clientId = read('MADOS_GITHUB_CLIENT_ID');
  const clientSecret = read('MADOS_GITHUB_CLIENT_SECRET');
  const privateKey = read('MADOS_GITHUB_PRIVATE_KEY')?.replace(/\\n/g, '\n');
  const webhookSecret = read('MADOS_GITHUB_WEBHOOK_SECRET');
  if (!slug || !clientId || !clientSecret || !privateKey || !webhookSecret) return null;
  return { slug, clientId, clientSecret, privateKey, webhookSecret };
}

interface Shape {
  holds(path: string): boolean;
  bytes(path: string): boolean;
}

interface Entry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  size?: number;
}

const MOST_FILES = 500;
const MOST_BYTES = 20_000_000;
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9._-]+)$/;
const blobId = (content: Buffer) => createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
const asBuffer = (content: string, bytes: boolean) => Buffer.from(content, bytes ? 'base64' : 'utf8');

class GitHubTrouble extends Error {
  override readonly name = 'GitHubTrouble';
}

export function githubProvider(settings: GitHubAppSettings, network: Network, now: () => number = Date.now) {
  const call = callerFor(network, ['api.github.com', 'github.com']);
  const key: KeyObject = createPrivateKey(settings.privateKey);
  const installUrl = `${WEB}/apps/${encodeURIComponent(settings.slug)}/installations/new`;
  const minted = new Map<string, { token: string; until: number }>();
  const blobs = new Map<string, string>();

  const github = (path: string, auth: string, rest: Partial<Call> = {}): Promise<Answer> =>
    call({ method: 'GET', url: `${API}${path}`, ...rest, headers: { authorization: auth, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'sites-git-sync', ...rest.headers } });
  const fail = (answer: Answer, what: string): never => {
    throw new GitHubTrouble(`GitHub refused ${what} (${answer.status}${str(obj(answer.json())['message']) ? `: ${str(obj(answer.json())['message'])}` : ''}).`);
  };

  const appJwt = () => {
    const seconds = Math.floor(now() / 1000);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const body = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: seconds - 60, exp: seconds + 540, iss: settings.clientId })}`;
    return `${body}.${createSign('RSA-SHA256').update(body).sign(key, 'base64url')}`;
  };

  const split = (repository: string) => {
    const m = REPOSITORY.exec(repository);
    if (!m?.[1] || !m[2]) throw new GitHubTrouble(`${repository} is not a GitHub repository's name (owner/name).`);
    return { owner: m[1], name: m[2], path: `/repos/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}` };
  };

  async function tokenFor(credential: string, repository: string): Promise<string | null> {
    const installation = /^installation:(\d{1,20})$/.exec(credential)?.[1];
    if (installation === undefined) return null;
    const cacheKey = `${installation}/${repository}`;
    const cached = minted.get(cacheKey);
    if (cached && cached.until > now()) return `Bearer ${cached.token}`;
    const answer = await github(`/app/installations/${installation}/access_tokens`, `Bearer ${appJwt()}`, {
      method: 'POST',
      json: { repositories: [split(repository).name], permissions: { contents: 'write', statuses: 'write', metadata: 'read' } },
    });
    if (answer.status === 404 || answer.status === 403 || answer.status === 422) return null;
    if (answer.status !== 201) fail(answer, 'a token for the repository');
    const body = obj(answer.json());
    const token = str(body['token']) ?? fail(answer, 'a token for the repository');
    const ends = Date.parse(str(body['expires_at']) ?? '');
    minted.set(cacheKey, { token, until: (Number.isFinite(ends) ? ends : now() + 3_600_000) - 300_000 });
    return `Bearer ${token}`;
  }

  async function headOf(auth: string, repository: string, branch: string): Promise<{ commit: string | null; empty: boolean }> {
    const answer = await github(`${split(repository).path}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, auth);
    if (answer.status === 404) return { commit: null, empty: false };
    if (answer.status === 409) return { commit: null, empty: true };
    if (answer.status !== 200) fail(answer, `the branch ${branch}`);
    return { commit: str(obj(obj(answer.json())['object'])['sha']) ?? fail(answer, `the branch ${branch}`), empty: false };
  }

  async function treeOf(auth: string, repository: string, commit: string): Promise<{ tree: string; entries: Entry[] } | null> {
    const base = split(repository).path;
    const found = await github(`${base}/git/commits/${commit}`, auth);
    if (found.status === 404 || found.status === 422) return null;
    if (found.status !== 200) fail(found, `the commit ${commit.slice(0, 12)}`);
    const tree = str(obj(obj(found.json())['tree'])['sha']) ?? fail(found, `the commit ${commit.slice(0, 12)}`);
    const listed = await github(`${base}/git/trees/${tree}?recursive=1`, auth, { maxBytes: 25_000_000 });
    if (listed.status !== 200) fail(listed, 'the files of the commit');
    const body = obj(listed.json());
    if (body['truncated'] === true) throw new GitHubTrouble(`The repository ${repository} holds more files than GitHub lists at once.`);
    const entries = (Array.isArray(body['tree']) ? body['tree'] : []).map(obj).filter((e) => e['type'] === 'blob' && typeof e['path'] === 'string' && typeof e['sha'] === 'string');
    return { tree, entries: entries.map((e) => ({ path: String(e['path']), mode: typeof e['mode'] === 'string' ? e['mode'] : '100644', type: 'blob', sha: String(e['sha']), ...(typeof e['size'] === 'number' ? { size: e['size'] } : {}) })) };
  }

  async function blob(auth: string, repository: string, sha: string): Promise<Buffer> {
    const cached = blobs.get(sha);
    if (cached !== undefined) return Buffer.from(cached, 'base64');
    const answer = await github(`${split(repository).path}/git/blobs/${sha}`, auth, { maxBytes: 12_000_000 });
    if (answer.status !== 200) fail(answer, `a file (${sha.slice(0, 12)})`);
    const content = (str(obj(answer.json())['content']) ?? '').replace(/\s+/g, '');
    if (blobs.size > 2_000) blobs.clear();
    blobs.set(sha, content);
    return Buffer.from(content, 'base64');
  }

  async function personToken(code: string): Promise<string | null> {
    const granted = await call({ method: 'POST', url: `${WEB}/login/oauth/access_token`, form: { client_id: settings.clientId, client_secret: settings.clientSecret, code }, headers: { 'user-agent': 'sites-git-sync' } });
    const token = str(obj(granted.json())['access_token']);
    return granted.status === 200 && token !== undefined ? token : null;
  }

  async function handBack(token: string): Promise<void> {
    await call({
      method: 'DELETE',
      url: `${API}/applications/${encodeURIComponent(settings.clientId)}/token`,
      json: { access_token: token },
      headers: { authorization: `Basic ${Buffer.from(`${settings.clientId}:${settings.clientSecret}`).toString('base64')}`, accept: 'application/vnd.github+json', 'user-agent': 'sites-git-sync' },
    }).catch(() => undefined);
  }

  async function each<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array<R>(items.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(8, items.length) }, async () => {
        while (next < items.length) {
          const i = next++;
          out[i] = await work(items[i] as T);
        }
      }),
    );
    return out;
  }

  return {
    signingSecret: settings.webhookSecret,
    installUrl,

    approvalUrl(state: string, redirectUri: string): string {
      return `${WEB}/login/oauth/authorize?${new URLSearchParams({ client_id: settings.clientId, redirect_uri: redirectUri, state }).toString()}`;
    },

    async exchange(code: string, repository: string): Promise<{ token: string; repository: string } | { refused: string } | null> {
      const { owner, path } = split(repository);
      const person = await personToken(code);
      if (person === null) return null;
      try {
        const install = `Install the GitHub App on ${owner} and give it ${repository} (${installUrl}), then link again.`;
        const seen = await github(path, `Bearer ${person}`);
        if (seen.status === 404 || seen.status === 403) return { refused: install };
        if (seen.status !== 200) fail(seen, repository);
        const found = obj(seen.json());
        if (obj(found['permissions'])['push'] !== true) return { refused: `Your GitHub account cannot push to ${repository}, so it cannot link it either. Ask its owner for write access.` };
        const installed = await github(`${path}/installation`, `Bearer ${appJwt()}`);
        if (installed.status === 404) return { refused: install };
        if (installed.status !== 200) fail(installed, `the App's installation on ${owner}`);
        const id = obj(installed.json())['id'];
        if (typeof id !== 'number' || !Number.isSafeInteger(id)) return fail(installed, `the App's installation on ${owner}`);
        const spelled = str(found['full_name']);
        return { token: `installation:${id}`, repository: spelled !== undefined && spelled.toLowerCase() === repository.toLowerCase() ? spelled : repository };
      } finally {
        await handBack(person);
      }
    },

    async create(code: string, repository: string): Promise<{ token: string; repository: string } | { refused: string } | null> {
      const { owner, name } = split(repository);
      const person = await personToken(code);
      if (person === null) return null;
      try {
        const auth = `Bearer ${person}`;
        const install = `Install the GitHub App on ${owner} (${installUrl}), then make the repository again.`;
        let installation: number | null = null;
        for (let page = 1; page <= 10 && installation === null; page++) {
          const listed = await github(`/user/installations?per_page=100&page=${page}`, auth);
          if (listed.status !== 200) fail(listed, 'the installations you reach');
          const items = (Array.isArray(obj(listed.json())['installations']) ? (obj(listed.json())['installations'] as unknown[]) : []).map(obj);
          const found = items.find((i) => str(obj(i['account'])['login'])?.toLowerCase() === owner.toLowerCase());
          const id = found?.['id'];
          if (typeof id === 'number' && Number.isSafeInteger(id)) installation = id;
          if (items.length < 100) break;
        }
        if (installation === null) return { refused: install };
        const me = await github('/user', auth);
        const login = str(obj(me.json())['login']) ?? '';
        const made = await github(login.toLowerCase() === owner.toLowerCase() ? '/user/repos' : `/orgs/${encodeURIComponent(owner)}/repos`, auth, {
          method: 'POST',
          json: { name, private: true, auto_init: false, description: 'A website, kept in step with the Site it was made for.' },
        });
        if (made.status === 422) return { refused: `${repository} already exists on GitHub. Link it instead of making it.` };
        if (made.status === 403 || made.status === 404) return { refused: `Your GitHub account cannot make repositories in ${owner}. Ask its owner, or make it there and link it.` };
        if (made.status !== 201) fail(made, `the new repository ${repository}`);
        const body = obj(made.json());
        const id = body['id'];
        const spelled = str(body['full_name']) ?? repository;
        const reached = await github(`${split(spelled).path}/installation`, `Bearer ${appJwt()}`);
        if (reached.status === 404 && typeof id === 'number') {
          const added = await github(`/user/installations/${installation}/repositories/${id}`, auth, { method: 'PUT' });
          if (added.status !== 204) fail(added, `${spelled} to the App's installation`);
        } else if (reached.status !== 200) fail(reached, `the App's installation on ${owner}`);
        return { token: `installation:${installation}`, repository: spelled };
      } finally {
        await handBack(person);
      }
    },

    async read(credential: string, repository: string, ref: string, shape: Shape, known: Readonly<Record<string, string>> = {}): Promise<{ commit: string | null; files: Record<string, string> } | { revoked: true }> {
      const auth = await tokenFor(credential, repository);
      if (auth === null) return { revoked: true };
      const head = SHA.test(ref) ? ref : (await headOf(auth, repository, ref)).commit;
      if (head === null) return { commit: null, files: {} };
      const listed = await treeOf(auth, repository, head);
      if (listed === null) return { commit: null, files: {} };
      const held = listed.entries.filter((e) => shape.holds(e.path));
      const size = held.reduce((sum, e) => sum + (e.size ?? 0), 0);
      if (held.length > MOST_FILES || size > MOST_BYTES) throw new GitHubTrouble(`The branch holds ${held.length} files of the project's kinds (${Math.round(size / 1_000_000)} MB): a project holds at most ${MOST_FILES} files and ${MOST_BYTES / 1_000_000} MB.`);
      const files = await each(held, async (e) => {
        const bytes = shape.bytes(e.path);
        const have = Object.hasOwn(known, e.path) ? known[e.path] : undefined;
        if (have !== undefined && blobId(asBuffer(have, bytes)) === e.sha) return [e.path, have] as const;
        const content = await blob(auth, repository, e.sha);
        return [e.path, bytes ? content.toString('base64') : content.toString('utf8')] as const;
      });
      return { commit: head, files: Object.fromEntries(files) };
    },

    async write(credential: string, repository: string, branch: string, files: Readonly<Record<string, string>>, message: string, parent: string | null, shape: Shape): Promise<{ commit: string } | { moved: true } | { revoked: true }> {
      const auth = await tokenFor(credential, repository);
      if (auth === null) return { revoked: true };
      const base = split(repository).path;
      const head = await headOf(auth, repository, branch);
      if (head.commit !== parent) return { moved: true };
      let start = parent;
      const pending = { ...files };
      if (head.empty) {
        const [first] = Object.keys(pending).sort();
        if (first === undefined) throw new GitHubTrouble('There is nothing to write to an empty repository.');
        const made = await github(`${base}/contents/${first.split('/').map(encodeURIComponent).join('/')}`, auth, {
          method: 'PUT',
          json: { message, content: asBuffer(pending[first] ?? '', shape.bytes(first)).toString('base64'), branch },
        });
        if (made.status === 409 || made.status === 422) return { moved: true };
        if (made.status !== 201) fail(made, `the first file of ${repository}`);
        start = str(obj(obj(made.json())['commit'])['sha']) ?? fail(made, `the first file of ${repository}`);
      }
      const current = start === null ? null : await treeOf(auth, repository, start);
      if (start !== null && current === null) return { moved: true };
      const before = new Map((current?.entries ?? []).map((e) => [e.path, e]));
      const changes = await each(Object.entries(pending), async ([path, content]) => {
        const bytes = shape.bytes(path);
        const buffer = asBuffer(content, bytes);
        const was = before.get(path);
        if (was?.sha === blobId(buffer)) return null;
        const mode = was?.mode ?? '100644';
        if (!bytes) return { path, mode, type: 'blob', content };
        const made = await github(`${base}/git/blobs`, auth, { method: 'POST', json: { content: buffer.toString('base64'), encoding: 'base64' } });
        if (made.status !== 201) fail(made, `the file ${path}`);
        return { path, mode, type: 'blob', sha: str(obj(made.json())['sha']) ?? fail(made, `the file ${path}`) };
      });
      const tree: object[] = changes.filter((c) => c !== null);
      for (const e of before.values()) if (shape.holds(e.path) && !Object.hasOwn(pending, e.path)) tree.push({ path: e.path, mode: e.mode, type: 'blob', sha: null });
      if (tree.length === 0 && start !== null) return { commit: start };
      const madeTree = await github(`${base}/git/trees`, auth, { method: 'POST', json: { ...(current ? { base_tree: current.tree } : {}), tree } });
      if (madeTree.status !== 201) fail(madeTree, 'the new files');
      const commit = await github(`${base}/git/commits`, auth, { method: 'POST', json: { message, tree: str(obj(madeTree.json())['sha']), parents: start === null ? [] : [start] } });
      if (commit.status !== 201) fail(commit, 'the commit');
      const sha = str(obj(commit.json())['sha']) ?? fail(commit, 'the commit');
      const ref = `${base}/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`;
      const moved =
        start === null
          ? await github(`${base}/git/refs`, auth, { method: 'POST', json: { ref: `refs/heads/${branch}`, sha } })
          : await github(ref, auth, { method: 'PATCH', json: { sha, force: false } });
      if (moved.status === 422) return { moved: true };
      if (moved.status !== 200 && moved.status !== 201) fail(moved, `the branch ${branch}`);
      return { commit: sha };
    },

    async report(credential: string, repository: string, commit: string, outcome: { state: 'success' | 'failure'; description: string; url: string | null }): Promise<void> {
      const auth = await tokenFor(credential, repository);
      if (auth === null || !SHA.test(commit)) return;
      const answer = await github(`${split(repository).path}/statuses/${commit}`, auth, {
        method: 'POST',
        json: { state: outcome.state, description: [...outcome.description].slice(0, 140).join(''), context: 'Site preview', ...(outcome.url ? { target_url: outcome.url } : {}) },
      });
      if (answer.status !== 201) fail(answer, 'the commit status');
    },
  };
}

export type GitHubProvider = ReturnType<typeof githubProvider>;

export const GITHUB_WEBHOOK_PATH = '/github/events';

export function githubWebhook(deliver: (body: string, headers: Readonly<Record<string, string>>) => Promise<Response>) {
  return {
    path: GITHUB_WEBHOOK_PATH,
    method: 'POST' as const,
    async fetch(request: Request): Promise<Response> {
      const event = request.headers.get('x-github-event');
      const signature = request.headers.get('x-hub-signature-256');
      const body = await request.text();
      if (event !== 'push') return new Response(null, { status: 204 });
      if (signature === null) return new Response(null, { status: 401 });
      return deliver(body, { 'x-hub-signature-256': signature, 'x-github-event': event });
    },
  };
}
