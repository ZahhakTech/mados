// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { AI, aiUsage, aiUsageUntil, answered, charged, mark, newSince, script, sent, settleUsage } from '../_support/ai-gateway.ts';
import type { In } from '../contracts/shared.ts';
import * as O from '../contracts/opportunities.ts';
import { crmRights, fresh, pipeline, stage } from '../_support/crm.ts';
import { funded } from '../_support/email.ts';
import { handReview } from '../_support/marketing.ts';
import { texted } from '../_support/messaging.ts';
import { scopedKey } from '../_support/platform.ts';
import { ADMIN, OWNER, done, mentions, rest, userId, withRole, type Contact } from '../_support/steps.ts';
import { addTag, draft, manual } from '../_support/workflows.ts';
import { person } from '../conversations/people.ts';

const USER = 'Sam';
const KIM = 'Kim';
const NO_ROLE = 'Acme User';
const NOTE = 'A short note about the whitening plan, written for the file.';
const ALL = ['view', 'create', 'edit', 'delete', 'export', 'send'] as const;
const OPPORTUNITIES_ONLY = { rights: { opportunities: ALL } };

type DraftInput = In<typeof AI.TextDraft>;
type Call = (input: DraftInput) => Promise<Outcome>;

interface Setting {
  contact: Contact;
  secrets: string[];
  conversationId: string;
  reviewId: string;
  opportunity: { id: string; name: string };
}

async function setting(h: Harness, expect: Expect): Promise<Setting> {
  await funded(h, expect);
  const contact = await person(h, expect, 'Ada Lovelace', true);
  const { conversation } = await texted(h, expect, contact, 'Can I move my whitening to Thursday morning?');
  const p = await pipeline(h, expect, 'Sales');
  const name = fresh('Whitening plan');
  const opp = await done(expect, rest(h, OWNER), O.OpportunityCreate, { name, pipelineId: p.id, stageId: stage(p, p.stages[0]?.name ?? ''), contactId: contact.id } as In<typeof O.OpportunityCreate>, 'her Opportunity');
  const review = await handReview(h, expect, { rating: 2, body: 'The wait was long and nobody said why.', author: 'Pat Doyle' });
  const secrets = ['Lovelace', ...(contact.email ? [contact.email] : []), ...(contact.phone ? [contact.phone.slice(2)] : [])];
  return { contact, secrets, conversationId: conversation.id, reviewId: review.id, opportunity: { id: opp.id, name } };
}

const said = (o: Outcome): string => (o.ok ? 'answered' : `${o.error.code}: ${o.error.message}`);

function quietRefusal(h: Harness, expect: Expect, s: Setting, m: number, outcome: Outcome, code: string, words: readonly string[], what: string): void {
  expect.ok(!outcome.ok && outcome.error.code === code, `${what}: refused ${code}, got ${said(outcome)}`);
  if (!outcome.ok) mentions(expect, outcome.error.message, words, `${what}: the refusal is that object's own read`);
  expect.equal(sent(h, m).length, 0, `${what}: no model is called`);
  expect.equal(s.secrets.filter((x) => JSON.stringify(outcome).includes(x)), [], `${what}: the refusal holds none of the Contact`);
}

async function draftsAsItsRoleAllows(h: Harness, expect: Expect, s: Setting, who: string, call: Call, refusal: { code?: string; review?: boolean } = {}): Promise<void> {
  const code = refusal.code ?? 'forbidden';
  await settleUsage();
  const before = await aiUsage(h, expect);
  const refusals: [string, DraftInput, readonly string[]][] = [
    ['a note grounded in the Contact', { action: 'draft', brief: 'A note about her visit', recordId: s.contact.id }, ['contacts']],
    ['a summary of the Contact', { action: 'summarise', recordId: s.contact.id }, ['contacts']],
    ['a reply grounded in her conversation', { action: 'draft', brief: '', conversationId: s.conversationId }, ['conversations']],
    ...(refusal.review === false ? [] : ([['a reply to the review', { action: 'draft', brief: '', reviewId: s.reviewId }, []]] as [string, DraftInput, readonly string[]][])),
  ];
  for (const [what, input, words] of refusals) {
    const m = mark(h);
    script(h, [{ text: NOTE }]);
    quietRefusal(h, expect, s, m, await call(input), code, words, `${who}: ${what}`);
  }
  await settleUsage();
  expect.equal(newSince(await aiUsage(h, expect), before).length, 0, `${who}: nothing is charged or held for the refused drafts`);

  const beforeDrafts = await aiUsage(h, expect);
  let m = mark(h);
  script(h, [{ text: NOTE }]);
  const plain = await call({ action: 'draft', brief: 'A post welcoming new members to the group' });
  expect.ok(plain.ok, `${who}: a draft with no Record (a community post's box, a workflow step's) answers: ${said(plain)}`);
  expect.equal(answered(h, m).length, 1, `${who}: the plain draft is one model call`);

  m = mark(h);
  script(h, [{ text: NOTE }]);
  const grounded = await call({ action: 'draft', brief: 'A note about the whitening plan', recordId: s.opportunity.id });
  expect.ok(grounded.ok, `${who}: a note grounded in the Opportunity, which the Role opens, answers: ${said(grounded)}`);
  const calls = answered(h, m);
  expect.equal(calls.length, 1, `${who}: the Opportunity's note is one model call`);
  const given = (calls[0]?.messages ?? []).map((x) => x.content).join('\n') + (calls[0]?.prompt ?? '');
  expect.ok(given.includes(`About the opportunity`) && given.includes(s.opportunity.name), `${who}: the model is given the Opportunity by name: ${given.slice(0, 600)}`);
  expect.equal(s.secrets.filter((x) => given.includes(x)), [], `${who}: nothing of the Opportunity's Contact, whom the Role cannot see, reaches the model`);
  const after = await aiUsageUntil(h, expect, (e) => charged(newSince(e, beforeDrafts)).length >= 2, `${who}: the two drafts' charges settling`);
  expect.equal(new Set(charged(newSince(after, beforeDrafts)).map((u) => u.opId)).size, 2, `${who}: two drafts are two charges`);
}

