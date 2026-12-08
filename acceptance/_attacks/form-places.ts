// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { lacking } from '../_support/platform.ts';
import { BIRCH_ADMIN, M, USER, community, done, member, named, portalOf, refused, rest, withRole, type SignedIn } from '../_support/memberships.ts';
import * as MK from '../contracts/marketing.ts';
import { ada as reviewAda, ask, readyToAsk } from '../reputation/helpers.ts';

const WAIT = 30_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Locator = ReturnType<BrowserPage['getByTestId']>;
interface El {
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): ArrayLike<{ textContent: string | null }>;
  textContent: string | null;
}

const words = async (page: BrowserPage): Promise<string> => ((await page.locator('body').textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').slice(0, 900);
const shows = (part: Locator, ms = WAIT): Promise<boolean> => part.first().waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);

function problemsIn(scope: Locator): Promise<Record<string, string>> {
  return scope.locator('[data-testid^="question-"]').evaluateAll((els) => {
    const out: Record<string, string> = {};
    for (const el of els as unknown as El[]) {
      const alerts = Array.from(el.querySelectorAll('[role="alert"]')).map((a) => (a.textContent ?? '').trim());
      if (alerts.length > 0) out[(el.getAttribute('data-testid') ?? '').replace(/^question-/, '')] = alerts.join(' | ');
    }
    return out;
  });
}

const questionKeys = (scope: Locator): Promise<string[]> => scope.locator('[data-testid^="question-"]').evaluateAll((els) => (els as unknown as El[]).map((e) => (e.getAttribute('data-testid') ?? '').replace(/^question-/, '')));

async function tile(scope: Locator, key: string, option: string): Promise<void> {
  await scope.getByTestId(`question-${key}`).locator('label').filter({ hasText: option }).first().click({ timeout: WAIT });
}

function refusedAt(expect: Expect, outcome: Outcome, path: string, what: string): string {
  expect.ok(!outcome.ok, `${what}: expected a refusal at ${path}, got ${JSON.stringify(outcome).slice(0, 300)}`);
  if (outcome.ok) return '';
  const at = (outcome.error.fields ?? []).find((f) => f.path === path);
  expect.ok(outcome.error.code === 'invalid_input' && at !== undefined, `${what}: expected invalid_input at ${path}, got ${JSON.stringify(outcome.error).slice(0, 500)}`);
  return at?.message ?? '';
}

type Group = Awaited<ReturnType<typeof community>>;
type Rows = { question: string; answer: string }[];

const WHY = 'Why do you want to join?';
const HEARD = 'How did you hear about the studio?';
const LEVEL = 'How long have you practised?';
const LEVELS = ['Under a year', 'One to five years', 'Longer'];
const EXTRAS = 'Which classes interest you?';
const CLASSES = ['Morning flow', 'Yin', 'Breathwork'];

const STUDIO_QUESTIONS = [
  { key: 'why', label: WHY, type: 'text' as const, required: true, multiline: true },
  { key: 'level', label: LEVEL, type: 'choice' as const, required: true, options: LEVELS },
  { key: 'extras', label: EXTRAS, type: 'checkbox' as const, required: false, options: CLASSES },
];

async function askingGroup(h: Harness, expect: Expect, name: string, questions: NonNullable<NonNullable<Parameters<typeof community>[3]>['questions']> = STUDIO_QUESTIONS, policy: 'request' | 'open' | 'invite' = 'request'): Promise<Group> {
  const made = await community(h, expect, name, { joinPolicy: policy, questions });
  await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: made.id, listed: true }, `listing '${name}' in the portal`);
  return done(expect, rest(h, USER), M.CommunitiesGet, { id: made.id }, `reading '${name}'`);
}

async function keptQuestions(h: Harness, id: string): Promise<unknown> {
  const { rows } = await h.pools.admin.query<{ q: unknown }>("SELECT data->'questions' AS q FROM membership_objects WHERE id = $1", [id]);
  return rows[0]?.q ?? null;
}

async function keepAsWords(h: Harness, id: string, list: readonly string[]): Promise<void> {
  await h.pools.admin.query("UPDATE membership_objects SET data = jsonb_set(data, '{questions}', $2::jsonb) WHERE id = $1", [id, JSON.stringify(list)]);
}

async function staffRows(h: Harness, expect: Expect, id: string, status: 'requested' | 'active' = 'requested'): Promise<Record<string, Rows>> {
  const out = await done(expect, rest(h, USER), M.CommunitiesMembers, { id, status }, 'reading the requests');
  return Object.fromEntries(out.members.map((m) => [m.contactId, m.answers]));
}

async function versionOf(h: Harness, expect: Expect, id: string): Promise<number> {
  return (await done(expect, rest(h, USER), M.CommunitiesGet, { id }, 'reading the group')).version;
}

async function memberGroups(h: Harness, expect: Expect, m: SignedIn): Promise<BrowserPage> {
  const slug = (await portalOf(h, expect)).slug;
  const page = await (await h.browser()).page({ member: { contactId: m.contact.id, portal: slug, subject: m.subject }, subAccount: 'Acme' });
  await page.goto(`/portal/${slug}/communities`);
  return page;
}

async function openAsk(page: BrowserPage, name: string): Promise<Locator> {
  const row = page.getByTestId('member-group-to-join').filter({ hasText: name });
  await row.getByTestId('member-group-ask').click({ timeout: 60_000 });
  const dialog = page.getByTestId('member-group-ask-dialog');
  await dialog.waitFor({ state: 'visible', timeout: WAIT });
  return dialog;
}

async function groupSettings(h: Harness, id: string, who = USER): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: 'Acme' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(browser.path('Acme', `memberships/communities/${id}?section=settings`));
  await page.getByTestId('group-settings').waitFor({ state: 'visible', timeout: 60_000 });
  return page;
}

