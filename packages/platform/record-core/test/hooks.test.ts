// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hooksOf, registerKindHooks, type KindHooks, type RecordMerge, type TimelineEntry, type TimelineSubject } from '../src/index.ts';

type LoggedAs = NonNullable<KindHooks['loggedAs']>;
type Sees = NonNullable<KindHooks['sees']>;
type Context = Parameters<LoggedAs>[0];
type Place = Parameters<LoggedAs>[1];

const CONTEXT = {} as Context;
const PLACE: Place = { subAccountId: randomUUID(), accountId: randomUUID() };
const MERGE: RecordMerge = { kind: 'contact', keptId: randomUUID(), mergedId: randomUUID() };

const freshKind = (what: string): string => `${what}-${randomUUID().slice(0, 8)}`;

const marking =
  (mark: string): LoggedAs =>
  (_context, _place, snapshot, hidden) => {
    const words = (snapshot as { words: string }).words;
    return Promise.resolve({ words: `${words} > ${mark}(${[...hidden].sort().join(',')})` });
  };

async function shown(kind: string, hidden: readonly string[] = ['email']): Promise<string> {
  const as = hooksOf(kind)?.loggedAs;
  if (as === undefined) return 'no loggedAs';
  return ((await as(CONTEXT, PLACE, { words: 'line' }, new Set(hidden))) as { words: string }).words;
}

const seesAll: Sees = (_context, _place, records) => Promise.resolve(new Set(records.map((r) => r.id)));
const seesNone: Sees = () => Promise.resolve(new Set<string>());

describe("two modules' loggedAs on one kind", () => {
  it("both apply, in the order the modules registered, each given the reader's hidden fields and taking what the one before it left", async () => {
    const kind = freshKind('message');
    registerKindHooks(kind, { loggedAs: marking('email') }, 'email');
    registerKindHooks(kind, { loggedAs: marking('conversations') }, 'conversations');
    const other = freshKind('message');
    registerKindHooks(other, { loggedAs: marking('conversations') }, 'conversations');
    registerKindHooks(other, { loggedAs: marking('email') }, 'email');
    expect({ kind: await shown(kind, ['phone', 'email']), other: await shown(other) }).toEqual({
      kind: 'line > email(email,phone) > conversations(email,phone)',
      other: 'line > conversations(email) > email(email)',
    });
  });

  it("stand beside another module's hooks of other names: a query one module gives the kind is still its own", async () => {
    const kind = freshKind('message');
    const where = () => 'm.mailbox_id IS NULL';
    const query: NonNullable<KindHooks['query']> = () => Promise.resolve({ where });
    registerKindHooks(kind, { query }, 'email');
    registerKindHooks(kind, { loggedAs: marking('conversations') }, 'conversations');
    const hooks = hooksOf(kind);
    expect({ query: hooks?.query === query, words: await shown(kind) }).toEqual({ query: true, words: 'line > conversations(email)' });
  });
});

describe('a module registering a kind again', () => {
  it("replaces only its own hooks: the other module's loggedAs still runs, after it as before, and a hook the module no longer gives is gone", async () => {
    const kind = freshKind('message');
    const ran: string[] = [];
    registerKindHooks(
      kind,
      {
        loggedAs: marking('email, first'),
        merged: () => {
          ran.push('email, first');
          return Promise.resolve();
        },
      },
      'email',
    );
    registerKindHooks(kind, { loggedAs: marking('conversations') }, 'conversations');
    registerKindHooks(kind, { loggedAs: marking('email, again') }, 'email');
    await hooksOf(kind)?.merged?.(CONTEXT, PLACE, MERGE);
    expect({ words: await shown(kind), merged: hooksOf(kind)?.merged === undefined ? 'none' : 'some', ran }).toEqual({
      words: 'line > email, again(email) > conversations(email)',
      merged: 'none',
      ran: [],
    });
  });

  it('may give again a hook only one module may give: its own replaced, nothing refused', () => {
    const kind = freshKind('ticket');
    registerKindHooks(kind, { sees: seesAll }, 'conversations');
    expect(() => registerKindHooks(kind, { sees: seesNone }, 'conversations')).not.toThrow();
    expect(hooksOf(kind)?.sees).toBe(seesNone);
  });
});

