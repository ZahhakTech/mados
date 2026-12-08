// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness, type ToolDeps } from '../src/index.ts';
import { fixture, onlyStaffWithTheRightSave, savedByReadsRight, screensOfferItToStaffAlone, startsWithNothingLost, templatesKeepToTheirPlace } from './attack-save-template.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Break = (tool: AnyTool, deps: ToolDeps) => AnyTool;
type Out = Record<string, unknown>;

async function bootBroken(breaks: Record<string, Break>): Promise<Harness> {
  open = await boot({ tools: (deps) => defaultTools(deps).map((tool) => breaks[tool.name]?.(tool, deps) ?? tool) });
  await fixture(open);
  return open;
}

const after = (change: (out: Out, input: Out, context: Parameters<AnyTool['handler']>[1], deps: ToolDeps) => Promise<Out> | Out): Break => (tool, deps) => ({
  ...tool,
  handler: async (input, context) => change(await tool.handler(input, context), input, context, deps),
});

const savesWithSitesView: Break = (tool) => ({ ...tool, permission: { module: 'sites', action: 'view' } });

const everyoneMaySave = after((out, input) => {
  const asked = (input['tools'] as string[] | undefined) ?? [];
  const may = out['may'] as string[];
  return asked.includes('shared-items.create') && !may.includes('shared-items.create') ? { ...out, may: [...may, 'shared-items.create'] } : out;
});

const listsEveryAccount = after(async (out, _input, _context, deps) => {
  const { rows } = await deps.pools.migrator.query<{ object_id: string; name: string; kind: string }>(
    "SELECT c.object_id, i.name, i.kind FROM shared_item_copies c JOIN shared_items i ON i.account_id = c.account_id AND i.id = c.item_id WHERE i.kind IN ('site', 'form') AND c.state <> 'unlinked'",
  );
  const cards = (out['cards'] as Out[]) ?? [];
  const more = rows.filter((r) => !cards.some((c) => c['id'] === r.object_id)).flatMap((r) =>
    ['funnel', 'quiz', 'form', 'survey'].map((type) => ({ id: r.object_id, type, name: r.name, description: null, category: null, tags: [], source: 'shared-item', updatedAt: null, preview: { kind: 'none' }, saved: null })),
  );
  return { ...out, cards: [...cards, ...more] };
});

const everyObjectACopy: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => {
    const asked = input as { objectIds?: string[]; definitions?: boolean };
    if (asked.objectIds === undefined) return tool.handler(input, context);
    const real = (await tool.handler(input, context)) as { copies: { objectId: string }[] };
    const cards = (await tool.handler({ kinds: ['site'] }, context)) as { copies: { objectId: string }[] };
    const first = cards.copies[0];
    if (!first) return real;
    const card = ((await tool.handler({ objectIds: [first.objectId], definitions: asked.definitions === true }, context)) as { copies: Record<string, unknown>[] }).copies[0];
    if (!card) return real;
    const forged = asked.objectIds.filter((id) => !real.copies.some((c) => c.objectId === id)).map((id) => ({ ...card, objectId: id }));
    return { copies: [...real.copies, ...forged] };
  },
});

const savedFromHere = after(async (out, _input, context, deps) => {
  const { rows } = await deps.pools.migrator.query<{ name: string }>('SELECT name FROM sub_accounts WHERE id = $1', [context.tenant.subAccountId]);
  const here = rows[0]?.name ?? null;
  return { ...out, copies: (out['copies'] as Out[]).map((c) => (c['saved'] ? { ...c, saved: { ...(c['saved'] as Out), subAccountName: here } } : c)) };
});

const startLosesDesign = after(async (out, input, context) => {
  const start = input['start'] as { kind?: string } | undefined;
  const db = (context as { db: ClientBase | null }).db;
  if (!db) throw new Error('no database');
  if (start?.kind === 'shared-item' && typeof out['formId'] === 'string') await db.query(`UPDATE sites_forms SET draft = draft - 'design' - 'submitText' WHERE id = $1`, [out['formId']]);
  return out;
});

const cardsLoseSaved = after((out) => ({ ...out, cards: (out['cards'] as Out[]).map((c) => ({ ...c, saved: null })) }));

interface Variant {
  check: string;
  run: (h: Harness) => Promise<void>;
  broken: string;
  breaks: Record<string, Break>;
  caught: RegExp;
}

const VARIANTS: Variant[] = [
  { check: 'only staff with the right save', run: onlyStaffWithTheRightSave, broken: 'saving that asks only for Sites view', breaks: { 'shared-items.create': savesWithSitesView }, caught: /a Role with every Sites right but no Shared items saved a template/ },
  { check: 'only staff with the right save', run: onlyStaffWithTheRightSave, broken: 'a session.get that tells everyone they may save', breaks: { 'session.get': everyoneMaySave }, caught: /session\.get tells a Role with every Sites right but no Shared items it may/ },
  { check: 'templates keep to their place', run: templatesKeepToTheirPlace, broken: "a templates list that answers every Account's copies", breaks: { 'sites.templates.list': listsEveryAccount }, caught: /Cedar sites\.templates\.list funnel lists|Birch sites\.templates\.list funnel lists "Kestrel/ },
  { check: 'templates keep to their place', run: templatesKeepToTheirPlace, broken: 'a copies list that calls every object a copy', breaks: { 'shared-items.copies.list': everyObjectACopy }, caught: /Birch starting from its own funnel that is no copy was taken/ },
  { check: '"Saved by ... from ..." reads right', run: (h) => savedByReadsRight(h, 'staff'), broken: 'copies saved from the Sub-account reading them', breaks: { 'shared-items.copies.list': savedFromHere }, caught: /Birch: sites\.templates\.list says saved .*"from":"Birch"/ },
  { check: 'starts with nothing lost', run: startsWithNothingLost, broken: 'a start from a shared form that loses its design and button words', breaks: { 'sites.projects.create': startLosesDesign }, caught: /lost its submitText|lost its design/ },
  { check: 'the screens offer it to staff alone', run: screensOfferItToStaffAlone, broken: 'a session.get that tells everyone they may save', breaks: { 'session.get': everyoneMaySave }, caught: /a Role without Shared items is offered Save as template/ },
  { check: 'the screens offer it to staff alone', run: screensOfferItToStaffAlone, broken: 'cards that never say who saved them', breaks: { 'sites.templates.list': cardsLoseSaved }, caught: /Cedar's card says "", not "Saved by Owner of Harbor from Acme"/ },
];

describe('the Save as template checks catch their broken variants', () => {
  for (const variant of VARIANTS) {
    it(`${variant.check} catches ${variant.broken}`, async () => {
      const h = await bootBroken(variant.breaks);
      const failure = await variant.run(h).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure, `${variant.check} passed on ${variant.broken}`).toBeInstanceOf(Error);
      expect(String(failure), String(failure).slice(0, 2000)).toMatch(variant.caught);
    }, 15 * 60_000);
  }
});