function editorCards(page: BrowserPage): Promise<{ key: string; name: string }[]> {
  return page
    .getByTestId('group-questions')
    .locator(':scope > li')
    .evaluateAll((items) =>
      (items as unknown as (El & { querySelector(s: string): { textContent: string | null } | null })[]).map((li) => ({
        key: li.getAttribute('data-field-key') ?? '',
        name: (li.querySelector('[data-testid="field-toggle"] span.truncate')?.textContent ?? '').trim(),
      })),
    );
}

const shapeOf = (fields: readonly { label: string; type: string; required?: boolean | undefined; options?: string[] | undefined }[]) => fields.map((f) => ({ label: f.label, type: f.type, required: f.required === true, options: f.options ?? null }));

const communityChecks: AttackChecks = {
  async 'an old list of words reads as required text questions, round trips unchanged, and takes answers by order and by key'({ h, expect }) {
    const group = await askingGroup(h, expect, 'Sunrise circle', [WHY]);
    await keepAsWords(h, group.id, [WHY, HEARD]);
    const read = await done(expect, rest(h, USER), M.CommunitiesGet, { id: group.id }, 'reading the group kept as words');
    expect.equal(read.questions, [WHY, HEARD], 'questions are its words, in order');
    expect.equal(read.fields, [
      { key: 'q1', label: WHY, type: 'text', required: true, multiline: true },
      { key: 'q2', label: HEARD, type: 'text', required: true, multiline: true },
    ], 'fields read each as a required text question keyed by its place');
    const before = await versionOf(h, expect, group.id);
    await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: group.id, questions: [WHY, HEARD] }, 'sending the same words back');
    await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: group.id, questions: read.fields }, 'sending its fields back');
    expect.equal(await versionOf(h, expect, group.id), before, 'neither save changes the group');
    expect.equal(await keptQuestions(h, group.id), [WHY, HEARD], 'it is still kept as its words');

    const ada = await member(h, expect, 'Ada Lovelace');
    const bob = await member(h, expect, 'Bob');
    const portal = expect.done<{ groupsToJoin: { id: string; questions?: unknown; fields?: unknown }[] }>(await ada.d.call('memberships.portal.home', {}), 'Ada opening her portal home');
    const offered = portal.groupsToJoin.find((g) => g.id === group.id);
    expect.equal([offered?.questions, offered?.fields], [read.questions, read.fields], 'the portal home offers the group with its words and its fields');
    await done(expect, ada.d, M.CommunitiesJoin, { id: group.id, answers: ['To slow down after work', 'A friend from my office'] }, 'Ada asking with answers in order, as an old client sends them');
    await done(expect, bob.d, M.CommunitiesJoin, { id: group.id, answers: { q2: 'The poster at the café', q1: 'My back needs it' } }, 'Bob asking with answers by key');
    const rows = await staffRows(h, expect, group.id);
    expect.equal(rows[ada.contact.id], [{ question: WHY, answer: 'To slow down after work' }, { question: HEARD, answer: 'A friend from my office' }], "staff read Ada's answers, one question per row");
    expect.equal(rows[bob.contact.id], [{ question: WHY, answer: 'My back needs it' }, { question: HEARD, answer: 'The poster at the café' }], "and Bob's, each under its own question");
  },

  async 'join refuses a missing required answer, an unknown option and an unknown key at answers.<key>, and staff read each answer'({ h, expect }) {
    const group = await askingGroup(h, expect, 'Studio mornings');
    const ada = await member(h, expect, 'Ada Lovelace');
    const join = (answers: unknown) => ada.d.call('memberships.communities.join', { id: group.id, ...(answers === undefined ? {} : { answers }) });
    refusedAt(expect, await join(undefined), 'answers.why', 'asking with no answers');
    refusedAt(expect, await join({ why: 'To breathe', level: '' }), 'answers.level', 'asking with the required choice empty');
    refusedAt(expect, await join({ why: 'To breathe', level: 'Ten years at least' }), 'answers.level', 'asking with an option the question does not have');
    refusedAt(expect, await join({ why: 'To breathe', level: 'Longer', extras: ['Yin', 'Hot yoga'] }), 'answers.extras', 'ticking a box the question does not have');
    refusedAt(expect, await join({ why: 'To breathe', level: 'Longer', isHost: 'yes' }), 'answers.isHost', 'answering a key the group does not ask');
    refusedAt(expect, await join(['To breathe']), 'answers.level', 'answering by order, the required choice left out');
    expect.equal(await staffRows(h, expect, group.id), {}, 'no refused ask is kept');
    await done(expect, ada.d, M.CommunitiesJoin, { id: group.id, answers: { why: '  To breathe better  ', level: 'longer', extras: ['Yin', 'Morning flow'] } }, 'Ada asking with every answer');
    const rows = await staffRows(h, expect, group.id);
    expect.equal(rows[ada.contact.id], [
      { question: WHY, answer: 'To breathe better' },
      { question: LEVEL, answer: 'Longer' },
      { question: EXTRAS, answer: 'Yin, Morning flow' },
    ], 'staff read her words trimmed, the choice and the boxes as the questions spell them');
    const bob = await member(h, expect, 'Bob');
    await done(expect, bob.d, M.CommunitiesJoin, { id: group.id, answers: ['Stretching', 'Under a year'] }, 'Bob answering by order, as an old client does');
    expect.equal((await staffRows(h, expect, group.id))[bob.contact.id], [
      { question: WHY, answer: 'Stretching' },
      { question: LEVEL, answer: 'Under a year' },
      { question: EXTRAS, answer: '' },
    ], "staff read Bob's answers by their order, the optional boxes empty");
  },

  async 'a staff save keeps each question whole and refuses eleven questions, a choice with no option and two questions with one key'({ h, expect }) {
    const group = await askingGroup(h, expect, 'Studio evenings');
    expect.equal(group.fields, STUDIO_QUESTIONS, 'the questions read back as set, key, type, required and options');
    const update = (questions: unknown) => rest(h, USER).call('memberships.communities.update', { id: group.id, questions });
    const eleven = Array.from({ length: 11 }, (_, i) => `Question ${i + 1} for the studio`);
    expect.refused(await update(eleven), 'invalid_input', 'eleven questions');
    refusedAt(expect, await update([{ key: 'level', label: LEVEL, type: 'choice', required: true, options: [] }]), 'questions.0.options', 'a choice with no option');
    refusedAt(expect, await update([STUDIO_QUESTIONS[0], { ...STUDIO_QUESTIONS[0], label: 'Again?' }]), 'questions.1.key', 'two questions with one key');
    expect.equal((await done(expect, rest(h, USER), M.CommunitiesGet, { id: group.id }, 'reading the group')).fields, STUDIO_QUESTIONS, 'no refused save changes the questions');
    const ten = Array.from({ length: 10 }, (_, i) => `Question ${i + 1} for the studio`);
    const saved = await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: group.id, questions: ten }, 'ten questions in words');
    expect.equal(saved.fields.length, 10, 'ten questions are kept');
  },

  async "another Sub-account's group is not found, and a group a Member cannot join takes no answers"({ h, expect }) {
    const group = await askingGroup(h, expect, 'Studio private');
    const missing = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const asMissing = async (theirs: Outcome, none: Outcome, what: string) => {
      expect.ok(!theirs.ok, `${what}: expected a refusal, got ${JSON.stringify(theirs).slice(0, 300)}`);
      expect.equal(theirs, none, `${what}: exactly as for a group that never existed`);
    };
    await asMissing(await birch.call('memberships.communities.get', { id: group.id }), await birch.call('memberships.communities.get', { id: missing }), "Birch's Admin reading Acme's group");
    await asMissing(await birch.call('memberships.communities.update', { id: group.id, questions: ['Birch was here?'] }), await birch.call('memberships.communities.update', { id: missing, questions: ['Birch was here?'] }), "Birch's Admin changing its questions");
    const zyg = await member(h, expect, 'Zygmunt', { subAccount: 'Birch' });
    const full = { why: 'Curious', level: 'Longer' };
    await asMissing(await zyg.d.call('memberships.communities.join', { id: group.id, answers: full }), await zyg.d.call('memberships.communities.join', { id: missing, answers: full }), "a Birch Member asking to join Acme's group");

    const hidden = await community(h, expect, 'Back office group', { joinPolicy: 'request', questions: STUDIO_QUESTIONS });
    const invite = await askingGroup(h, expect, 'Teachers only', STUDIO_QUESTIONS, 'invite');
    const banned = await askingGroup(h, expect, 'Loud room');
    const ada = await member(h, expect, 'Ada Lovelace');
    await done(expect, rest(h, USER), M.BansCreate, { communityId: banned.id, contactId: ada.contact.id }, "banning Ada from 'Loud room'");
    await asMissing(await ada.d.call('memberships.communities.join', { id: hidden.id, answers: full }), await ada.d.call('memberships.communities.join', { id: missing, answers: full }), 'Ada answering an unlisted group');
    await asMissing(await ada.d.call('memberships.communities.join', { id: banned.id, answers: full }), await ada.d.call('memberships.communities.join', { id: missing, answers: full }), 'Ada answering a group she was banned from');
    refused(expect, await ada.d.call('memberships.communities.join', { id: invite.id, answers: full }), 'forbidden', 'Ada answering a group that takes Members by invitation only');
    for (const g of [hidden, invite]) expect.equal(await staffRows(h, expect, g.id), {}, `'${g.name}' keeps no request of hers`);
    expect.equal(group.version, await versionOf(h, expect, group.id), "Acme's group is unchanged");
  },

  async 'without Memberships edit the questions cannot change, through the tools or the editor'({ h, expect }) {
    const group = await askingGroup(h, expect, 'Studio weekends');
    const page = await groupSettings(h, group.id);
    try {
      expect.equal((await editorCards(page)).map((c) => c.name), [WHY, LEVEL, EXTRAS], `the editor shows the three questions as cards (${await words(page)})`);
      await page.getByTestId('group-questions').locator(':scope > li').nth(0).getByTestId('field-toggle').click({ timeout: WAIT });
      await page.getByTestId('group-question-label-0').fill('What brings you to the studio?', { timeout: WAIT });
      await withRole(h, USER, lacking('memberships', ['edit']), async () => {
        refused(expect, await rest(h, USER).call('memberships.communities.update', { id: group.id, questions: [WHY] }), 'forbidden', 'the same change through REST');
        await page.getByTestId('group-save').click({ timeout: WAIT });
        expect.ok(await shows(page.getByText('That did not save')), `the editor says the save was refused (${await words(page)})`);
      });
      expect.equal(await page.getByTestId('group-question-label-0').inputValue(), 'What brings you to the studio?', 'the change stays on screen');
      expect.equal((await done(expect, rest(h, USER), M.CommunitiesGet, { id: group.id }, 'reading the group')).fields, STUDIO_QUESTIONS, 'the questions are unchanged');
    } finally {
      await page.context().close();
    }
  },

  async 'the staff editor opens old words as cards, and adds, saves and reloads text, choice and checkbox questions'({ h, expect }) {
    const group = await askingGroup(h, expect, 'Studio lunchtime', [WHY]);
    await keepAsWords(h, group.id, [WHY, HEARD]);
    const page = await groupSettings(h, group.id);
    try {
      expect.equal(await editorCards(page), [{ key: 'q1', name: WHY }, { key: 'q2', name: HEARD }], `a group kept as words opens as its two cards (${await words(page)})`);
      expect.ok(await page.getByTestId('group-save').isDisabled(), 'with nothing to save');
      const add = async (type: 'text' | 'choice' | 'checkbox', label: string, options?: readonly string[]) => {
        const at = (await editorCards(page)).length;
        await page.getByTestId('group-question-add').click({ timeout: WAIT });
        await page.getByTestId(`group-question-add-${type}`).click({ timeout: WAIT });
        await page.getByTestId(`group-question-label-${at}`).fill(label, { timeout: WAIT });
        if (options) await page.getByTestId(`group-question-${at}`).getByTestId('field-options').fill(options.join('\n'), { timeout: WAIT });
      };
      await add('choice', LEVEL, LEVELS);
      await add('checkbox', EXTRAS, CLASSES);
      await add('text', 'Any injuries we should know about?');
      await page.getByTestId('group-save').click({ timeout: WAIT });
      await page.getByTestId('group-save').waitFor({ state: 'attached', timeout: WAIT });
      const saved = async () => (await done(expect, rest(h, USER), M.CommunitiesGet, { id: group.id }, 'reading the group')).fields;
      for (let i = 0; i < 20 && (await saved()).length !== 5; i++) await sleep(500);
      const expected = [
        { label: WHY, type: 'text', required: true, options: null },
        { label: HEARD, type: 'text', required: true, options: null },
        { label: LEVEL, type: 'choice', required: true, options: LEVELS },
        { label: EXTRAS, type: 'checkbox', required: true, options: CLASSES },
        { label: 'Any injuries we should know about?', type: 'text', required: true, options: null },
      ];
      const fields = await saved();
      expect.equal(shapeOf(fields), expected, `the save keeps every question as set, in order, required by default (${await words(page)})`);
      expect.equal(fields.slice(0, 2).map((f) => f.key), ['q1', 'q2'], 'the old questions keep their keys');
      await page.reload();
      await page.getByTestId('group-settings').waitFor({ state: 'visible', timeout: 60_000 });
      expect.equal((await editorCards(page)).map((c) => c.name), expected.map((e) => e.label), 'a reload shows the same cards');
    } finally {
      await page.context().close();
    }
  },

  async "the Member's join dialog holds required questions, sends every answer, and shows a server refusal at its question"({ h, expect }) {
    const name = named('Studio sunrise');
    const group = await askingGroup(h, expect, name);
    const ada = await member(h, expect, 'Ada Lovelace');
    const page = await memberGroups(h, expect, ada);
    try {
      const dialog = await openAsk(page, group.name);
      expect.equal(await questionKeys(dialog), ['why', 'level', 'extras'], `the dialog asks the three questions (${await words(page)})`);
      expect.equal([await dialog.getByRole('textbox', { name: new RegExp(`^${WHY.replace('?', '\\?')}`) }).count(), await dialog.getByRole('radio').count(), await dialog.getByRole('checkbox').count()], [1, 3, 3], 'words in a box, the choice as three radios, the classes as three boxes');
      await dialog.getByTestId('member-group-ask-send').click({ timeout: WAIT });
      await sleep(800);
      expect.equal(await problemsIn(dialog), { why: 'This is required.', level: 'This is required.' }, `Send with the required questions empty says so at each (${await words(page)})`);
      expect.equal(await staffRows(h, expect, group.id), {}, 'and sends nothing');
      await dialog.getByRole('textbox', { name: new RegExp(`^${WHY.replace('?', '\\?')}`) }).fill('  To find calm before work  ');
      await tile(dialog, 'level', 'One to five years');
      await tile(dialog, 'extras', 'Breathwork');
      await tile(dialog, 'extras', 'Yin');
      await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: group.id, questions: STUDIO_QUESTIONS.map((q) => (q.key === 'level' ? { ...q, options: ['Under a year', 'Longer'] } : q)) }, 'dropping an option');
      await dialog.getByTestId('member-group-ask-send').click({ timeout: WAIT });
      const refusedShown = await shows(dialog.getByTestId('question-level').getByRole('alert'));
      const problems = await problemsIn(dialog);
      expect.ok(refusedShown && Object.keys(problems).join() === 'level' && problems['level'] !== 'This is required.', `the server's refusal at answers.level shows under that question alone (${JSON.stringify(problems)}; ${await words(page)})`);
      await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: group.id, questions: STUDIO_QUESTIONS }, 'putting the option back');
      await dialog.getByTestId('member-group-ask-send').click({ timeout: WAIT });
      await dialog.waitFor({ state: 'hidden', timeout: WAIT }).catch(() => undefined);
      let rows: Record<string, Rows> = {};
      for (let i = 0; i < 20 && rows[ada.contact.id] === undefined; i++) {
        rows = await staffRows(h, expect, group.id);
        if (rows[ada.contact.id] === undefined) await sleep(500);
      }
      expect.equal(rows[ada.contact.id], [
        { question: WHY, answer: 'To find calm before work' },
        { question: LEVEL, answer: 'One to five years' },
        { question: EXTRAS, answer: 'Breathwork, Yin' },
      ], `the request reaches staff with every answer (${await words(page)})`);
    } finally {
      await page.context().close();
    }
  },

  async "a group kept as words asks its questions in the Member's dialog, and staff read the answers"({ h, expect }) {
    const group = await askingGroup(h, expect, 'Sunset circle', [WHY]);
    await keepAsWords(h, group.id, [WHY, HEARD]);
    const ada = await member(h, expect, 'Ada Lovelace');
    const page = await memberGroups(h, expect, ada);
    try {
      const dialog = await openAsk(page, group.name);
      expect.equal(await questionKeys(dialog), ['q1', 'q2'], `the dialog asks both questions (${await words(page)})`);
      await dialog.getByTestId('question-q1').locator('textarea, input').first().fill('To stretch after running');
      await dialog.getByTestId('member-group-ask-send').click({ timeout: WAIT });
      await sleep(800);
      expect.equal(await problemsIn(dialog), { q2: 'This is required.' }, 'the second question is required, as it always was');
      await dialog.getByTestId('question-q2').locator('textarea, input').first().fill('A flyer at the gym');
      await dialog.getByTestId('member-group-ask-send').click({ timeout: WAIT });
      await dialog.waitFor({ state: 'hidden', timeout: WAIT }).catch(() => undefined);
      let rows: Record<string, Rows> = {};
      for (let i = 0; i < 20 && rows[ada.contact.id] === undefined; i++) {
        rows = await staffRows(h, expect, group.id);
        if (rows[ada.contact.id] === undefined) await sleep(500);
      }
      expect.equal(rows[ada.contact.id], [{ question: WHY, answer: 'To stretch after running' }, { question: HEARD, answer: 'A flyer at the gym' }], 'staff read both answers');
      expect.equal(await keptQuestions(h, group.id), [WHY, HEARD], 'the group is still kept as its words');
    } finally {
      await page.context().close();
    }
  },

  async 'a choice question sent back as its words keeps its key, type and options when a new question comes first'({ h, expect }) {
    const group = await askingGroup(h, expect, 'Studio levels', [{ key: 'q1', label: LEVEL, type: 'choice', required: true, options: LEVELS }]);
    const saved = await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: group.id, questions: [WHY, LEVEL] }, 'adding a question in words before the choice, sending the choice as its words');
    expect.equal(saved.fields[1], { key: 'q1', label: LEVEL, type: 'choice', required: true, options: LEVELS }, 'the choice keeps its key, type and options');
  },

  async "the join dialog says a refusal at a question it does not show"({ h, expect }) {
    const group = await askingGroup(h, expect, 'Studio dusk', [STUDIO_QUESTIONS[0] as (typeof STUDIO_QUESTIONS)[number]]);
    const ada = await member(h, expect, 'Ada Lovelace');
    const page = await memberGroups(h, expect, ada);
    try {
      const dialog = await openAsk(page, group.name);
      await dialog.getByTestId('question-why').locator('textarea, input').first().fill('To find calm');
      await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: group.id, questions: [STUDIO_QUESTIONS[0] as (typeof STUDIO_QUESTIONS)[number], { key: 'mat', label: 'Do you need a mat?', type: 'choice', required: true, options: ['Yes', 'No'] }] }, 'adding a required question');
      await dialog.getByTestId('member-group-ask-send').click({ timeout: WAIT });
      await sleep(2_000);
      const text = (await dialog.textContent()) ?? '';
      const open = await dialog.isVisible();
      expect.ok(open && /mat/i.test(text), `the dialog stays open and names the question it was refused at (open: ${open}; it says: ${text.replace(/\s+/g, ' ').slice(0, 400)})`);
    } finally {
      await page.context().close();
    }
  },
};