describe('a second module giving `sees` for a kind', () => {
  it("is refused as it registers, the refusal naming the kind, the hook and both modules; the first module's hooks stand, and the refused registration left nothing behind", async () => {
    const kind = freshKind('ticket');
    const first = marking('conversations');
    registerKindHooks(kind, { sees: seesAll, loggedAs: first }, 'conversations');
    let refusal = 'no refusal';
    try {
      registerKindHooks(kind, { sees: seesNone, loggedAs: marking('helpdesk') }, 'helpdesk');
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    const standing = { sees: hooksOf(kind)?.sees === seesAll, loggedAs: hooksOf(kind)?.loggedAs === first, words: await shown(kind) };
    registerKindHooks(kind, { loggedAs: marking('helpdesk') }, 'helpdesk');
    expect(
      {
        named: { kind: refusal.includes(kind), hook: refusal.includes("'sees'"), conversations: refusal.includes('conversations'), helpdesk: refusal.includes('helpdesk') },
        standing,
        after: { sees: hooksOf(kind)?.sees === seesAll, words: await shown(kind) },
      },
      refusal,
    ).toEqual({
      named: { kind: true, hook: true, conversations: true, helpdesk: true },
      standing: { sees: true, loggedAs: true, words: 'line > conversations(email)' },
      after: { sees: true, words: 'line > conversations(email) > helpdesk(email)' },
    });
  });

  it('is refused for accountLoggedAs and followOnsOf too, which no rule composes yet: each refusal names its hook and both modules, the first standing', () => {
    const accountLoggedAs: NonNullable<KindHooks['accountLoggedAs']> = (_context, snapshot) => Promise.resolve(snapshot);
    const followOnsOf: NonNullable<KindHooks['followOnsOf']> = () => Promise.resolve(new Set<string>());
    const refusals: Record<string, string> = {};
    const standing: Record<string, boolean> = {};
    for (const [hook, given, first] of [
      ['accountLoggedAs', { accountLoggedAs }, accountLoggedAs],
      ['followOnsOf', { followOnsOf }, followOnsOf],
    ] as const) {
      const kind = freshKind('clients-export');
      registerKindHooks(kind, given, 'account');
      try {
        registerKindHooks(kind, { ...given }, 'reporting');
        refusals[hook] = 'no refusal';
      } catch (error) {
        const words = error instanceof Error ? error.message : String(error);
        refusals[hook] = [`'${hook}'`, 'account', 'reporting', kind].every((part) => words.includes(part)) ? 'names the hook, both modules and the kind' : words;
      }
      standing[hook] = hooksOf(kind)?.[hook] === first;
    }
    expect({ refusals, standing }).toEqual({
      refusals: { accountLoggedAs: 'names the hook, both modules and the kind', followOnsOf: 'names the hook, both modules and the kind' },
      standing: { accountLoggedAs: true, followOnsOf: true },
    });
  });
});

describe('the hooks that act and the hooks that add, from two modules', () => {
  it("merged runs each module's in order; timeline answers both modules' entries; mergeCheck adds up their moves and keeps both blockers", async () => {
    const kind = freshKind('conversation');
    const ran: string[] = [];
    const entry = (id: string): TimelineEntry => ({ id, type: 'message', at: '2026-11-22T10:00:00.000Z', refId: null, field: null, summary: id });
    const hooks = (name: string, moves: number, blocker: string | null): KindHooks => ({
      merged: (_context, _place, merge) => {
        ran.push(`${name} ${merge.kind}`);
        return Promise.resolve();
      },
      timeline: () => Promise.resolve([entry(`${name} entry`)]),
      mergeCheck: () => Promise.resolve({ moves: { conversations: moves }, blockers: blocker === null ? [] : [blocker] }),
    });
    registerKindHooks(kind, hooks('conversations', 2, 'an open call'), 'conversations');
    registerKindHooks(kind, hooks('email', 3, 'a queued email'), 'email');
    const composed = hooksOf(kind);
    await composed?.merged?.(CONTEXT, PLACE, MERGE);
    const subject = { record: { id: MERGE.keptId } } as TimelineSubject;
    expect({
      ran,
      timeline: (await composed?.timeline?.(CONTEXT, PLACE, subject))?.map((e) => e.id),
      check: await composed?.mergeCheck?.(CONTEXT, PLACE, MERGE),
    }).toEqual({
      ran: ['conversations contact', 'email contact'],
      timeline: ['conversations entry', 'email entry'],
      check: { moves: { conversations: 5 }, blockers: ['an open call', 'a queued email'] },
    });
  });
});
