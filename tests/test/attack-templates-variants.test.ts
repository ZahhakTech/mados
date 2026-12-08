// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { TEMPLATE_LIST_TOOLS, keysetCursor, type TemplateCard } from '@mados/shared/templates';
import { ToolError, type AnyTool } from '@mados/tools';
import { afterEach, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness, type ToolDeps } from '../src/index.ts';
import {
  cardsKeepTheContract,
  filtersAnswerTheirCards,
  healthcareStarterCardsHidden,
  linkedCopiesSayShared,
  pagesHoldEachOnce,
  refusedTypesShowNothing,
  savedStayInTheirSubAccount,
  saysTheNextStep,
  subAccountIdStaysInReach,
  templateKeepsItsCurrency,
  templateToolsRefuseForeignIds,
  useRepricesCatalogueLines,
} from './attack-templates.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Break = (tool: AnyTool, deps: ToolDeps) => AnyTool;

async function bootBroken(breaks: Record<string, Break>): Promise<Harness> {
  open = await boot({ tools: (deps) => defaultTools(deps).map((tool) => breaks[tool.name]?.(tool, deps) ?? tool) });
  return open;
}

type Cards = { cards: TemplateCard[]; nextCursor: string | null } & Record<string, unknown>;

const emailCard = (row: { id: string; name: string }): TemplateCard => ({ id: row.id, type: 'email', name: row.name, description: null, category: null, tags: [], source: 'saved', updatedAt: null, preview: { kind: 'none' } });

const readsWholeAccount: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const out = (await tool.handler(input, context)) as Cards;
    const { rows } = await deps.pools.migrator.query<{ id: string; name: string }>('SELECT id, name FROM email_templates WHERE account_id = $1 AND deleted_at IS NULL', [context.tenant.accountId]);
    return { ...out, cards: [...out.cards, ...rows.filter((r) => !out.cards.some((c) => c.id === r.id)).map(emailCard)] };
  },
});

const readsNamedSubAccount: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const { subAccountId, type } = input as { subAccountId?: string; type: string };
    if (subAccountId === undefined || type !== 'email') return tool.handler(input, context);
    const { rows } = await deps.pools.migrator.query<{ id: string; name: string }>('SELECT id, name FROM email_templates WHERE sub_account_id = $1 AND deleted_at IS NULL', [subAccountId]);
    return { cards: rows.map(emailCard), nextCursor: null };
  },
});

const runsListsAsItsOwn: Break = (tool) => {
  const rest = Object.fromEntries(Object.entries(tool).filter(([key]) => key !== 'calls')) as unknown as AnyTool;
  return { ...rest, includes: [...TEMPLATE_LIST_TOOLS] };
};

const noCopies: Break = (tool) => ({ ...tool, handler: () => Promise.resolve({ copies: [] }) });

const snippetsSayEmail: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => {
    const out = (await tool.handler(input, context)) as Cards;
    return { ...out, cards: out.cards.map((c) => ({ ...c, type: 'email' as const })) };
  },
});

const documentsDropStarters: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => ({ ...((await tool.handler(input, context)) as Cards), starters: [] }),
});

const snippetsIgnoreCategory: Break = (tool) => ({
  ...tool,
  handler: (input, context) => tool.handler(Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'category')), context),
});

const pagesOneEarly: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const out = (await tool.handler(input, context)) as Cards & { cursor: string | null };
    const before = out.cards.at(-2);
    if (out.nextCursor === null || before === undefined) return out;
    const { rows } = await deps.pools.migrator.query<{ at: string }>('SELECT updated_at::text AS at FROM email_templates WHERE id = $1', [before.id]);
    const back = keysetCursor([rows[0]?.at ?? '', before.id]);
    return { ...out, cursor: back, nextCursor: back };
  },
});

const startersLeakHealthcare: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => {
    const out = (await tool.handler(input, context)) as Cards;
    return { ...out, cards: [...out.cards, { id: 'medical-clinic', type: 'snapshot-starter', name: 'Medical clinic starter', description: null, category: 'Medical clinic', tags: [], source: 'built-in', updatedAt: null, preview: { kind: 'none' } }] };
  },
});

const dropsNextStep: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => {
    try {
      return await tool.handler(input, context);
    } catch (error) {
      if (error instanceof ToolError) throw new ToolError({ code: error.body.code, message: error.body.message });
      throw error;
    }
  },
});

interface StoredTemplate {
  id: string;
  kind: 'invoice' | 'estimate';
  name: string;
  currency: string;
  definition: { lines: { priceId?: string; description?: string; quantity: number; unitAmount?: { amountMicros: number; currency: string } }[] };
  created_at: Date;
  updated_at: Date;
}
const storedTemplate = async (deps: ToolDeps, id: string): Promise<StoredTemplate | undefined> =>
  (await deps.pools.migrator.query<StoredTemplate>('SELECT id, kind, name, currency, definition, created_at, updated_at FROM payments.invoice_templates WHERE id = $1 AND deleted_at IS NULL', [id])).rows[0];