const FRENCH_RULES = (vatRequired = false) => ({
  fields: [
    { key: 'siret', label: 'SIRET number', description: 'The 14 digits of your establishment number.', required: true, pattern: '^\\d{14}$' },
    { key: 'legal_form', label: 'Legal form', description: '', required: true, choices: ['SA', 'SARL', 'SAS'] },
    { key: 'vat', label: 'VAT number', description: 'FR, then 11 digits.', required: vatRequired, pattern: 'FR\\d{11}' },
    { key: 'business_name', label: 'Business name', description: '', required: true },
  ],
  documents: [],
  nameField: 'business_name',
  addressIn: 'FR',
});

const ADDRESS = { lines: ['12 rue des Martyrs'], city: 'Paris', region: null, postalCode: '75009', country: 'FR' };

type BundleOut = { id: string; details?: Record<string, string>; country: string; numberType: string; status: string };

async function bundlesOf(h: Harness, expect: Expect): Promise<BundleOut[]> {
  return expect.done<{ bundles: BundleOut[] }>(await rest(h, 'Acme Admin').call('regulatory-bundles.list', { country: 'FR', limit: 100 }), 'listing the bundles').bundles;
}

async function bundleDialog(h: Harness): Promise<{ page: BrowserPage; form: Locator }> {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(browser.path('Acme', 'settings/phone-registration'));
  await page.getByTestId('bundle-add').click({ timeout: 60_000 });
  const form = page.getByTestId('bundle-form');
  await form.waitFor({ state: 'visible', timeout: WAIT });
  await page.locator('#bundle-country').click({ timeout: WAIT });
  await page.keyboard.type('France');
  await page.getByRole('option', { name: /France/ }).first().click({ timeout: WAIT });
  await form.getByTestId('question-siret').waitFor({ state: 'visible', timeout: WAIT });
  await page.getByTestId('bundle-business').fill('Boulangerie Martin');
  await page.getByTestId('bundle-street').fill(ADDRESS.lines.join('\n'));
  await page.locator('#bundle-city').fill(ADDRESS.city);
  await page.locator('#bundle-postal').fill(ADDRESS.postalCode);
  return { page, form };
}

