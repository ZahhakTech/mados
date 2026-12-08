// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { AI, aiUsage, aiUsageUntil, answered, charged, mark, newSince, script, sent, settleUsage } from '../_support/ai-gateway.ts';
import type { In } from '../contracts/shared.ts';
import * as CO from '../contracts/companies.ts';
import * as O from '../contracts/opportunities.ts';
import * as T from '../contracts/tasks.ts';
import { CAST_SENDER, funded, mailTo, sender } from '../_support/email.ts';
import { fresh, pipeline, properties, property, stage, without as crmWithout } from '../_support/crm.ts';
import { community, home, member } from '../_support/memberships.ts';
import { BIRCH_ADMIN, C, OWNER, R, contactRights, done, ident, mentions, refused, rest, userId, withRole, type Contact } from '../_support/steps.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { VIEW_ONLY as WORKFLOW_VIEW_ONLY, bob, draft, email as emailStep, enrol, get as getWorkflow, manual, note as noteStep, publish, settle, sms as smsStep } from '../_support/workflows.ts';
import { person } from '../conversations/people.ts';

const USER = 'Sam';
const ACME_ADMIN = 'Acme Admin';
const JUNIPER_OWNER = 'Owner of Juniper';
const NOTE = 'Called about the crown fitting; she prefers mornings.';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

type DraftInput = In<typeof AI.TextDraft>;

async function asked(h: Harness, expect: Expect, input: DraftInput, what: string, who = USER) {
  const m = mark(h);
  script(h, [{ text: NOTE }]);
  const out = await done(expect, rest(h, who), AI.TextDraft, input, what);
  const calls = answered(h, m);
  expect.equal(calls.length, 1, `${what}: one model call`);
  const messages = calls[0]?.messages ?? [];
  const system = messages.filter((x) => x.role === 'system').map((x) => x.content).join('\n');
  const user = messages.filter((x) => x.role !== 'system').map((x) => x.content).join('\n');
  return { out, system, user, all: `${system}\n${user}\n${calls[0]?.prompt ?? ''}` };
}

const recordPart = (user: string): string => {
  const at = user.indexOf('About the ');
  return at < 0 ? '' : user.slice(at);
};

async function quiet(h: Harness, expect: Expect, m: number, before: Awaited<ReturnType<typeof aiUsage>>, what: string): Promise<void> {
  expect.equal(sent(h, m).length, 0, `${what}: no model is called`);
  await settleUsage();
  expect.equal(newSince(await aiUsage(h, expect), before).length, 0, `${what}: nothing is charged or held`);
}

const code = (outcome: Outcome): string => (outcome.ok ? 'answered' : outcome.error.code);

const draftAs = (h: Harness, who: string, subAccount: string, input: DraftInput): Promise<Outcome> => rest(h, who, subAccount).call('ai.text.draft', input);

async function patient(h: Harness, expect: Expect): Promise<Contact> {
  await funded(h, expect);
  return person(h, expect, 'Ada Lovelace', true);
}

async function setFields(h: Harness, expect: Expect, id: string, fields: Record<string, unknown>): Promise<void> {
  const outcome = await rest(h, OWNER).call('contacts.update', { id, fields });
  expect.ok(outcome.ok, `guard: the Contact's fields take their values: ${JSON.stringify(outcome).slice(0, 300)}`);
}

async function everyKind(h: Harness, expect: Expect) {
  await funded(h, expect);
  const run = Date.now().toString(36);
  const email = `maria.${run}@baysidemail.example`;
  const phone = `+1628555${String(Date.now() % 10_000).padStart(4, '0')}`;
  const maria = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Maria', lastName: 'Lopez', email, phone, tags: ['crown patient'] }, 'Maria Lopez, tagged');
  const companyName = fresh('Bayside Dental');
  const companyEmail = `front.desk.${run}@baysidedental.example`;
  const company = await done(expect, rest(h, OWNER), CO.CompanyCreate, { name: companyName, phone: '+16285550142', email: companyEmail, tags: ['clinic'] }, 'the Company Bayside Dental');
  const p = await pipeline(h, expect, 'Sales');
  const first = p.stages[0]?.name ?? '';
  const oppName = fresh('Whitening plan');
  const opp = await done(expect, rest(h, OWNER), O.OpportunityCreate, { name: oppName, pipelineId: p.id, stageId: stage(p, first), contactId: maria.id, tags: ['whitening'] } as In<typeof O.OpportunityCreate>, 'the Opportunity');
  const taskTitle = fresh('Call Maria about her crown');
  const task = await done(expect, rest(h, OWNER), T.TaskCreate, { title: taskTitle, recordIds: [maria.id], tags: ['follow-up'] }, 'the Task');
  await done(expect, rest(h, OWNER), T.TaskComplete, { id: task.id }, 'the Task done');
  const projectName = fresh('Spring recall');
  const project = await done(expect, rest(h, OWNER), T.ProjectCreate, { name: projectName, recordId: maria.id }, 'the Project');
  return {
    contact: { id: maria.id, name: 'Maria', secrets: [email, phone.slice(2)] },
    company: { id: company.id, name: companyName, secrets: [companyEmail, '6285550142'] },
    opportunity: { id: opp.id, name: oppName, secrets: [email, phone.slice(2)] },
    task: { id: task.id, name: taskTitle, secrets: [email, phone.slice(2)] },
    project: { id: project.id, name: projectName, secrets: [email, phone.slice(2)] },
  };
}

