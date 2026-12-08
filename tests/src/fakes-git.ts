// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { WebhookSender } from './fakes-channels.ts';

export const GIT_PROVIDER = 'git';

export const EXAMPLE_GIT_CODE = 'git-code';

interface Branch {
  commit: string;
  files: Record<string, string>;
}

export interface FakeCommit {
  commit: string;
  parent: string | null;
  message: string;
  files: Record<string, string>;
  by: 'us' | 'them';
}

export interface FakeStatus {
  commit: string;
  state: 'success' | 'failure';
  description: string;
  url: string | null;
}

interface Repository {
  private: boolean;
  exists: boolean;
  branches: Map<string, Branch>;
  log: FakeCommit[];
  statuses: FakeStatus[];
  tokens: string[];
}

interface Shape {
  holds(path: string): boolean;
  bytes(path: string): boolean;
}

export interface FakeGitProvider {
  exchange(code: string, repository: string): Promise<{ token: string } | null>;
  create(code: string, repository: string): Promise<{ token: string } | { refused: string } | null>;
  read(token: string, repository: string, ref: string, shape?: Shape): Promise<{ commit: string | null; files: Record<string, string> } | { revoked: true }>;
  write(token: string, repository: string, branch: string, files: Readonly<Record<string, string>>, message: string, parent: string | null, shape?: Shape): Promise<{ commit: string } | { moved: true } | { revoked: true }>;
  report(token: string, repository: string, commit: string, outcome: { state: 'success' | 'failure'; description: string; url: string | null }): Promise<void>;
  revoke(token: string): Promise<void>;
  approvalUrl(state: string, redirectUri: string, repository: string): string;
  signingSecret: string;
}

export interface FakeGit {
  repository(name: string, options?: { private?: boolean }): { repository: string; code: string };
  files(repository: string, branch: string): Record<string, string>;
  push(repository: string, branch: string, files: Record<string, string | null>, message?: string): Promise<{ commit: string; status: number }>;
  pushQuietly(repository: string, branch: string, files: Record<string, string | null>, message?: string): { commit: string };
  commits(repository: string, branch: string): FakeCommit[];
  statuses(repository: string): FakeStatus[];
  credentials(repository: string): string[];
  provider: FakeGitProvider;
  reset(): void;
}