const regulatoryChecks: AttackChecks = {
  async "the bundle form asks the carrier's details, holds required and patterned ones, and files them whole"({ h, expect }) {
    h.fakes.carrier.regulation('FR', 'local', FRENCH_RULES());
    const before = (await bundlesOf(h, expect)).length;
    const { page, form } = await bundleDialog(h);
    try {
      const seen = {
        keys: await questionKeys(form),
        radios: await form.getByTestId('question-legal_form').getByRole('radio').count(),
        help: ((await form.getByTestId('question-siret').textContent()) ?? '').includes('The 14 digits of your establishment number.'),
        starred: (await form.getByTestId('question-siret').locator('label').first().textContent())?.includes('*') ?? false,
      };
      expect.equal(seen, { keys: ['siret', 'legal_form', 'vat'], radios: 3, help: true, starred: true }, `the carrier's details as questions, its name asked apart (${await words(page)})`);
      await page.getByTestId('bundle-submit').click({ timeout: WAIT });
      await sleep(800);
      expect.equal(await problemsIn(form), { siret: 'This is required.', legal_form: 'This is required.' }, 'Send with the required details empty says so at each');
      await form.getByLabel(/^SIRET number/).fill('7520 0123');
      await tile(form, 'legal_form', 'SARL');
      await form.getByLabel(/^VAT number/).fill('FR1234');
      await page.getByTestId('bundle-submit').click({ timeout: WAIT });
      await sleep(800);
      expect.equal(await problemsIn(form), { siret: "This doesn't match the format.", vat: "This doesn't match the format." }, 'answers outside their patterns are held at each');
      expect.equal((await bundlesOf(h, expect)).length, before, 'and nothing is filed');
      await form.getByLabel(/^SIRET number/).fill(' 75200123400019 ');
      await form.getByLabel(/^VAT number/).fill('FR12752001234');
      await page.getByTestId('bundle-submit').click({ timeout: WAIT });
      await form.waitFor({ state: 'hidden', timeout: WAIT }).catch(() => undefined);
      let bundles = await bundlesOf(h, expect);
      for (let i = 0; i < 20 && bundles.length === before; i++) {
        await sleep(500);
        bundles = await bundlesOf(h, expect);
      }
      const made = bundles.find((b) => b.numberType === 'local' && b.details?.['siret'] === '75200123400019');
      expect.equal(made?.details, { siret: '75200123400019', legal_form: 'SARL', vat: 'FR12752001234' }, `the bundle keeps every detail as typed, trimmed (${await words(page)})`);
    } finally {
      await page.context().close();
    }
  },

  async "the carrier's refusal at details.<key> shows under its question"({ h, expect }) {
    h.fakes.carrier.regulation('FR', 'local', FRENCH_RULES());
    const before = (await bundlesOf(h, expect)).length;
    const { page, form } = await bundleDialog(h);
    try {
      await form.getByLabel(/^SIRET number/).fill('75200123400019');
      await tile(form, 'legal_form', 'SAS');
      h.fakes.carrier.regulation('FR', 'local', FRENCH_RULES(true));
      await page.getByTestId('bundle-submit').click({ timeout: WAIT });
      const shown = await shows(form.getByTestId('question-vat').getByRole('alert'));
      const problems = await problemsIn(form);
      expect.ok(shown && Object.keys(problems).join() === 'vat' && /VAT number/.test(problems['vat'] ?? ''), `the refusal at details.vat shows under VAT number alone (${JSON.stringify(problems)}; ${await words(page)})`);
      expect.equal((await bundlesOf(h, expect)).length, before, 'and nothing is filed');
    } finally {
      await page.context().close();
      h.fakes.carrier.regulation('FR', 'local', FRENCH_RULES());
    }
  },

  async 'regulatory-bundles.create refuses a missing, unoffered or unpatterned detail at details.<key>'({ h, expect }) {
    h.fakes.carrier.regulation('FR', 'local', FRENCH_RULES());
    const create = (details: Record<string, string>) => rest(h, 'Acme Admin').call('regulatory-bundles.create', { country: 'FR', numberType: 'local', businessName: 'Boulangerie Martin', address: ADDRESS, details, documents: [] });
    refusedAt(expect, await create({ legal_form: 'SARL' }), 'details.siret', 'a missing required detail');
    refusedAt(expect, await create({ siret: '75200123400019', legal_form: 'EURL' }), 'details.legal_form', 'a legal form the carrier does not offer');
    refusedAt(expect, await create({ siret: '7520012340001', legal_form: 'SARL' }), 'details.siret', 'a SIRET of 13 digits');
  },

  async "regulatory-bundles.create holds a detail to the carrier's whole pattern, as the form does"({ h, expect }) {
    h.fakes.carrier.regulation('FR', 'local', FRENCH_RULES());
    const out = await rest(h, 'Acme Admin').call('regulatory-bundles.create', { country: 'FR', numberType: 'local', businessName: 'Boulangerie Martin', address: ADDRESS, details: { siret: '75200123400019', legal_form: 'SARL', vat: 'VAT FR12752001234 (old)' }, documents: [] });
    refusedAt(expect, out, 'details.vat', 'a VAT number with words around it');
  },
};