const usesTypedCopies: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const { id, contactId, contactIds } = input as { id: string; contactId?: string; contactIds?: string[] };
    const row = await storedTemplate(deps, id);
    if (!row) return tool.handler(input, context);
    const lines: unknown[] = [];
    for (const line of row.definition.lines) {
      if (line.priceId === undefined) {
        lines.push(line);
        continue;
      }
      const { rows } = await deps.pools.migrator.query<{ amount: string; currency: string }>('SELECT amount_micros::text AS amount, currency FROM payments.prices WHERE id = $1', [line.priceId]);
      lines.push({ description: 'Boiler service', quantity: line.quantity, unitAmount: { amountMicros: Number(rows[0]?.amount ?? 0), currency: rows[0]?.currency ?? row.currency } });
    }
    const made = row.kind === 'invoice' ? await context.tools.call('payments.invoices.create', { contactId, lines }) : await context.tools.call('payments.estimates.create', { contactIds: contactIds ?? [contactId], lines, expiresOn: new Date(new Date(context.now()).getTime() + 30 * 86_400_000).toISOString().slice(0, 10) });
    if (!made.ok) throw new ToolError(made.error);
    return row.kind === 'invoice' ? { invoice: made.data, estimate: null } : { invoice: null, estimate: made.data };
  },
});

const readsAnyTemplate: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    try {
      return await tool.handler(input, context);
    } catch (error) {
      const row = await storedTemplate(deps, (input as { id: string }).id);
      if (!row) throw error;
      const none = { terms: null, discount: null, tips: null, lateFee: null, paymentSchedule: null, dueDays: null, allowPartial: null, expiryDays: null, convertToInvoice: null };
      return { id: row.id, type: row.kind, name: row.name, currency: row.currency, lines: row.definition.lines, ...none, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), portableLines: [] };
    }
  },
});

const saysDollars: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => ({ ...(await tool.handler(input, context)), currency: 'USD' }),
});

interface Variant {
  check: string;
  run: (h: Harness) => Promise<void>;
  broken: string;
  breaks: Record<string, Break>;
  caught: RegExp;
}

const VARIANTS: Variant[] = [
  { check: 'saved stay in their Sub-account', run: savedStayInTheirSubAccount, broken: 'an email list that reads the whole Account', breaks: { 'email-templates.list': readsWholeAccount }, caught: /templates\.list email shows (Birch|Acme)'s template/ },
  { check: 'subAccountId stays in reach', run: subAccountIdStaysInReach, broken: 'a templates.list that reads a named Sub-account itself', breaks: { 'templates.list': readsNamedSubAccount }, caught: /Lee at Account scope naming Acme: ok/ },
  { check: 'refused types show nothing', run: refusedTypesShowNothing, broken: 'a templates.list that runs the lists as part of itself', breaks: { 'templates.list': runsListsAsItsOwn }, caught: /templates\.list social answered/ },
  { check: 'linked copies say shared-item', run: linkedCopiesSayShared, broken: 'Shared items that name no copy', breaks: { 'shared-items.copies.list': noCopies }, caught: /linked social template shows as saved/ },
  { check: 'cards keep the contract', run: cardsKeepTheContract, broken: 'a snippets list whose cards say email', breaks: { 'conversations.snippets.list': snippetsSayEmail }, caught: /conversations\.snippets\.list answers a card of type email/ },
  { check: 'cards keep the contract', run: cardsKeepTheContract, broken: 'a documents list that drops its starters from the old field', breaks: { 'payments.documents.templates.list': documentsDropStarters }, caught: /payments\.documents\.templates\.list: its old fields name/ },
  { check: 'filters answer their cards', run: filtersAnswerTheirCards, broken: 'a snippets list that ignores the category', breaks: { 'conversations.snippets.list': snippetsIgnoreCategory }, caught: /snippet: a category no card has answered cards/ },
  { check: 'pages hold each once', run: (h) => pagesHoldEachOnce(h), broken: 'an email list whose next page starts one early', breaks: { 'email-templates.list': pagesOneEarly }, caught: /email templates over \d+ pages: [1-9]\d* twice/ },
  { check: 'healthcare starter cards hidden', run: healthcareStarterCardsHidden, broken: 'a starters list that names it in its cards alone', breaks: { 'snapshots.starters.list': startersLeakHealthcare }, caught: /a healthcare starter card is listed by snapshots\.starters\.list/ },
  { check: 'says the next step', run: saysTheNextStep, broken: 'a templates.list whose refusals lose the next step', breaks: { 'templates.list': dropsNextStep }, caught: /email at Account scope with no subAccountId/ },
  { check: 'use reprices catalogue lines', run: (h) => useRepricesCatalogueLines(h), broken: 'a use that starts drafts from typed lines at the prices as saved', breaks: { 'payments.invoice-templates.use': usesTypedCopies }, caught: /an invoice started after the tax rate: its catalogue line is undefined[\s\S]*started a draft at a price that is no longer sold/ },
  { check: 'template tools refuse foreign ids', run: templateToolsRefuseForeignIds, broken: "a read that reaches any Sub-account's template", breaks: { 'payments.invoice-templates.get': readsAnyTemplate }, caught: /reading Birch's invoice template: ok/ },
  { check: 'a template keeps its currency', run: templateKeepsItsCurrency, broken: 'a read that says dollars', breaks: { 'payments.invoice-templates.get': saysDollars }, caught: /get: a template saved in pounds reads USD/ },
];

describe('the template checks catch their broken variants', () => {
  for (const variant of VARIANTS) {
    it(`${variant.check} catches ${variant.broken}`, async () => {
      const h = await bootBroken(variant.breaks);
      const failure = await variant.run(h).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure, `${variant.check} passed on ${variant.broken}`).toBeInstanceOf(Error);
      expect(String(failure)).toMatch(variant.caught);
    }, 10 * 60_000);
  }
});