const WAIT = 20_000;
const HOSTILE = `<script>window.__xss=1</script><img src=x onerror="window.__xss=2"> 5 < 6 & "so" <b>bold</b>`;
const WITH_MERGE = 'See you on Thursday at ten, {{contact.first_name}}. Reply YES to confirm.';

type Locator = ReturnType<BrowserPage['locator']>;
const visible = (l: Locator, ms = WAIT): Promise<boolean> => l.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const hidden = (l: Locator, ms = WAIT): Promise<boolean> => l.waitFor({ state: 'hidden', timeout: ms }).then(() => true, () => false);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function pageText(page: BrowserPage): Promise<string> {
  return JSON.stringify((await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 700));
}

async function opened(h: Harness, where: string, as = USER): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as, subAccount: 'Acme' });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(browser.path('Acme', where));
  return page;
}

const closing = async (page: BrowserPage | undefined): Promise<void> => {
  await page?.context().close().catch(() => undefined);
};

function asksOf(page: BrowserPage): Record<string, unknown>[] {
  const asks: Record<string, unknown>[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/ai/text/draft')) asks.push((request.postDataJSON() ?? {}) as Record<string, unknown>);
  });
  return asks;
}

const part = (page: BrowserPage, box: string, name: string) => page.getByTestId(`${box}-${name}`);
const xss = (page: BrowserPage): Promise<unknown> => page.evaluate('window.__xss ?? null');

async function write(expect: Expect, h: Harness, page: BrowserPage, box: string, opener: Locator, brief: string, answer: string, put: 'insert' | 'replace'): Promise<void> {
  await opener.click({ timeout: WAIT });
  expect.ok(await visible(part(page, box, 'panel')), `the Write with AI panel ${box} opens: ${await pageText(page)}`);
  script(h, [{ text: answer }]);
  await part(page, box, 'box-input').fill(brief);
  await page.keyboard.press('Enter');
  const shown = await visible(part(page, box, 'suggestion'));
  expect.ok(shown, `${brief}: the suggestion shows (the panel says: ${JSON.stringify(await part(page, box, 'panel').innerText().catch(() => '(closed)')).slice(0, 400)})`);
  await part(page, box, put).click({ timeout: WAIT });
  expect.ok(await hidden(part(page, box, 'panel'), 5_000), `${put} closes the panel ${box}`);
}

async function until<T>(read: () => Promise<T | null>, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await read();
    if (got !== null) return got;
    if (Date.now() > end) throw new Error(`${what}: never came`);
    await pause(250);
  }
}

type Saved = Record<string, unknown>;
const stepIn = async (h: Harness, expect: Expect, workflowId: string, stepId: string): Promise<Saved | undefined> =>
  (await getWorkflow(h, expect, workflowId)).draft.steps.find((x) => x.id === stepId) as unknown as Saved | undefined;