async function feedbackPage(h: Harness, expect: Expect): Promise<{ url: string }> {
  await readyToAsk(h, expect);
  const admin = rest(h, 'Acme Admin');
  const page = await done(expect, admin, MK.PageGet, {}, "reading Acme's review page");
  if (page.status !== 'published') await done(expect, admin, MK.PagePublish, {}, 'publishing the review page');
  const now = await done(expect, admin, MK.PageUpdate, { feedback: true }, 'offering the private feedback form');
  return { url: now.url };
}

async function feedbackOf(h: Harness, contactId: string): Promise<{ request: boolean }[]> {
  const { rows } = await h.pools.admin.query<{ request_id: string | null }>('SELECT request_id FROM review_feedback WHERE contact_id = $1', [contactId]);
  return rows.map((r) => ({ request: r.request_id !== null }));
}

const feedbackCount = async (h: Harness): Promise<number> => (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM review_feedback')).rows[0]?.n ?? -1;

async function contactByEmail(h: Harness, email: string): Promise<{ id: string; firstName: string | null; phone: string | null } | null> {
  const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id FROM contacts WHERE lower(email) = lower($1) LIMIT 1", [email]);
  const id = rows[0]?.id;
  if (id === undefined) return null;
  const got = await rest(h, 'Acme Admin').call('contacts.get', { id });
  const c = got.ok ? (got.data as { firstName?: string | null; phone?: string | null }) : {};
  return { id, firstName: c.firstName ?? null, phone: c.phone ?? null };
}

async function feedbackMessage(h: Harness, expect: Expect, contactId: string, words: string): Promise<{ kind: string; body: string } | null> {
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    const convs = expect.done<{ conversations: { id: string }[] }>(await rest(h, 'Acme Admin').call('conversations.list', { filter: { contactId }, limit: 20 }), 'listing the conversations');
    for (const c of convs.conversations) {
      const page = expect.done<{ messages: { kind: string; body: string }[] }>(await rest(h, 'Acme Admin').call('conversations.messages.list', { conversationId: c.id }), 'reading a conversation');
      const hit = page.messages.find((m) => m.body.includes(words));
      if (hit) return { kind: hit.kind, body: hit.body };
    }
    await sleep(500);
  }
  return null;
}