async function refusedOutright(h: Harness, expect: Expect, call: Call, code: string, words: readonly string[], what: string): Promise<void> {
  await settleUsage();
  const before = await aiUsage(h, expect);
  const m = mark(h);
  script(h, [{ text: NOTE }]);
  const outcome = await call({ action: 'draft', brief: 'A post welcoming new members to the group' });
  expect.ok(!outcome.ok && outcome.error.code === code, `${what}: refused ${code}, got ${said(outcome)}`);
  if (!outcome.ok) mentions(expect, outcome.error.message, words, what);
  expect.equal(sent(h, m).length, 0, `${what}: no model is called`);
  await settleUsage();
  expect.equal(newSince(await aiUsage(h, expect), before).length, 0, `${what}: nothing is charged or held`);
}

const checks: AttackChecks = {
  'a User on a Role with Opportunities alone drafts with no Record and about an Opportunity, and each reference is read with its own right': async ({ h, expect }) => {
    const s = await setting(h, expect);
    for (const [what, input] of [
      ['the Contact', { action: 'draft', brief: 'A note about her visit', recordId: s.contact.id }],
      ['her conversation', { action: 'draft', brief: '', conversationId: s.conversationId }],
      ['the review', { action: 'draft', brief: '', reviewId: s.reviewId }],
    ] as [string, DraftInput][]) {
      script(h, [{ text: NOTE }]);
      const out = await rest(h, USER).call('ai.text.draft', input);
      expect.ok(out.ok, `guard: on the built-in User Role, Sam drafts from ${what}: ${said(out)}`);
    }
    await withRole(h, USER, OPPORTUNITIES_ONLY, async () => {
      const read = await rest(h, USER).call('opportunities.get', { id: s.opportunity.id });
      expect.ok(read.ok, `guard: the Role opens the Opportunity: ${said(read)}`);
      const contact = await rest(h, USER).call('contacts.get', { id: s.contact.id });
      expect.ok(!contact.ok, `guard: the Role does not open the Contact: ${said(contact)}`);
      await draftsAsItsRoleAllows(h, expect, s, 'Sam', (input) => rest(h, USER).call('ai.text.draft', input));
    });
  },

  'a Connected assistant acting for that User drafts as its User may, and is refused each reference its User may not read': async ({ h, expect }) => {
    const s = await setting(h, expect);
    await withRole(h, USER, OPPORTUNITIES_ONLY, async () => {
      const mcp = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
      await draftsAsItsRoleAllows(h, expect, s, "Sam's assistant", (input) => mcp.call('ai.text.draft', input));
    });
  },

  'an App whose capping Role has Opportunities alone drafts as that Role allows; once that Role is deleted it is refused': async ({ h, expect }) => {
    const s = await setting(h, expect);
    const owner = await h.tenant(OWNER, null);
    const role = await h.roles.create(owner, { name: fresh('Integrations desk'), rights: { settings: ['view', 'manage-settings'], contacts: ['view'], opportunities: ALL, ai: ['view', 'create', 'edit'] } });
    const roleId = role.id ?? '';
    await h.roles.assign(owner, userId(h, KIM), { roleId });
    let call: Call = () => Promise.reject(new Error('the caller was never made'));
    try {
      const key = await scopedKey(h, expect, { contacts: ['view'], opportunities: ['view'], ai: ['view', 'create', 'edit'] }, { who: KIM });
      call = (input) => key.driver.call('ai.text.draft', input);
      await h.roles.update(await h.tenant(OWNER, null), roleId, { rights: { settings: ['view', 'manage-settings'], opportunities: ALL, ai: ['view', 'create', 'edit'] } });
      await draftsAsItsRoleAllows(h, expect, s, 'the App', call);
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), userId(h, KIM), { builtIn: 'user' });
    }
    await h.roles.delete(await h.tenant(OWNER, null), roleId);
    await refusedOutright(h, expect, call, 'forbidden', ['deleted'], 'the App once its capping Role is deleted');
  },

  "a workflow whose publisher's Role has Opportunities alone drafts as that Role allows; once that Role is deleted it is refused": async ({ h, expect }) => {
    const s = await setting(h, expect);
    const owner = await h.tenant(OWNER, null);
    const role = await h.roles.create(owner, { name: fresh('Workflow publisher'), rights: { ...crmRights('contacts'), workflows: [...ALL, 'publish'] } });
    const roleId = role.id ?? '';
    await h.roles.assign(owner, userId(h, KIM), { roleId });
    let call: Call = () => Promise.reject(new Error('the caller was never made'));
    try {
      const made = await draft(h, expect, fresh('Any Role drafts'), manual([addTag(fresh('any-role'))]), { who: KIM });
      const kim = rest(h, KIM);
      let published = await kim.call('workflows.publish', { id: made.id });
      if (!published.ok && published.error.code === 'approval_required') {
        const approvalId = published.error.approval?.id ?? '';
        const decided = await rest(h, ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' });
        expect.ok(decided.ok, `guard: the Admin approves the publish: ${said(decided)}`);
        published = await kim.call('workflows.publish', { id: made.id }, { approvalId });
      }
      expect.ok(published.ok, `guard: Kim publishes the workflow: ${said(published)}`);
      const narrowed = await h.roles.update(await h.tenant(OWNER, null), roleId, { rights: OPPORTUNITIES_ONLY.rights });
      const acme = h.world.subAccount('Acme');
      const tenant = { accountId: acme.accountId, subAccountId: acme.id, principal: { kind: 'workflow' as const, id: made.id }, permissionVersion: narrowed.after.version };
      call = async (input) => (await h.runtime.run('ai.text.draft', input, { tenant, surface: 'workflow' })) as Outcome;
      await draftsAsItsRoleAllows(h, expect, s, 'the workflow', call);
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), userId(h, KIM), { builtIn: 'user' });
    }
    await h.roles.delete(await h.tenant(OWNER, null), roleId);
    await refusedOutright(h, expect, call, 'forbidden', ['deleted'], "the workflow once its publisher's Role is deleted");
  },

  'a Member of the Client portal is refused every draft, with no model call and nothing charged': async ({ h, expect }) => {
    const s = await setting(h, expect);
    const member = h.member('Acme', s.contact.id);
    const d = member.drivers[0];
    if (!d) throw new Error("the Member's session has no driver");
    const before = await aiUsage(h, expect);
    const m = mark(h);
    script(h, [{ text: NOTE }, { text: NOTE }, { text: NOTE }]);
    const outcomes: Record<string, string> = {};
    for (const [what, input] of [
      ['a draft with no Record', { action: 'draft', brief: 'A post about flossing' }],
      ['a draft about her own Record', { action: 'draft', brief: 'A note about my visit', recordId: s.contact.id }],
      ['a rewrite', { action: 'shorter', text: 'I loved the hygienist and the new waiting room very much indeed.' }],
    ] as [string, DraftInput][]) {
      const out = await d.call('ai.text.draft', input);
      outcomes[what] = out.ok ? 'answered' : out.error.code;
    }
    expect.equal(outcomes, { 'a draft with no Record': 'forbidden', 'a draft about her own Record': 'forbidden', 'a rewrite': 'forbidden' }, 'every draft by a Member is refused');
    expect.equal(sent(h, m).length, 0, 'no model is called for a Member');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, "nothing is charged to the business's Wallet");
  },

  'a User with no Role in the Sub-account, and an agent acting for them, are refused, with no model call and nothing charged': async ({ h, expect }) => {
    await funded(h, expect);
    const acmeOwner = await h.tenant(OWNER, 'Acme');
    const id = userId(h, NO_ROLE);
    script(h, [{ text: NOTE }]);
    const control = await rest(h, NO_ROLE).call('ai.text.draft', { action: 'draft', brief: 'A post welcoming new members to the group' });
    expect.ok(control.ok, `guard: ${NO_ROLE} drafts on the built-in User Role in Acme: ${said(control)}`);
    await h.roles.unassign(acmeOwner, id);
    try {
      expect.equal(await h.roles.roleOf(await h.tenant(OWNER, 'Acme'), id), null, `guard: ${NO_ROLE} holds no Role in Acme now`);
      await refusedOutright(h, expect, (input) => rest(h, NO_ROLE).call('ai.text.draft', input), 'forbidden', ['no role'], `${NO_ROLE} with no Role in Acme`);
      const mcp = h.assistant(NO_ROLE, { subAccount: 'Acme' }).driver('mcp');
      await refusedOutright(h, expect, (input) => mcp.call('ai.text.draft', input), 'forbidden', ['may not'], `an agent acting for ${NO_ROLE}, who has no Role in Acme`);
    } finally {
      await h.roles.assign(await h.tenant(OWNER, 'Acme'), id, { builtIn: 'user' });
    }
  },
};

export default checks;
