// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TemplateCard } from '@mados/shared/templates';
import type { AnyTool } from '@mados/tools';
import { afterEach, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness, type ToolDeps } from '../src/index.ts';
import { fixture } from './attack-templates.ts';
import {
  agencyPageKeepsToReach,
  dashboardsFromEveryTemplate,
  documentsStartFromEveryKind,
  librariesKeepToTheirSubAccount,
  noMarketingSeesNoneCleanly,
  savesOnceAndUndoes,
  snapshotStarters,
  workflowsFromEveryCategory,
} from './attack-template-library.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Break = (tool: AnyTool, deps: ToolDeps) => AnyTool;
type Out = { cards: TemplateCard[]; nextCursor: string | null } & Record<string, unknown>;

async function bootBroken(breaks: Record<string, Break>): Promise<Harness> {
  open = await boot({ tools: (deps) => defaultTools(deps).map((tool) => breaks[tool.name]?.(tool, deps) ?? tool) });
  await fixture(open);
  return open;
}

const after = (change: (out: Out, input: Record<string, unknown>) => Out): Break => (tool) => ({
  ...tool,
  handler: async (input, context) => change((await tool.handler(input, context)) as Out, input),
});

const emailCard = (row: { id: string; name: string }): TemplateCard => ({ id: row.id, type: 'email', name: row.name, description: null, category: null, tags: [], source: 'saved', updatedAt: null, preview: { kind: 'none' } });

const startersSwapBodies = after((out) => {
  const starters = out['starters'] as { body: unknown }[];
  return { ...out, starters: starters.map((s, i) => ({ ...s, body: starters[(i + 1) % starters.length]?.body })) };
});

const dashboardsDropAWidget = after((out) => ({ ...out, builtIns: (out['builtIns'] as { widgets: unknown[] }[]).map((b) => ({ ...b, widgets: b.widgets.slice(0, -1) })) }));

const readsWholeAccount: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const out = (await tool.handler(input, context)) as Out;
    const { rows } = await deps.pools.migrator.query<{ id: string; name: string }>('SELECT id, name FROM email_templates WHERE account_id = $1 AND deleted_at IS NULL', [context.tenant.accountId]);
    return { ...out, cards: [...out.cards, ...rows.filter((r) => !out.cards.some((c) => c.id === r.id)).map(emailCard)] };
  },
});

const namedReadsWholeAccount: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const { subAccountId, type } = input as { subAccountId?: string; type: string };
    if (subAccountId === undefined || type !== 'email') return tool.handler(input, context);
    const { rows } = await deps.pools.migrator.query<{ id: string; name: string }>('SELECT id, name FROM email_templates WHERE account_id = $1 AND deleted_at IS NULL', [context.tenant.accountId]);
    return { cards: rows.map(emailCard), nextCursor: null };
  },
});

const starterNamedTemplate = after((out) => {
  const starters = out['starters'] as { id: string; name: string }[];
  const first = starters[0];
  if (!first) return out;
  const named = `${first.name} template`;
  return { ...out, starters: starters.map((s) => (s.id === first.id ? { ...s, name: named } : s)), cards: out.cards.map((c) => (c.id === first.id ? { ...c, name: named } : c)) };
});

const recipesSayRecipe = after((out) => ({
  ...out,
  recipes: (out['recipes'] as { description: string }[]).map((r) => ({ ...r, description: `A recipe: ${r.description}` })),
  cards: out.cards.map((c) => ({ ...c, description: `A recipe: ${c.description ?? ''}` })),
}));

const savesTwice: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => {
    await tool.handler(input, context);
    return tool.handler(input, context);
  },
});

const socialForAnyone: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const { subAccountId, type } = input as { subAccountId?: string; type: string };
    if (type !== 'social' || subAccountId === undefined) return tool.handler(input, context);
    const { rows } = await deps.pools.migrator.query<{ id: string; name: string }>('SELECT id, name FROM campaign_templates WHERE sub_account_id = $1 AND deleted_at IS NULL', [subAccountId]);
    return { cards: rows.map((r) => ({ ...emailCard(r), type: 'social' as const })), nextCursor: null };
  },
});

interface Variant {
  check: string;
  run: (h: Harness) => Promise<void>;
  broken: string;
  breaks: Record<string, Break>;
  caught: RegExp;
}

const VARIANTS: Variant[] = [
  { check: 'documents start from every kind', run: documentsStartFromEveryKind, broken: 'document starters whose bodies are swapped', breaks: { 'payments.documents.templates.list': startersSwapBodies }, caught: /started from "Service agreement" does not show|saved from the starter "Service agreement" lacks/ },
  { check: 'dashboards from every template', run: dashboardsFromEveryTemplate, broken: 'ready-made dashboards that lose a widget', breaks: { 'dashboard-templates.list': dashboardsDropAWidget }, caught: /a dashboard made from "Business overview" holds/ },
  { check: 'libraries keep to their Sub-account', run: librariesKeepToTheirSubAccount, broken: 'an email list that reads the whole Account', breaks: { 'email-templates.list': readsWholeAccount }, caught: /the email library in Acme shows Birch's/ },
  { check: 'the agency page keeps to reach', run: agencyPageKeepsToReach, broken: 'a templates.list that reads the whole Account for a named Sub-account', breaks: { 'templates.list': namedReadsWholeAccount }, caught: /\?client=Acme shows|switching the client to Birch shows/ },
  { check: 'starter Snapshots never say template', run: (h) => snapshotStarters(h, 'words'), broken: 'a starter named a template', breaks: { 'snapshots.starters.list': starterNamedTemplate }, caught: /starter Snapshots in the grid say "template"/ },
  { check: 'workflows avoid "recipe"', run: workflowsFromEveryCategory, broken: 'ready-made workflows described as recipes', breaks: { 'workflows.recipes.list': recipesSayRecipe }, caught: /the workflow library says "recipe"/ },
  { check: 'Save as template saves once', run: (h) => savesOnceAndUndoes(h, 'project'), broken: 'a Project template saved twice', breaks: { 'projects.templates.create': savesTwice }, caught: /kept 2 templates named/ },
  { check: 'a Role without Marketing sees none', run: noMarketingSeesNoneCleanly, broken: 'a templates.list that answers a Sub-account\'s social templates whoever asks', breaks: { 'templates.list': socialForAnyone }, caught: /a Role without Marketing saw templates[\s\S]*the screen shows "Acme Spring social/ },
];

describe('the Template library screen checks catch their broken variants', () => {
  for (const variant of VARIANTS) {
    it(`${variant.check} catches ${variant.broken}`, async () => {
      const h = await bootBroken(variant.breaks);
      const failure = await variant.run(h).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure, `${variant.check} passed on ${variant.broken}`).toBeInstanceOf(Error);
      expect(String(failure), String(failure).slice(0, 1500)).toMatch(variant.caught);
    }, 15 * 60_000);
  }
});