async function visitorPage(h: Harness, url: string): Promise<BrowserPage> {
  const page = await (await h.browser()).page({ host: new URL(url).host });
  await page.goto(url, { timeout: 120_000 });
  return page;
}

async function chooseRecording(page: BrowserPage, selector: string): Promise<void> {
  await page.evaluate(async (sel) => {
    const g = globalThis as unknown as {
      document: { createElement(t: string): { width: number; height: number; getContext(k: string): { fillStyle: string; fillRect(...a: number[]): void }; captureStream(fps: number): unknown }; querySelector(s: string): { files: unknown; dispatchEvent(e: unknown): void } | null };
      MediaRecorder: new (s: unknown, o: unknown) => { ondataavailable: (e: { data: { size: number } }) => void; onstop: () => void; start(ms: number): void; stop(): void };
      Blob: new (parts: unknown[], o: unknown) => unknown;
      File: new (parts: unknown[], name: string, o: unknown) => unknown;
      DataTransfer: new () => { items: { add(f: unknown): void }; files: unknown };
      Event: new (t: string, o: unknown) => unknown;
      setInterval(f: () => void, ms: number): number;
      clearInterval(id: number): void;
    };
    const canvas = g.document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    let n = 0;
    const draw = g.setInterval(() => {
      ctx.fillStyle = n++ % 2 ? '#0f766e' : '#f59e0b';
      ctx.fillRect(0, 0, 160, 120);
    }, 50);
    const rec = new g.MediaRecorder(canvas.captureStream(20), { mimeType: 'video/webm' });
    const parts: unknown[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) parts.push(e.data);
    };
    const done = new Promise<void>((resolve) => {
      rec.onstop = () => resolve();
    });
    rec.start(200);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    rec.stop();
    await done;
    g.clearInterval(draw);
    const file = new g.File([new g.Blob(parts, { type: 'video/webm' })], 'my-visit.webm', { type: 'video/webm' });
    const input = g.document.querySelector(sel);
    if (!input) throw new Error(`no ${sel}`);
    const dt = new g.DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new g.Event('change', { bubbles: true }));
  }, selector);
}

