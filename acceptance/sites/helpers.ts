// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Contract, In, Out } from '../contracts/shared.ts';
import * as S from '../contracts/sites.ts';
import { call, done, forbidden, rest, shaped } from '../_support/crm.ts';
import { heading, project, publish, section, text, web, USER, type Live, type Project } from '../_support/sites.ts';

export * from '../_support/sites.ts';
export {
  approvalOf, approve, call, done, entries, forbidden, fresh, lastEntry, loggedBy, mentions, poll, refused, rest, sameRefusal, shaped, userId, withRole,
} from '../_support/crm.ts';

export const forbiddenEach = (expect: Expect, outcome: Parameters<typeof forbidden>[1], what: string): void => forbidden(expect, outcome, what);

export async function doneWith<K extends Contract>(expect: Expect, d: Driver, tool: K, input: In<K>, what: string, options: Parameters<Driver['call']>[2]): Promise<Out<K>> {
  return shaped(expect, tool, await call(d, tool, input, options), what);
}

export async function acmeNews(h: Parameters<typeof rest>[0], expect: Expect): Promise<Project & { live: Live }> {
  return publish(h, expect, await project(h, expect, 'blog', 'Acme news'));
}

export async function post(h: Parameters<typeof rest>[0], expect: Expect, blog: Project, title: string, extra: Partial<In<typeof S.PostCreate>> = {}, who = USER) {
  return done(expect, rest(h, who), S.PostCreate, { projectId: blog.id, title, document: web([section(heading(title), text('Brush your boots and keep them dry.'))]), categories: ['tips'], ...extra }, `writing '${title}'`);
}