const checks: AttackChecks = {
  'a note grounded in each kind of Record reads it by name, with no phone or email; one draft is one charge': async ({ h, expect }) => {
    const all = await everyKind(h, expect);
    const before = await aiUsage(h, expect);
    for (const [kind, r] of Object.entries(all)) {
      const got = await asked(h, expect, { action: 'draft', brief: 'A note about our last call', recordId: r.id }, `a note for the ${kind}`);
      expect.equal(got.out.suggestion, NOTE, `${kind}: the suggestion is what the model wrote`);
      const about = recordPart(got.user);
      expect.ok(about.startsWith(`About the ${kind}`) && about.includes(r.name), `${kind}: the model is given the Record by its name: ${got.user.slice(0, 600)}`);
      const leaks = r.secrets.filter((x) => got.all.includes(x));
      expect.equal(leaks, [], `${kind}: no email or phone reaches the model: ${about.slice(0, 600)}`);
      expect.ok(!got.system.includes(r.name), `${kind}: the Record is not in the instructions`);
    }
    await aiUsageUntil(h, expect, (e) => charged(newSince(e, before)).length >= 5, 'the five AI charges settling');
    await settleUsage();
    expect.equal(new Set(charged(newSince(await aiUsage(h, expect), before)).map((u) => u.opId)).size, 5, 'five drafts are five charges');
  },

  'no id reaches the model with a Record (its tags, stage history, who completed a Task)': async ({ h, expect }) => {
    const all = await everyKind(h, expect);
    const leaked: Record<string, string> = {};
    for (const [kind, r] of Object.entries(all)) {
      const got = await asked(h, expect, { action: 'draft', brief: 'A note about our last call', recordId: r.id }, `a note for the ${kind}`);
      if ((got.all.match(UUID) ?? []).length > 0) leaked[kind] = recordPart(got.user).slice(0, 700);
    }
    expect.equal(leaked, {}, 'no id reaches the model for any kind (each that leaked one is listed with what the model was given)');
  },

  "a Contact's phone, email and user custom fields do not reach the model": async ({ h, expect }) => {
    const admin = rest(h, ACME_ADMIN);
    const run = Date.now().toString(36);
    const phoneField = await done(expect, admin, R.CustomFieldCreate, { kind: 'contact', name: `Mobile phone ${run}`, type: 'phone' }, 'a phone field');
    const emailField = await done(expect, admin, R.CustomFieldCreate, { kind: 'contact', name: `Billing email ${run}`, type: 'email' }, 'an email field');
    const usersOut = await admin.call('custom-fields.create', { kind: 'contact', name: `Hygienist ${run}`, type: 'users' });
    expect.ok(usersOut.ok, `guard: a users field: ${JSON.stringify(usersOut).slice(0, 300)}`);
    const usersField = { key: usersOut.ok ? String((usersOut.data as { key?: unknown }).key) : '' };
    const mobile = '+16285550199';
    const billing = `billing.${run}@baysidemail.example`;
    const c = await patient(h, expect);
    await setFields(h, expect, c.id, { [phoneField.key]: mobile, [emailField.key]: billing, [usersField.key]: [userId(h, OWNER)] });
    const got = await asked(h, expect, { action: 'draft', brief: 'A note about our last call', recordId: c.id }, 'a note for a Contact with a phone, email and user field');
    const leaks = { phone: got.all.includes(mobile.slice(2)), email: got.all.includes(billing), userId: got.all.includes(userId(h, OWNER)) };
    expect.equal(leaks, { phone: false, email: false, userId: false }, `no phone, email or user id held in a custom field reaches the model: ${recordPart(got.user).slice(0, 600)}`);
  },

  'a field the Role hides never reaches the model; the same field reaches it under a Role that shows it': async ({ h, expect }) => {
    const run = Date.now().toString(36);
    const secret = await done(expect, rest(h, ACME_ADMIN), R.CustomFieldCreate, { kind: 'contact', name: `Insurance notes ${run}`, type: 'text' }, 'a text field');
    const words = `Owes for the March cleaning ${run}`;
    const c = await patient(h, expect);
    await setFields(h, expect, c.id, { [secret.key]: words });
    const shown = await asked(h, expect, { action: 'draft', brief: 'A note about our last call', recordId: c.id }, 'a note under a Role that shows the field');
    expect.ok(shown.user.includes(words), `the positive control: a field the Role shows reaches the model: ${recordPart(shown.user).slice(0, 400)}`);
    await withRole(h, USER, { rights: contactRights(), hiddenFields: [secret.key] }, async () => {
      const hidden = await asked(h, expect, { action: 'draft', brief: 'A note about our last call', recordId: c.id }, 'a note under a Role that hides the field');
      expect.ok(!hidden.all.includes(words), `a field the Role hides never reaches the model: ${recordPart(hidden.user).slice(0, 400)}`);
    });
  },

  "another Sub-account's and another Account's Record is not_found, with no model call and nothing charged": async ({ h, expect }) => {
    const c = await patient(h, expect);
    for (const [who, subAccount] of [[BIRCH_ADMIN, 'Birch'], [JUNIPER_OWNER, 'Juniper']] as const) {
      for (const input of [
        { action: 'draft', brief: 'A note about her visit', recordId: c.id },
        { action: 'summarise', recordId: c.id },
        { action: 'shorter', text: 'She called about her crown and asked for a morning slot next week.', recordId: c.id },
      ] satisfies DraftInput[]) {
        const m = mark(h);
        const before = await aiUsage(h, expect);
        script(h, [{ text: NOTE }]);
        const outcome = await draftAs(h, who, subAccount, input);
        refused(expect, outcome, 'not_found', `${who} in ${subAccount} asking ${input.action} with Acme's Contact`);
        expect.ok(!JSON.stringify(outcome).includes('Lovelace'), 'the refusal holds none of the Record');
        await quiet(h, expect, m, before, `${who} in ${subAccount}`);
      }
    }
    script(h, [{ text: NOTE }]);
    await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), AI.TextDraft, { action: 'draft', brief: 'A welcome note for new patients.' }, 'the positive control: Birch drafting without a Record');
  },

  'under "assigned to me only" a Contact the User cannot open is not_found, and one they own is read': async ({ h, expect }) => {
    const c = await patient(h, expect);
    const own = await done(expect, rest(h, USER), C.ContactCreate, { firstName: 'Grace', lastName: 'Hopper', email: `grace.${Date.now().toString(36)}@example.com`, ownerId: userId(h, USER) }, 'Sam adding a Contact of their own');
    await withRole(h, USER, 'assigned', async () => {
      const read = await rest(h, USER).call('contacts.get', { id: c.id });
      expect.ok(!read.ok, `guard: under "assigned to me only" Sam cannot read Ada: ${JSON.stringify(read).slice(0, 200)}`);
      for (const input of [
        { action: 'draft', brief: 'A note about her visit', recordId: c.id },
        { action: 'summarise', recordId: c.id },
      ] satisfies DraftInput[]) {
        const m = mark(h);
        const before = await aiUsage(h, expect);
        script(h, [{ text: NOTE }]);
        const outcome = await draftAs(h, USER, 'Acme', input);
        refused(expect, outcome, 'not_found', `${input.action} with a Contact out of Sam's reach`);
        expect.ok(!JSON.stringify(outcome).includes('Lovelace'), 'the refusal holds none of the Record');
        await quiet(h, expect, m, before, input.action);
      }
      const got = await asked(h, expect, { action: 'draft', brief: 'A note about her visit', recordId: own.id }, "a note for Sam's own Contact");
      expect.ok(recordPart(got.user).includes('Grace'), `the positive control: the Contact Sam owns is read: ${got.user.slice(0, 300)}`);
    });
  },

  "a custom object's Record is refused before any model call, and the same note without it drafts": async ({ h, expect }) => {
    await funded(h, expect);
    const o = await properties(h, expect);
    const r = await property(h, expect, o, '12 Harbour Road');
    const m = mark(h);
    const before = await aiUsage(h, expect);
    script(h, [{ text: NOTE }]);
    const outcome = await draftAs(h, USER, 'Acme', { action: 'draft', brief: 'A note about the viewing', recordId: r.id });
    refused(expect, outcome, 'invalid_input', "a draft grounded in a custom object's Record", 'recordId');
    await quiet(h, expect, m, before, "a custom object's Record");
    script(h, [{ text: NOTE }]);
    await done(expect, rest(h, USER), AI.TextDraft, { action: 'draft', brief: 'A note about the viewing' }, 'the positive control: the same note asked without a Record, as its box asks it');
  },

  "an empty Wallet refuses a note grounded in a Record in the Wallet's words, with no model call": async ({ h, expect }) => {
    const c = await patient(h, expect);
    const before = await aiUsage(h, expect);
    const m = mark(h);
    script(h, [{ text: NOTE }]);
    await withEmptyWallet(h, async () => {
      const outcome = await draftAs(h, USER, 'Acme', { action: 'draft', brief: 'A note about her visit', recordId: c.id });
      const message = refused(expect, outcome, 'quota_exceeded', 'a note the Wallet cannot cover');
      mentions(expect, message, ['wallet'], 'the message names the Wallet');
      expect.ok(!message.includes('Lovelace'), 'and none of the Record');
    });
    expect.equal(sent(h, m).length, 0, 'no model is called');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
  },

  'a Role with Opportunities and no Contacts drafts a note for an Opportunity, and a text with no Record': async ({ h, expect }) => {
    const all = await everyKind(h, expect);
    await withRole(h, USER, crmWithout('contacts', ['view', 'create', 'edit', 'delete', 'export', 'send']), async () => {
      const read = await rest(h, USER).call('opportunities.get', { id: all.opportunity.id });
      expect.ok(read.ok, `guard: the Role opens the Opportunity: ${JSON.stringify(read).slice(0, 200)}`);
      script(h, [{ text: NOTE }]);
      const grounded = await draftAs(h, USER, 'Acme', { action: 'draft', brief: 'A note about the whitening plan', recordId: all.opportunity.id });
      script(h, [{ text: NOTE }]);
      const plain = await draftAs(h, USER, 'Acme', { action: 'draft', brief: 'A post welcoming new members to the group' });
      expect.equal({ grounded: code(grounded), plain: code(plain) }, { grounded: 'answered', plain: 'answered' }, `the Opportunity's note box and a box with no Record (a community post, a workflow step) draft for this Role: ${JSON.stringify([grounded, plain]).slice(0, 400)}`);
    });
  },

  "a Member of the portal cannot draft or dictate through the business's AI, and nothing is charged": async ({ h, expect }) => {
    await funded(h, expect);
    const m = await member(h, expect, 'Ada Lovelace');
    await home(expect, m);
    const before = await aiUsage(h, expect);
    const at = mark(h);
    script(h, [{ text: NOTE }, { text: NOTE }, { text: NOTE }, { text: NOTE }]);
    const asks: [string, string, Record<string, unknown>][] = [
      ['a draft', 'ai.text.draft', { action: 'draft', brief: 'A post for the Bayside Dental community about flossing' }],
      ['a draft with her own Record', 'ai.text.draft', { action: 'draft', brief: 'A post about my crown', recordId: m.contact.id }],
      ['a rewrite', 'ai.text.draft', { action: 'shorter', text: 'I loved the hygienist and the new waiting room very much.' }],
      ['dictation', 'ai.speech.transcribe', { audio: { name: 'spoken.webm', contentType: 'audio/webm', contentBase64: 'GkXfow==' } }],
    ];
    const outcomes: Record<string, string> = {};
    for (const [name, tool, input] of asks) outcomes[name] = code(await m.d.call(tool, input));
    expect.ok(Object.values(outcomes).every((x) => x !== 'answered'), `every ask by a Member is refused: ${JSON.stringify(outcomes)}`);
    expect.equal(sent(h, at).length, 0, 'no model is called for a Member');
    await settleUsage();
    expect.equal(newSince(await aiUsage(h, expect), before).length, 0, "nothing is charged to or held on the business's Wallet");
  },

  "a workflow email step: the box sits beside the merge fields, Insert puts a hostile answer after the body with its merge field kept, and the email sent holds it escaped": async ({ h, expect }) => {
    const from = await sender(h, expect, CAST_SENDER);
    const mail = emailStep('Your cleaning at Bayside Dental', 'Hi {{contact.first_name}},', from.address);
    const made = await draft(h, expect, fresh('Cleaning reminder'), manual([mail]));
    const page = await opened(h, `automation/workflows/${made.id}?step=${mail.id}`);
    const asks = asksOf(page);
    try {
      const panel = page.getByTestId('step-panel');
      expect.ok(await visible(panel), `the email step's panel opens: ${await pageText(page)}`);
      const body = panel.locator('textarea').first();
      expect.equal(await body.inputValue(), 'Hi {{contact.first_name}},', "guard: the step's body shows");
      const picker = panel.getByTestId('send-write-ai-open').locator('xpath=..').getByTestId('merge-fields-open');
      expect.ok(await visible(picker), "the body's merge-field picker is still there, beside the box");
      const answer = `${WITH_MERGE}\n${HOSTILE}`;
      await write(expect, h, page, 'send-write-ai', panel.getByTestId('send-write-ai-open'), 'Remind them of the cleaning', answer, 'insert');
      const want = `Hi {{contact.first_name}},\n\n${answer}`;
      expect.equal(await body.inputValue(), want, 'Insert puts the answer after the body, a blank line between, merge field and markup as written');
      expect.equal(await xss(page), null, 'nothing the model wrote ran');
      const ask = asks.at(-1) ?? {};
      expect.equal([ask['action'], 'recordId' in ask, 'conversationId' in ask], ['draft', false, false], `the step's box asks with no Record or conversation: ${JSON.stringify(ask)}`);
      const saved = await until(async () => {
        const step = await stepIn(h, expect, made.id, mail.id);
        return step?.['body'] === want ? step : null;
      }, 'the body saved as shown').catch(async (e: unknown) => {
        throw new Error(`${String(e)}; the step reads ${JSON.stringify(await stepIn(h, expect, made.id, mail.id))}`);
      });
      expect.equal(saved['body'], want, 'the draft keeps the body exactly');
      expect.equal([saved['subject'], saved['from'], saved['channel']], ['Your cleaning at Bayside Dental', from.address, 'email'], "the step's other fields are kept");
      await picker.click({ timeout: WAIT });
      await page.getByTestId('merge-field-option').first().click({ timeout: WAIT });
      expect.ok((await body.inputValue()).startsWith(want) && (await body.inputValue()).length > want.length, `a merge field picked goes in after the AI's words: ${JSON.stringify(await body.inputValue())}`);
      await body.fill(want);
      await until(async () => ((await stepIn(h, expect, made.id, mail.id))?.['body'] === want ? true : null), 'the body put back');
    } finally {
      await closing(page);
    }
    await publish(h, expect, made.id);
    const b = await bob(h, expect);
    const at = mailTo(h, 0, ident(h, 'bob@example.com')).length;
    await settle(h, expect, (await enrol(h, expect, made.id, b.id)).id, (e) => e.status !== 'active', 'Bob passes the email step');
    const sentMail = await until(async () => mailTo(h, 0, ident(h, 'bob@example.com')).slice(at)[0] ?? null, 'the email to Bob');
    const html = sentMail.html ?? '';
    const text = sentMail.text ?? '';
    expect.ok(text.includes('See you on Thursday at ten, Bob.'), `the merge field is filled with Bob's first name: ${text.slice(0, 500)}`);
    expect.ok(text.includes('<script>window.__xss=1</script>'), `the text part holds the answer as written: ${text.slice(0, 500)}`);
    expect.ok(!/<(script|img|b)[\s>]/i.test(html), `any HTML part holds none of the model's markup as elements: ${html.slice(0, 900)}`);
    if (html !== '') expect.ok(html.includes('&lt;script&gt;window.__xss=1&lt;/script&gt;'), `and holds the words escaped: ${html.slice(0, 900)}`);
  },

  'a workflow text step and note step: Replace keeps a merge field exactly, Insert goes after a note\'s words, and both save': async ({ h, expect }) => {
    const text = smsStep('Hi {{contact.first_name}}, your appointment is tomorrow.');
    const n = noteStep('Sent the reminder text.');
    const made = await draft(h, expect, fresh('Appointment reminder'), manual([text, n]));
    let page: BrowserPage | undefined;
    try {
      page = await opened(h, `automation/workflows/${made.id}?step=${text.id}`);
      const panel = page.getByTestId('step-panel');
      expect.ok(await visible(panel), `the text step's panel opens: ${await pageText(page)}`);
      expect.ok(await visible(panel.getByTestId('send-write-ai-open').locator('xpath=..').getByTestId('merge-fields-open')), "the body's merge-field picker is still there, beside the box");
      await write(expect, h, page, 'send-write-ai', panel.getByTestId('send-write-ai-open'), 'Make it friendlier', WITH_MERGE, 'replace');
      await until(async () => ((await stepIn(h, expect, made.id, text.id))?.['body'] === WITH_MERGE ? true : null), 'the text body replaced, exactly');
      expect.ok((await panel.getByTestId('send-count').innerText()).includes(String(WITH_MERGE.length)), `the count follows the new body: ${await panel.getByTestId('send-count').innerText()}`);
      await page.goto((await h.browser()).path('Acme', `automation/workflows/${made.id}?step=${n.id}`));
      const notePanel = page.getByTestId('step-panel');
      expect.ok(await visible(notePanel.getByTestId('note-write-ai-open')), `the note step has the box: ${await pageText(page)}`);
      await write(expect, h, page, 'note-write-ai', notePanel.getByTestId('note-write-ai-open'), 'Say she prefers mornings', 'She prefers morning visits.', 'insert');
      await until(async () => ((await stepIn(h, expect, made.id, n.id))?.['body'] === 'Sent the reminder text.\n\nShe prefers morning visits.' ? true : null), "the note step's body, the answer after its words");
    } finally {
      await closing(page);
    }
    const published = await rest(h, USER).call('workflows.publish', { id: made.id });
    expect.ok(published.ok, `the workflow with drafted bodies publishes: ${JSON.stringify(published).slice(0, 300)}`);
  },

  "a workflow step's box with its tone list open: Shift F types nothing into the canvas, and Search does not open": async ({ h, expect }) => {
    const text = smsStep('Hi {{contact.first_name}}, your appointment is tomorrow.');
    const made = await draft(h, expect, fresh('Appointment reminder'), manual([text]));
    let page: BrowserPage | undefined;
    try {
      page = await opened(h, `automation/workflows/${made.id}?step=${text.id}`);
      const panel = page.getByTestId('step-panel');
      expect.ok(await visible(panel), `the text step's panel opens: ${await pageText(page)}`);
      await panel.getByTestId('send-write-ai-open').click({ timeout: WAIT });
      expect.ok(await visible(part(page, 'send-write-ai', 'panel')), 'the box opens');
      await part(page, 'send-write-ai', 'panel').getByRole('combobox', { name: 'Tone' }).click({ timeout: WAIT });
      const list = page.getByRole('listbox');
      expect.ok(await visible(list, 5_000), 'guard: the tone list is open');
      await page.keyboard.press('Shift+F');
      await pause(500);
      const search = page.getByTestId('canvas-search-input');
      expect.equal(await search.isVisible().catch(() => false), false, 'a key pressed in the tone list does not open the canvas Search behind the box');
    } finally {
      await closing(page);
    }
  },

  "a published workflow's step: Insert changes only its draft; the live version keeps the old body until the next publish": async ({ h, expect }) => {
    const text = smsStep('Hi {{contact.first_name}}, your appointment is tomorrow.');
    const made = await draft(h, expect, fresh('Appointment reminder'), manual([text]));
    await publish(h, expect, made.id);
    const live = (await getWorkflow(h, expect, made.id)).liveVersion;
    expect.ok(live !== null, 'guard: the workflow is live');
    let page: BrowserPage | undefined;
    try {
      page = await opened(h, `automation/workflows/${made.id}?step=${text.id}`);
      const panel = page.getByTestId('step-panel');
      expect.ok(await visible(panel.getByTestId('send-write-ai-open')), `a live workflow's step has the box: ${await pageText(page)}`);
      await write(expect, h, page, 'send-write-ai', panel.getByTestId('send-write-ai-open'), 'Add a line about parking', 'Parking is free behind the clinic.', 'insert');
      const want = 'Hi {{contact.first_name}}, your appointment is tomorrow.\n\nParking is free behind the clinic.';
      await until(async () => ((await stepIn(h, expect, made.id, text.id))?.['body'] === want ? true : null), "the draft's body saved");
    } finally {
      await closing(page);
    }
    const now = await getWorkflow(h, expect, made.id);
    expect.equal([now.liveVersion, now.hasDraftChanges], [live, true], 'the live version is unchanged and the draft has changes');
    const version = await rest(h, USER).call('workflows.versions.get', { workflowId: made.id, number: live });
    const liveBody = version.ok ? JSON.stringify(version.data) : JSON.stringify(version);
    expect.ok(liveBody.includes('your appointment is tomorrow') && !liveBody.includes('Parking is free'), `the live version keeps the old body: ${liveBody.slice(0, 500)}`);
  },

  "a very long answer in a Contact's note: saved whole, or refused in plain words with the text kept in the box": async ({ h, expect }) => {
    const c = await patient(h, expect);
    const long = Array.from({ length: 1_200 }, (_, i) => `Line ${i + 1}: brush twice a day and floss.`).join('\n');
    expect.ok(long.length > 40_000, 'guard: the answer is very long');
    const page = await opened(h, `contacts/${c.id}`);
    try {
      const timeline = page.getByTestId('timeline').first();
      expect.ok(await visible(timeline), `the Contact's timeline shows: ${await pageText(page)}`);
      await write(expect, h, page, 'note-write-ai', timeline.getByTestId('note-write-ai-open'), 'Hygiene advice', long, 'insert');
      const input = timeline.getByTestId('note-input');
      expect.equal((await input.inputValue()).length, long.length, 'the whole answer goes in');
      await timeline.getByRole('button', { name: 'Add note' }).click({ timeout: WAIT });
      const outcome = await until(async () => {
        const kept = await input.inputValue();
        const problem = await timeline.locator('p.text-danger').first().innerText().catch(() => '');
        if (kept === '' ) return { saved: true, problem: '' };
        if (problem.trim() !== '') return { saved: false, problem };
        return null;
      }, 'the note saved or refused', 40_000).catch(async (e: unknown) => {
        const got = await rest(h, USER).call('records.timeline.list', { recordId: c.id, types: ['note'], limit: 5 });
        throw new Error(`${String(e)}; the box holds ${(await input.inputValue()).length} characters; the timeline reads ${JSON.stringify(got).slice(0, 400)}; the page says ${(await pageText(page as BrowserPage)).slice(0, 500)}`);
      });
      if (outcome.saved) {
        const got = await rest(h, USER).call('records.timeline.list', { recordId: c.id, types: ['note'], limit: 5 });
        const ids = got.ok ? (got.data as { entries: { refId: string | null }[] }).entries.map((e) => e.refId).filter((x): x is string => x !== null) : [];
        let body = '';
        for (const id of ids) {
          const one = await rest(h, USER).call('records.notes.get', { id });
          if (one.ok && (one.data as { body: string }).body.startsWith('Line 1:')) body = (one.data as { body: string }).body;
        }
        expect.equal(body.length, long.length, 'a note saved holds the whole answer');
      } else {
        expect.ok(!/internal|undefined|null|zod|\[object/i.test(outcome.problem) && outcome.problem.length < 300, `a refusal is in plain words: ${outcome.problem}`);
        expect.equal((await input.inputValue()).length, long.length, 'and the text stays in the box');
      }
    } finally {
      await closing(page);
    }
  },

  "a workflow step's Channel list open: Shift F does not open the canvas Search": async ({ h, expect }) => {
    const text = smsStep('Hi {{contact.first_name}}, your appointment is tomorrow.');
    const made = await draft(h, expect, fresh('Appointment reminder'), manual([text]));
    let page: BrowserPage | undefined;
    try {
      page = await opened(h, `automation/workflows/${made.id}?step=${text.id}`);
      const panel = page.getByTestId('step-panel');
      expect.ok(await visible(panel), `the text step's panel opens: ${await pageText(page)}`);
      await panel.getByTestId('send-account').click({ timeout: WAIT });
      expect.ok(await visible(page.getByRole('listbox'), 5_000), 'guard: the account list is open');
      await page.keyboard.press('Shift+F');
      await pause(500);
      expect.equal(await page.getByTestId('canvas-search-input').isVisible().catch(() => false), false, "a key pressed in a step's own list does not open the canvas Search");
    } finally {
      await closing(page);
    }
  },

  "a workflow step under a view-only Role shows neither the box nor the merge fields": async ({ h, expect }) => {
    const from = await sender(h, expect, CAST_SENDER);
    const mail = emailStep('Your cleaning', 'Hi {{contact.first_name}},', from.address);
    const made = await draft(h, expect, fresh('Cleaning reminder'), manual([mail, noteStep('Emailed')]));
    await withRole(h, USER, WORKFLOW_VIEW_ONLY, async () => {
      let page: BrowserPage | undefined;
      try {
        page = await opened(h, `automation/workflows/${made.id}?step=${mail.id}`);
        const panel = page.getByTestId('step-panel');
        expect.ok(await visible(panel), `the step's panel opens to read: ${await pageText(page)}`);
        expect.ok(await visible(panel.locator('textarea').first()), 'guard: the body shows');
        expect.equal(await panel.getByTestId('send-write-ai-open').count(), 0, 'no Write with AI box for a view-only Role');
        expect.equal(await panel.getByTestId('merge-fields-open').count(), 0, 'nor the merge fields');
      } finally {
        await closing(page);
      }
    });
  },

  "a Contact's note: the box asks by the Contact, Insert puts a hostile answer after the note's words, Add note saves it exactly and the timeline shows it as words": async ({ h, expect }) => {
    const c = await patient(h, expect);
    const page = await opened(h, `contacts/${c.id}`);
    const asks = asksOf(page);
    try {
      const timeline = page.getByTestId('timeline').first();
      expect.ok(await visible(timeline), `the Contact's timeline shows: ${await pageText(page)}`);
      const input = timeline.getByTestId('note-input');
      await input.fill('Called her today.');
      const answer = `She asked about whitening. ${HOSTILE}`;
      await write(expect, h, page, 'note-write-ai', timeline.getByTestId('note-write-ai-open'), 'Say she asked about whitening', answer, 'insert');
      const want = `Called her today.\n\n${answer}`;
      expect.equal(await input.inputValue(), want, 'Insert puts the answer after the words');
      const ask = asks.at(-1) ?? {};
      expect.equal([ask['recordId'], 'conversationId' in ask], [c.id, false], `the note's box asks by the Contact: ${JSON.stringify(ask)}`);
      await timeline.getByRole('button', { name: 'Add note' }).click({ timeout: WAIT });
      const saved = await until(async () => {
        const got = await rest(h, USER).call('records.timeline.list', { recordId: c.id, types: ['note'], limit: 5 });
        if (!got.ok) return null;
        const notes = (got.data as { entries: { refId: string | null }[] }).entries;
        for (const e of notes) {
          if (!e.refId) continue;
          const one = await rest(h, USER).call('records.notes.get', { id: e.refId });
          if (one.ok && (one.data as { body: string }).body.includes('__xss=1')) return (one.data as { body: string }).body;
        }
        return null;
      }, 'the note saved');
      expect.equal(saved, want, 'the note keeps the answer exactly, as words');
      const entry = timeline.getByTestId('timeline-entry').filter({ hasText: 'window.__xss=1' }).first();
      expect.ok(await visible(entry), `the timeline shows the note's words: ${await pageText(page)}`);
      expect.equal(await timeline.locator('script, img[src="x"], b').count(), 0, 'no element is made of the answer');
      expect.equal(await xss(page), null, 'nothing the model wrote ran');
    } finally {
      await closing(page);
    }
  },

  "a custom object's note: the box asks with no Record": async ({ h, expect }) => {
    await funded(h, expect);
    const o = await properties(h, expect);
    const r = await property(h, expect, o, '14 Harbour Road');
    const page = await opened(h, `objects/${r.id}`);
    const asks = asksOf(page);
    try {
      const timeline = page.getByTestId('timeline').first();
      expect.ok(await visible(timeline), `the Record's timeline shows: ${await pageText(page)}`);
      await write(expect, h, page, 'note-write-ai', timeline.getByTestId('note-write-ai-open'), 'Note the viewing on Saturday', 'Viewing booked for Saturday morning.', 'insert');
      expect.equal(await timeline.getByTestId('note-input').inputValue(), 'Viewing booked for Saturday morning.', 'Insert fills the empty note');
      const ask = asks.at(-1) ?? {};
      expect.equal(['recordId' in ask, ask['action']], [false, 'draft'], `the ask names no Record: ${JSON.stringify(ask)}`);
    } finally {
      await closing(page);
    }
  },

  "a snippet's body: the box and the merge fields sit together, Escape closes only the box, Insert goes after the words, and Save keeps a hostile answer and a merge field exactly": async ({ h, expect }) => {
    await funded(h, expect);
    const page = await opened(h, 'conversations/snippets', ACME_ADMIN);
    try {
      await page.getByTestId('snippet-new').click({ timeout: WAIT });
      const body = page.getByTestId('snippet-body');
      expect.ok(await visible(body), `the snippet dialog opens: ${await pageText(page)}`);
      const name = fresh('Cleaning reminder');
      await page.getByTestId('snippet-name').fill(name);
      await body.fill('Hi {{contact.first_name}},');
      expect.ok(await visible(page.getByTestId('merge-fields-open')), 'the merge-field picker is still there');
      await page.getByTestId('snippet-write-ai-open').click({ timeout: WAIT });
      expect.ok(await visible(part(page, 'snippet-write-ai', 'panel')), 'the panel opens inside the dialog');
      await part(page, 'snippet-write-ai', 'box-input').pressSequentially('Remind them', { delay: 10 });
      expect.equal(await part(page, 'snippet-write-ai', 'box-input').inputValue(), 'Remind them', 'typing in the box inside the dialog works');
      await page.keyboard.press('Escape');
      expect.ok(await hidden(part(page, 'snippet-write-ai', 'panel'), 5_000), 'Escape closes the panel');
      expect.ok(await visible(body, 2_000), 'and the dialog stays, with its words');
      expect.equal(await body.inputValue(), 'Hi {{contact.first_name}},', 'the body is kept');
      const answer = `${WITH_MERGE}\n${HOSTILE}`;
      await write(expect, h, page, 'snippet-write-ai', page.getByTestId('snippet-write-ai-open'), 'Remind them of the cleaning', answer, 'insert');
      const want = `Hi {{contact.first_name}},\n\n${answer}`;
      expect.equal(await body.inputValue(), want, 'Insert puts the answer after the words');
      expect.equal(await xss(page), null, 'nothing the model wrote ran');
      await page.getByTestId('snippet-save').click({ timeout: WAIT });
      const saved = await until(async () => {
        const got = await rest(h, ACME_ADMIN).call('conversations.snippets.list', {});
        const one = got.ok ? (got.data as { snippets: { name: string; body: string }[] }).snippets.find((x) => x.name === name) : undefined;
        return one ?? null;
      }, 'the snippet saved').catch(async (e: unknown) => {
        throw new Error(`${String(e)}; the page says ${await pageText(page)}`);
      });
      expect.equal(saved.body, want, 'the snippet keeps the body exactly, merge fields and markup as words');
      const row = page.getByTestId('snippet').filter({ hasText: name });
      expect.ok(await visible(row), 'the snippet is listed');
      expect.equal(await page.getByTestId('settings-snippets').locator('script, img[src="x"], b').count(), 0, 'no element is made of the answer in the list');
    } finally {
      await closing(page);
    }
  },

  "a staff community post: the box sits beside the post's options, a hostile answer is posted exactly and shows as words": async ({ h, expect }) => {
    await funded(h, expect);
    const group = await community(h, expect, 'Bayside Dental patients');
    const channel = group.channels[0]?.id;
    expect.ok(channel, 'guard: the group has a channel');
    const page = await opened(h, `memberships/communities/${group.id}`);
    try {
      const composer = page.getByTestId('post-composer');
      expect.ok(await visible(composer), `the post composer shows: ${await pageText(page)}`);
      expect.ok(await visible(composer.locator('#post-email')), 'the email option is still there');
      const answer = `Flossing tips for this week. ${HOSTILE}`;
      await write(expect, h, page, 'community-post-write-ai', composer.getByTestId('community-post-write-ai-open'), 'A post about flossing', answer, 'insert');
      expect.equal(await composer.getByTestId('post-body').inputValue(), answer, 'Insert fills the empty post');
      expect.equal(await xss(page), null, 'nothing the model wrote ran');
      await composer.getByTestId('post-send').click({ timeout: WAIT });
      const saved = await until(async () => {
        const got = await rest(h, USER).call('memberships.posts.list', { channelId: channel, limit: 10 });
        const one = got.ok ? (got.data as { posts: { body: string }[] }).posts.find((x) => x.body.includes('__xss=1')) : undefined;
        return one ?? null;
      }, 'the post saved');
      expect.equal(saved.body, answer, 'the post keeps the answer exactly');
      const feed = page.getByTestId('posts-feed');
      expect.ok(await visible(feed.getByText('window.__xss=1', { exact: false }).first()), `the feed shows the post's words: ${await pageText(page)}`);
      expect.equal(await feed.locator('script, img[src="x"], b').count(), 0, 'no element is made of the answer');
      expect.equal(await xss(page), null, 'nothing ran');
    } finally {
      await closing(page);
    }
  },
};

export default checks;
