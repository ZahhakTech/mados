// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import {
  cardsKeepTheContract,
  cardsOf,
  filtersAnswerTheirCards,
  fixture,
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
  type Card,
  type Fixture,
} from './attack-templates.ts';
import { acct, bootShared, code, inSub, ok } from './attack-shared.ts';

let h: Harness;
let f: Fixture;
beforeAll(async () => {
  h = await bootShared();
  f = await fixture(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('templates.list and the type lists', () => {
  it("never show another Sub-account's saved templates, nor another Account's dashboard templates", () => savedStayInTheirSubAccount(h), 5 * 60_000);
  it('reach a named Sub-account only within the caller\'s reach', () => subAccountIdStaysInReach(h), 5 * 60_000);
  it('answer a type the caller may not read with its own refusal and no data, for a Role, a Grant and a key', () => refusedTypesShowNothing(h), 5 * 60_000);
  it('mark a linked copy shared-item for every caller, and filter by it', () => linkedCopiesSayShared(h), 5 * 60_000);
  it('answer valid cards of the type, the same as the own list, naming what the old fields name', () => cardsKeepTheContract(h), 5 * 60_000);
  it('filter by source, category and query', () => filtersAnswerTheirCards(h), 5 * 60_000);
  it('page every email template once', () => pagesHoldEachOnce(h), 5 * 60_000);
  it('keep the healthcare starter out of the cards', () => healthcareStarterCardsHidden(h), 5 * 60_000);
  it('say the next step', () => saysTheNextStep(h), 5 * 60_000);
});

describe('invoice and estimate templates', () => {
  it('start a draft whose catalogue lines are priced and taxed again then, and none once its product is in the trash', () => useRepricesCatalogueLines(h), 5 * 60_000);
  it("refuse another Sub-account's template, Contact, price, invoice and estimate in every tool, over REST and MCP", () => templateToolsRefuseForeignIds(h), 5 * 60_000);
  it('keep the currency of their lines in every read and in what they start', () => templateKeepsItsCurrency(h), 5 * 60_000);
});

const JUNIPER = 'Owner of Juniper';

describe('regressions', () => {
  let paged: { first: string[]; second: string[] };
  let social: number;
  beforeAll(async () => {
    const d = inSub(h, 'Juniper', JUNIPER);
    const tag = newId().slice(-8);
    for (let i = 0; i < 51; i++) ok(await d.call('email-templates.create', { name: `Juniper note ${i} ${tag}`, subject: 'Hello', document: [{ type: 'text', props: { text: 'Hi.' } }] }), `saving email template ${i}`);
    const first = ok<{ cards: Card[]; nextCursor: string | null }>(await d.call('templates.list', { type: 'email' }), 'the first page');
    ok(await d.call('email-templates.create', { name: `Juniper note new ${tag}`, subject: 'Hello', document: [{ type: 'text', props: { text: 'Hi.' } }] }), 'saving one more between pages');
    const second = ok<{ cards: Card[] }>(await d.call('templates.list', { type: 'email', cursor: first.nextCursor ?? '' }), 'the second page');
    paged = { first: first.cards.map((c) => c.id), second: second.cards.map((c) => c.id) };
    for (let i = 0; i < 501; i += 20) {
      await Promise.all(
        Array.from({ length: Math.min(20, 501 - i) }, (_, j) =>
          d.call('campaign-templates.create', { name: `Juniper tip ${i + j} ${tag}`, definition: { text: 'Book early.' } }).then((out) => ok(out, `saving Campaign template ${i + j}`)),
        ),
      );
    }
    let cursor: string | null = null;
    social = 0;
    do {
      const page: { cards: Card[]; nextCursor: string | null } = ok(await d.call('templates.list', { type: 'social', query: tag, ...(cursor === null ? {} : { cursor }) }), 'paging Campaign templates');
      social += page.cards.length;
      cursor = page.nextCursor;
    } while (cursor !== null);
  }, 10 * 60_000);

  it('regression: a template whose catalogue price stopped selling (left out of the product\'s prices) starts no draft, naming the line', () => useRepricesCatalogueLines(h, 'price'), 5 * 60_000);

  it('regression: ad-templates.list refuses inputs the shared TemplateListInput takes (an empty query, a 150-character query, an 80-character category)', async () => {
    const d = inSub(h, 'Acme');
    expect({
      'empty query': code(await d.call('templates.list', { type: 'ad', query: '' })),
      '150-character query': code(await d.call('templates.list', { type: 'ad', query: 'spring '.repeat(21).slice(0, 150) })),
      '80-character category': code(await d.call('templates.list', { type: 'ad', category: 'c'.repeat(80) })),
    }).toEqual({ 'empty query': 'ok', '150-character query': 'ok', '80-character category': 'ok' });
  });

  it("regression: query matches the words of a name only in order for Site, email, social and ad templates, unlike every other type (cardMatches' words in any order)", async () => {
    const d = inSub(h, 'Acme');
    const found = async (type: 'funnel' | 'email' | 'social' | 'ad' | 'snippet' | 'document' | 'project' | 'certificate', id: string, query: string) => (await cardsOf(d, type, { query })).some((c: Card) => c.id === id);
    const reversed = (type: 'email' | 'social' | 'ad' | 'snippet' | 'document' | 'project' | 'certificate') => `${type} Acme`;
    expect({
      funnel: await found('funnel', 'lead-magnet-funnel', 'funnel lead'),
      email: await found('email', f.saved.Acme.email.id, reversed('email')),
      social: await found('social', f.saved.Acme.social.id, reversed('social')),
      ad: await found('ad', f.saved.Acme.ad.id, reversed('ad')),
      snippet: await found('snippet', f.saved.Acme.snippet.id, reversed('snippet')),
      document: await found('document', f.saved.Acme.document.id, reversed('document')),
      project: await found('project', f.saved.Acme.project.id, reversed('project')),
      certificate: await found('certificate', f.saved.Acme.certificate.id, reversed('certificate')),
    }).toEqual({ funnel: true, email: true, social: true, ad: true, snippet: true, document: true, project: true, certificate: true });
  });

  it('regression: templates.list naming a Sub-account out of reach answers a bare "Not found." with no next step (pass a subAccountId that clients.list names)', async () => {
    const out = await acct(h).call('templates.list', { type: 'email', subAccountId: newId() });
    expect(out.ok ? 'ok' : (out.error.next ?? 'no next step')).toMatch(/clients\.list/);
  });

  it('regression: paging email templates repeats a template on the next page when one is saved between pages (an offset cursor on newest first)', () => {
    expect(paged.second.filter((id) => paged.first.includes(id))).toEqual([]);
  });

  it('regression: social cards stop at 500 with no next page: 501 Campaign templates page as 500', () => {
    expect(social).toBe(501);
  });
});
