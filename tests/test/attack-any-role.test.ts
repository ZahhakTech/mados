// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRegistry, type AnyTool } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => attackCheck('any-role.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('the tools that carry the flag', () => {
  const REVIEWED = ['ai.text.draft'];
  it('are exactly ai.text.draft; each is never sensitive or an Owner\'s alone and includes no tool', () => {
    const flagged = h.registry.tools.filter((t) => t.anyRole === true);
    expect(flagged.map((t) => t.name).sort(), 'the tools that declare anyRole').toEqual([...REVIEWED].sort());
    expect(flagged.map((t) => ({ tool: t.name, sensitive: t.sensitive, owner: t.owner === true, includes: t.includes ?? [] }))).toEqual(REVIEWED.map((tool) => ({ tool, sensitive: false, owner: false, includes: [] })));
  });

  it('the registry refuses the flag on a sensitive tool, an Owner tool and a tool that includes another', () => {
    const tools = h.registry.tools;
    expect(() => createRegistry(tools), 'guard: the tools as they are registered are taken').not.toThrow();
    const refusal = (tool: string) => new RegExp(`${tool.replace(/\./g, '\\.')}: a tool any Role takes \\(anyRole\\) is never sensitive or an Owner's alone, and includes no tool`);
    const changed = (name: string, patch: Partial<AnyTool>) => tools.map((t): AnyTool => (t.name === name ? { ...t, ...patch } : t));
    expect(() => createRegistry(changed('ai.text.draft', { sensitive: { kind: 'permanent' } })), 'ai.text.draft made sensitive').toThrow(refusal('ai.text.draft'));
    expect(() => createRegistry(changed('ai.text.draft', { owner: true })), "ai.text.draft made an Owner's alone").toThrow(refusal('ai.text.draft'));
    expect(() => createRegistry(changed('ai.text.draft', { includes: ['ai.gateway.call'] })), 'ai.text.draft including the gateway').toThrow(refusal('ai.text.draft'));
    const sensitive = tools.find((t) => t.sensitive !== false && t.owner !== true && (t.includes ?? []).length === 0 && t.principals.includes('user'));
    expect(sensitive, 'guard: a sensitive tool that includes nothing').toBeDefined();
    if (sensitive) expect(() => createRegistry(changed(sensitive.name, { anyRole: true })), `${sensitive.name} given the flag`).toThrow(refusal(sensitive.name));
  });
});

describe('each caller on a Role with Opportunities alone', () => {
  it('a User drafts with no Record and about an Opportunity, with nothing of its Contact; the Contact, her conversation and a review are refused by their own reads, no model call, nothing charged', () =>
    check('a User on a Role with Opportunities alone drafts with no Record and about an Opportunity, and each reference is read with its own right'), T);
  it('a Connected assistant acting for that User drafts the same, and is refused each reference its User may not read', () =>
    check('a Connected assistant acting for that User drafts as its User may, and is refused each reference its User may not read'), T);
  it('an App capped by that Role drafts as the Role allows, refused the Contact by the Role though it holds the scope; once the Role is deleted it is refused', () =>
    check('an App whose capping Role has Opportunities alone drafts as that Role allows; once that Role is deleted it is refused'), T);
  it("a workflow whose publisher's Role is that drafts as the Role allows; once the Role is deleted it is refused", () =>
    check("a workflow whose publisher's Role has Opportunities alone drafts as that Role allows; once that Role is deleted it is refused"), T);
});

describe('callers no Role stands for', () => {
  it('a Member of the Client portal is refused every draft, no model call, nothing charged', () =>
    check('a Member of the Client portal is refused every draft, with no model call and nothing charged'), T);
  it('a User with no Role in the Sub-account, and an agent acting for them, are refused, no model call, nothing charged', () =>
    check('a User with no Role in the Sub-account, and an agent acting for them, are refused, with no model call and nothing charged'), T);
});