async function publishedCollector(h: Harness, expect: Expect, business: string): Promise<{ id: string; url: string; consentWording: string }> {
  const admin = rest(h, 'Acme Admin');
  const key = 'general.business-name';
  const was = expect.done<{ value?: unknown }>(await admin.call('settings.get', { key }), "reading Acme's business name").value;
  expect.done(await admin.call('settings.general.set', { key, value: business }), `naming Acme's business ${business}`);
  try {
    const made = expect.done<{ id: string; url: string; consentWording: string }>(await rest(h, USER).call('testimonials.collectors.create', { name: named('Patient stories'), status: 'published' }), 'making a published Video collector');
    return made;
  } finally {
    await admin.call('settings.general.set', { key, value: typeof was === 'string' ? was : '' });
  }
}

async function toDetails(page: BrowserPage): Promise<Locator> {
  await page.getByTestId('collector-start').click({ timeout: 120_000 });
  await page.getByTestId('collector-file').waitFor({ state: 'attached', timeout: WAIT });
  await chooseRecording(page, '[data-testid="collector-file"]');
  await page.getByTestId('collector-continue').click({ timeout: WAIT });
  const details = page.getByTestId('collector-details');
  await details.waitFor({ state: 'visible', timeout: WAIT });
  return details;
}

const visitorChecks: AttackChecks = {
  async "the review page's feedback without a request's link asks words and who, holds the words, and keeps what is sent"({ h, expect }) {
    const { url } = await feedbackPage(h, expect);
    const page = await visitorPage(h, url);
    try {
      const form = page.getByTestId('review-page-feedback');
      await form.waitFor({ state: 'visible', timeout: 120_000 });
      const before = await feedbackCount(h);
      expect.equal(await questionKeys(form), ['body', 'name', 'email', 'phone'], `the form asks the words and who the visitor is (${await words(page)})`);
      await form.getByTestId('questions-send').click({ timeout: WAIT });
      await sleep(800);
      expect.equal(await problemsIn(form), { body: 'This is required.' }, 'Send with no words says so under them');
      const body = `The hygienist was gentle and quick. ${Date.now()}`;
      await form.getByTestId('question-body').locator('textarea').fill(body);
      await form.getByTestId('questions-send').click({ timeout: WAIT });
      const refusedShown = await shows(form.getByTestId('question-email').getByRole('alert'));
      expect.ok(refusedShown, `with neither email nor phone the server's refusal shows under Email (${JSON.stringify(await problemsIn(form))}; ${await words(page)})`);
      expect.equal(await feedbackCount(h), before, 'and nothing is kept');
      const email = `rosa.delgado.${Date.now()}@example.com`;
      await form.getByTestId('question-name').locator('input').fill('Rosa');
      await form.getByTestId('question-email').locator('input').fill(email);
      await form.getByTestId('question-phone').locator('input').fill('+1 (415) 555-0134');
      await form.getByTestId('questions-send').click({ timeout: WAIT });
      expect.ok(await shows(page.getByTestId('review-page-thanks')), `the page thanks the visitor (${await words(page)})`);
      const found = await contactByEmail(h, email);
      expect.equal([found?.firstName, found === null ? null : await feedbackOf(h, found.id)], ['Rosa', [{ request: false }]], 'the feedback is kept once on the Contact found by the email, named as typed');
      expect.ok((found?.phone ?? '').replace(/\D/g, '').endsWith('4155550134'), `with the phone typed (${found?.phone ?? 'none'})`);
      expect.equal(await feedbackMessage(h, expect, found?.id ?? '', body), { kind: 'feedback', body }, "staff read the words in the Contact's conversation");
    } finally {
      await page.context().close();
    }
  },

  async "the review page's feedback with a request's link asks the words alone and keeps them on the request's Contact"({ h, expect }) {
    await feedbackPage(h, expect);
    const contact = await reviewAda(h, expect);
    const sent = await ask(h, expect, contact.id);
    const link = sent.request?.link ?? '';
    expect.ok(link.includes('request='), `the request has its page link (${link})`);
    const page = await visitorPage(h, link);
    try {
      const form = page.getByTestId('review-page-feedback');
      await form.waitFor({ state: 'visible', timeout: 120_000 });
      expect.equal(await questionKeys(form), ['body'], `only the words are asked (${await words(page)})`);
      const body = `Front desk kept me waiting 40 minutes. ${Date.now()}`;
      await form.getByTestId('question-body').locator('textarea').fill(`  ${body}  `);
      await form.getByTestId('questions-send').click({ timeout: WAIT });
      expect.ok(await shows(page.getByTestId('review-page-thanks')), `the page thanks the visitor (${await words(page)})`);
      expect.equal(await feedbackOf(h, contact.id), [{ request: true }], "the feedback is kept once on the request's Contact, through the request");
      expect.equal(await feedbackMessage(h, expect, contact.id, body), { kind: 'feedback', body }, "staff read the words, trimmed, in the Contact's conversation");
    } finally {
      await page.context().close();
    }
  },

  async "a Video collector's details step holds name and email, carries the collector's consent wording, and sends the phone with its code"({ h, expect }) {
    const c = await publishedCollector(h, expect, 'Bayside Dental <b>& Co</b>');
    const page = await visitorPage(h, c.url);
    const sends: Record<string, unknown>[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && /testimonials[./]collectors[./]submit/.test(request.url())) {
        try {
          sends.push(JSON.parse(request.postData() ?? '{}') as Record<string, unknown>);
        } catch {
        }
      }
    });
    try {
      const details = await toDetails(page);
      const consentBox = details.getByTestId('question-consent').getByRole('checkbox');
      const describedBy = (await consentBox.getAttribute('aria-describedby')) ?? '';
      const shownWording = describedBy ? ((await page.locator(`[id="${describedBy.split(' ')[0] ?? ''}"]`).textContent()) ?? '').trim() : ((await details.getByTestId('question-consent').textContent()) ?? '');
      const injected = await details.locator('b').count();
      expect.equal({ keys: await questionKeys(details), ticked: await consentBox.isChecked(), wording: shownWording.includes(c.consentWording), injected }, { keys: ['name', 'email', 'code', 'phone', 'consent'], ticked: false, wording: true, injected: 0 }, `the details step asks name, email, code, phone and the collector's consent, unticked, its markup shown as words (${await words(page)})`);
      await page.getByTestId('collector-submit').click({ timeout: WAIT });
      await sleep(800);
      expect.equal(await problemsIn(details), { name: 'This is required.', email: 'This is required.' }, 'Send with no name or email says so at each');
      expect.equal(sends.length, 0, 'and sends nothing');
      const email = `noah.levi.${Date.now()}@example.com`;
      await details.getByTestId('question-name').locator('input').fill('Noah Levi');
      await details.getByTestId('question-email').locator('input').fill(email);
      await details.getByTestId('question-code').getByRole('combobox').click({ timeout: WAIT });
      await page.getByRole('option', { name: '+44', exact: true }).click({ timeout: WAIT });
      await details.getByTestId('question-phone').locator('input').fill('7700 900123');
      await consentBox.click();
      await page.getByTestId('collector-submit').click({ timeout: WAIT });
      expect.ok(await shows(page.getByTestId('collector-thank-you'), 60_000), `the visitor is thanked (${await words(page)})`);
      const sent = sends.at(-1) ?? {};
      const input = (sent['input'] ?? sent) as Record<string, unknown>;
      expect.equal([input['name'], input['email'], input['phone'], input['marketingConsent']], ['Noah Levi', email, '+44 7700 900123', true], 'the page sends the name, email, the phone as "<code> <number>" and the ticked consent');
      const listed = expect.done<{ testimonials: { contactId: string; marketingConsent: boolean; collectorId: string | null }[] }>(await rest(h, USER).call('testimonials.list', { collectorId: c.id }), "listing the collector's responses");
      const response = listed.testimonials[0];
      expect.equal([listed.testimonials.length, response?.marketingConsent], [1, true], 'staff see the response with the consent');
      const contact = expect.done<{ email?: string | null; phone?: string | null; firstName?: string | null; lastName?: string | null }>(await rest(h, 'Acme Admin').call('contacts.get', { id: response?.contactId ?? '' }), 'reading its Contact');
      expect.equal([contact.email, contact.firstName, contact.lastName], [email, 'Noah', 'Levi'], 'its Contact is named and reached as typed');
      expect.ok((contact.phone ?? '').replace(/\D/g, '') === '447700900123', `with the phone and its code (${contact.phone ?? 'none'})`);
    } finally {
      await page.context().close();
    }
  },
};

const checks: AttackChecks = { ...communityChecks, ...regulatoryChecks, ...visitorChecks };

export default checks;