export function createFakeGit(sender: () => WebhookSender | null): FakeGit {
  const signingSecret = randomBytes(16).toString('hex');
  const repositories = new Map<string, Repository>();
  const codes = new Map<string, string>();
  const tokens = new Map<string, string>();
  let commits = 0;

  const repo = (name: string): Repository => {
    let found = repositories.get(name);
    if (!found) {
      found = { private: false, exists: false, branches: new Map(), log: [], statuses: [], tokens: [] };
      repositories.set(name, found);
    }
    return found;
  };
  const commitOf = (files: Record<string, string>, message: string) =>
    createHash('sha1')
      .update(`${++commits}\n${message}\n${JSON.stringify(files)}`)
      .digest('hex');
  const reaches = (token: string, repository: string) => tokens.get(token) === repository;
  const commitTo = (repository: string, branch: string, files: Record<string, string>, message: string, by: 'us' | 'them'): string => {
    const r = repo(repository);
    r.exists = true;
    const parent = r.branches.get(branch)?.commit ?? null;
    const commit = commitOf(files, message);
    r.branches.set(branch, { commit, files: { ...files } });
    r.log.push({ commit, parent, message, files: { ...files }, by });
    return commit;
  };
  const pushed = (repository: string, branch: string, changes: Record<string, string | null>) => {
    const files = { ...(repo(repository).branches.get(branch)?.files ?? {}) };
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) delete files[path];
      else files[path] = content;
    }
    return files;
  };

  const provider: FakeGitProvider = {
    signingSecret,
    approvalUrl(state, redirectUri, repository) {
      repo(repository);
      const code = `git-${randomBytes(8).toString('hex')}`;
      codes.set(code, repository);
      return `${redirectUri}?${new URLSearchParams({ code, state }).toString()}`;
    },
    exchange(code, repository) {
      const named = code === EXAMPLE_GIT_CODE ? repository : codes.get(code);
      if (named === undefined || named !== repository) return Promise.resolve(null);
      if (code !== EXAMPLE_GIT_CODE) codes.delete(code);
      const token = `ghs_${randomBytes(18).toString('hex')}`;
      tokens.set(token, repository);
      repo(repository).tokens.push(token);
      return Promise.resolve({ token });
    },
    create(code, repository) {
      const named = code === EXAMPLE_GIT_CODE ? repository : codes.get(code);
      if (named === undefined || named !== repository) return Promise.resolve(null);
      if (repo(repository).exists) return Promise.resolve({ refused: `${repository} already exists. Link it instead of making it.` });
      repo(repository).exists = true;
      return provider.exchange(code, repository);
    },
    read(token, repository, ref, shape) {
      if (!reaches(token, repository)) return Promise.resolve({ revoked: true as const });
      const r = repo(repository);
      const found = r.branches.get(ref) ?? r.log.find((c) => c.commit === ref);
      if (!found) return Promise.resolve({ commit: null, files: {} });
      return Promise.resolve({ commit: found.commit, files: Object.fromEntries(Object.entries(found.files).filter(([path]) => shape?.holds(path) ?? true)) });
    },
    write(token, repository, branch, files, message, parent, shape) {
      if (!reaches(token, repository)) return Promise.resolve({ revoked: true as const });
      const head = repo(repository).branches.get(branch);
      if (shape === undefined) return Promise.resolve({ commit: commitTo(repository, branch, { ...files }, message, 'them') });
      if ((head?.commit ?? null) !== parent) return Promise.resolve({ moved: true as const });
      const next = { ...Object.fromEntries(Object.entries(head?.files ?? {}).filter(([path]) => !shape.holds(path))), ...files };
      if (head && JSON.stringify(Object.entries(next).sort()) === JSON.stringify(Object.entries(head.files).sort())) return Promise.resolve({ commit: head.commit });
      return Promise.resolve({ commit: commitTo(repository, branch, next, message, 'us') });
    },
    report(token, repository, commit, outcome) {
      if (reaches(token, repository)) repo(repository).statuses.push({ commit, ...outcome });
      return Promise.resolve();
    },
    revoke(token) {
      tokens.delete(token);
      return Promise.resolve();
    },
  };

  return {
    provider,
    repository(name, options = {}) {
      repo(name).private = options.private === true;
      repo(name).exists = true;
      const code = `git-${randomBytes(8).toString('hex')}`;
      codes.set(code, name);
      return { repository: name, code };
    },
    files(repository, branch) {
      return { ...(repositories.get(repository)?.branches.get(branch)?.files ?? {}) };
    },
    async push(repository, branch, changes, message = 'A change pushed to the repository') {
      const send = sender();
      if (!send) throw new Error('the harness delivers no git pushes: boot binds the fakes to the API');
      const before = repo(repository).branches.get(branch);
      const commit = commitTo(repository, branch, pushed(repository, branch, changes), message, 'them');
      const body = JSON.stringify({ ref: `refs/heads/${branch}`, before: before?.commit ?? null, after: commit, repository: { full_name: repository }, head_commit: { id: commit, message } });
      const signature = `sha256=${createHmac('sha256', signingSecret).update(body).digest('hex')}`;
      const { status } = await send(GIT_PROVIDER, () => ({
        body,
        headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-github-delivery': randomBytes(16).toString('hex'), 'x-hub-signature-256': signature },
      }));
      return { commit, status };
    },
    pushQuietly(repository, branch, changes, message = 'A change pushed to the repository') {
      return { commit: commitTo(repository, branch, pushed(repository, branch, changes), message, 'them') };
    },
    commits(repository, branch) {
      const r = repositories.get(repository);
      const out: FakeCommit[] = [];
      let at = r?.branches.get(branch)?.commit ?? null;
      while (at !== null && r) {
        const found = r.log.find((c) => c.commit === at);
        if (!found) break;
        out.unshift({ ...found, files: { ...found.files } });
        at = found.parent;
      }
      return out;
    },
    statuses(repository) {
      return [...(repositories.get(repository)?.statuses ?? [])];
    },
    credentials(repository) {
      return [...(repositories.get(repository)?.tokens ?? [])];
    },
    reset() {
      repositories.clear();
      codes.clear();
      tokens.clear();
    },
  };
}
