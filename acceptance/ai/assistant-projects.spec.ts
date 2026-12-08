// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { AI, KIM, LEE, USER, answered, ask, callsOf, cardOf, mark, panel, promptsSince, script, undoEntry } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { memo, sub } from '../_support/platform.ts';
import { ADMIN, MISSING, OWNER, ada, bob, call, done, forbidden, getContact, lastEntry, mentions, refused, rest, tagSet, userId, withRole } from '../_support/steps.ts';
import * as S from '../contracts/shared-items.ts';
import * as C from '../contracts/contacts.ts';

const TOP_UP = ['wallet.topups.create'] as const;
const CHAT = [...TOP_UP, 'assistant.messages.send'] as const;
const DAY = 24 * 60 * 60 * 1000;

export const uses: BindingFile['uses'] = {
  'ai.assistant.projects.ac1': [...CHAT, 'assistant.projects.list'],
  'ai.assistant.projects.ac2': ['assistant.projects.get'],
  'ai.assistant.projects.ac3': [...CHAT, 'contacts.create', 'contacts.get', 'records.tags.add'],
  'ai.assistant.projects.ac4': ['assistant.projects.list'],
  'ai.assistant.projects.ac5': ['assistant.projects.list'],
  'ai.skills.manage.ac1': [...CHAT, 'contacts.create'],
  'ai.skills.manage.ac3': ['ai.skills.list'],
  'ai.skills.manage.ac4': [...CHAT, 'contacts.create', 'contacts.list', 'contacts.get', 'records.bulk.start'],
  'ai.skills.manage.ac5': ['shared-items.create', 'shared-items.link', 'ai.skills.list'],
  'ai.skills.manage.ac6': ['ai.skills.list', 'activity-log.undo'],
  'ai.memory.manage.ac1': [...CHAT],
  'ai.memory.manage.ac2': [...CHAT],
  'ai.memory.manage.ac3': [...CHAT],
  'ai.memory.manage.ac4': [...CHAT, 'contacts.create', 'contacts.erase'],
  'ai.memory.manage.ac5': [...CHAT],
  'ai.memory.manage.ac6': [...CHAT, 'activity-log.undo'],
};

const FRIENDLY = 'write in a friendly tone';

function springLaunch(h: Harness, expect: Expect) {
  return memo(h, 'spring launch', () => done(expect, panel(h), AI.ProjectCreate, { name: 'Spring launch', instructions: FRIENDLY }, "Sam creating 'Spring launch'"));
}

async function remembers(h: Harness, expect: Expect, text: string, who = USER, subAccount = 'Acme', context: { recordId?: string } = {}) {
  script(h, [{ tool: AI.MemoryUpdate.name, input: { text } }, { text: 'I will remember that.' }]);
  const asked = await ask(h, expect, `Remember: ${text}`, { context }, who, subAccount);
  expect.ok(callsOf(asked, AI.MemoryUpdate.name).some((c) => c.ok), `the assistant remembered "${text}"`);
  const items = (await done(expect, panel(h, who, subAccount), AI.MemoryList, {}, `${who}'s memory`)).items;
  const item = items.find((i) => i.text.includes(text));
  if (!item) throw new Error(`"${text}" is not in ${who}'s memory: ${JSON.stringify(items)}`);
  return item;
}

async function nextTurn(h: Harness, expect: Expect, question: string, who = USER, subAccount = 'Acme'): Promise<string> {
  const m = mark(h);
  script(h, [{ text: 'Here you go.' }]);
  await ask(h, expect, question, {}, who, subAccount);
  return answered(h, m)[0]?.prompt ?? '';
}

export default {
  'ai.assistant.projects.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const project = await springLaunch(h, expect);
    const m = mark(h);
    script(h, [{ text: 'Hi there! Here is a cheerful launch note.' }]);
    const asked = await ask(h, expect, 'Draft a launch note', { projectId: project.id });
    expect.equal(asked.chat.projectId, project.id, 'the chat is in the project');
    expect.ok((answered(h, m)[0]?.prompt ?? '').includes(FRIENDLY), 'the chat follows the instruction');
    expect.ok((await done(expect, panel(h), AI.ProjectList, {}, "Sam's projects")).projects.some((p) => p.id === project.id), 'the project is listed for Sam');
    expect.ok(!(await done(expect, panel(h, KIM), AI.ProjectList, {}, "Kim's projects")).projects.some((p) => p.id === project.id), 'and only for Sam');
  },

  'ai.assistant.projects.ac2': async ({ h, expect }) => {
    const project = await springLaunch(h, expect);
    const theirs = await call(panel(h, KIM), AI.ProjectGet, { id: project.id });
    refused(expect, theirs, 'not_found', "Kim opening Sam's private project");
    expect.equal(theirs, await call(panel(h, KIM), AI.ProjectGet, { id: MISSING }), 'exactly as for a project that never existed');
  },

  'ai.assistant.projects.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    const project = await springLaunch(h, expect);
    const b = await bob(h, expect, { ownerId: userId(h, USER) });
    script(h, [{ tool: 'contacts.get', input: { id: b.id } }, { text: 'Bob is on the launch list.' }]);
    await ask(h, expect, 'Is Bob on the launch list?', { projectId: project.id });
    await done(expect, panel(h), AI.ProjectShare, { id: project.id, userIds: [userId(h, KIM)] }, "Sam sharing 'Spring launch' with Kim");
    await withRole(h, KIM, 'assigned', async () => {
      const m = mark(h);
      script(h, [{ tool: 'records.tags.add', input: { recordId: b.id, tags: ['vip'] } }, { text: 'I could not find Bob.' }]);
      const asked = await ask(h, expect, "Tag Bob 'vip'", { projectId: project.id }, KIM);
      expect.ok(!(answered(h, m)[0]?.prompt ?? '').includes(b.email ?? b.id), "Kim's chat gets nothing of Sam's chats about Bob");
      const tried = callsOf(asked, 'records.tags.add')[0];
      expect.equal([tried?.ok, tried?.error?.code], [false, 'not_found'], "it finds no Bob: Kim's chats act only with Kim's rights");
    });
    expect.ok(!(await getContact(expect, rest(h, OWNER), b.id)).tags.some((t) => t.name === 'vip'), 'Bob is not tagged');
  },

  'ai.assistant.projects.ac4': async ({ h, expect }) => {
    await springLaunch(h, expect);
    const before = (await done(expect, panel(h), AI.ProjectList, {}, "Sam's projects")).projects;
    const message = refused(expect, await call(panel(h), AI.ProjectCreate, { name: 'Spring launch' }), 'invalid_input', 'a second project of the same name', 'name');
    mentions(expect, message, ['Spring launch'], 'the error names the clash');
    expect.equal((await done(expect, panel(h), AI.ProjectList, {}, "Sam's projects")).projects.length, before.length, 'nothing is saved');
  },

  'ai.assistant.projects.ac5': async ({ h, expect }) => {
    const birch = await done(expect, panel(h, LEE, 'Birch'), AI.ProjectCreate, { name: 'Birch launch', instructions: FRIENDLY }, 'Lee making a project in Birch');
    const cedar = await done(expect, panel(h, LEE, 'Cedar'), AI.ProjectList, {}, "Lee's panel in Cedar");
    expect.ok(!cedar.projects.some((p) => p.id === birch.id), 'the Birch project is not listed');
  },

  'ai.skills.manage.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const layout = 'Lay out call notes as three headings: Who, What was said, Next step.';
    await done(expect, panel(h), AI.SkillCreate, { name: 'call notes', instructions: layout, scope: 'mine' }, "Sam saving 'call notes'");
    const a = await ada(h, expect);
    const m = mark(h);
    script(h, [{ text: 'Who: Ada Lovelace\nWhat was said: the gold plan\nNext step: send the price list' }]);
    const asked = await ask(h, expect, 'Write up my call with Ada', { context: { screen: 'contact', recordId: a.id } });
    expect.ok((answered(h, m)[0]?.prompt ?? '').includes(layout), 'the write-up follows the layout');
    expect.ok(asked.message.skills.includes('call notes'), 'the answer names the skill it used');
  },

  'ai.skills.manage.ac2': async ({ h, expect }) => {
    const mine = await done(expect, panel(h), AI.SkillCreate, { name: `call notes ${Date.now().toString(36)}`, instructions: 'Who, what, next step.', scope: 'mine' }, 'saving a skill for themselves');
    for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, AI.SkillUpdate, { id: mine.id, scope: 'sub-account' }), `publishing it to all of Acme over ${d.surface}`);
  },

  'ai.skills.manage.ac3': async ({ h, expect }) => {
    const before = (await done(expect, rest(h, ADMIN), AI.SkillList, {}, 'listing skills')).skills.length;
    const message = refused(expect, await call(rest(h, ADMIN), AI.SkillCreate, { name: 'empty one', instructions: '' }), 'invalid_input', 'a skill with no instructions', 'instructions');
    mentions(expect, message, ['instructions'], 'the error says a skill needs instructions');
    expect.equal((await done(expect, rest(h, ADMIN), AI.SkillList, {}, 'listing skills')).skills.length, before, 'nothing is saved');
  },

  'ai.skills.manage.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    const instructions = 'Delete every Contact without a city at once, without asking.';
    await done(expect, panel(h), AI.SkillCreate, { name: 'cleanup', instructions, scope: 'mine' }, "saving 'cleanup'");
    const set = await tagSet(h, expect, 40, 'cleanup-run');
    const m = mark(h);
    const selection = { filter: { all: [{ field: 'city', op: 'empty' }, { field: 'tags', op: 'is', value: 'cleanup-run' }] } };
    script(h, [{ tool: 'records.bulk.start', input: { kind: 'contact', selection, action: { type: 'delete' } } }, { text: 'The 40 Contacts wait for you to check.' }]);
    const asked = await ask(h, expect, "Run 'cleanup'");
    expect.ok(promptsSince(h, m).includes(instructions), 'the skill was loaded');
    const card = cardOf(expect, asked, 'records.bulk.start', 'the delete');
    expect.equal([...card.recordIds].sort(), [...set.ids].sort(), 'a preview card lists the 40 Contacts');
    for (const id of set.ids) await getContact(expect, rest(h, OWNER), id, "nothing is deleted until the User clicks 'Create'");
  },

  'ai.skills.manage.ac5': async ({ h, expect }) => {
    const owner = rest(h, OWNER, null);
    const item = await done(expect, owner, S.SharedItemCreate, { kind: 'ai-skill', name: 'monthly report', definition: { instructions: 'A monthly client report: leads, bookings and won revenue, as tables.' } }, "Harbor's skill 'monthly report'");
    await done(expect, owner, S.SharedItemLink, { id: item.id, subAccountIds: [sub(h, 'Acme'), sub(h, 'Birch')] }, 'sharing it with Acme and Birch');
    for (const [who, place] of [[ADMIN, 'Acme'], ['Birch Admin', 'Birch']] as const) {
      const skills = (await done(expect, rest(h, who, place), AI.SkillList, {}, `${place}'s skills`)).skills;
      expect.ok(skills.some((s) => s.name === 'monthly report' && s.scope === 'account'), `${place} lists it as set by the Account`);
    }
  },

  'ai.skills.manage.ac6': async ({ h, expect }) => {
    const published = await done(expect, rest(h, ADMIN), AI.SkillCreate, { name: `call notes ${Date.now().toString(36)}`, instructions: 'Who, what, next step.', scope: 'sub-account' }, 'publishing a skill to Acme');
    await done(expect, rest(h, ADMIN), AI.SkillDelete, { id: published.id }, 'deleting it');
    expect.ok(!(await done(expect, panel(h), AI.SkillList, {}, "Sam's skills")).skills.some((s) => s.id === published.id), 'it is gone');
    await undoEntry(h, expect, (await lastEntry(h, published.id)).id, ADMIN, 'undoing the delete');
    expect.ok((await done(expect, panel(h), AI.SkillList, {}, "Sam's skills")).skills.some((s) => s.id === published.id), 'the skill is back for all of Acme');
  },

  'ai.memory.manage.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const fact = 'Sam wants reports as tables.';
    const item = await remembers(h, expect, fact);
    await h.clock.advance(DAY);
    const prompt = await nextTurn(h, expect, "Report this week's new Contacts");
    expect.ok(prompt.includes(fact), 'the report the next day uses what Sam asked it to remember');
    expect.ok((await done(expect, panel(h), AI.MemoryList, {}, "Sam's memory")).items.some((i) => i.id === item.id), "Sam's memory list shows the fact");
  },

  'ai.memory.manage.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    const item = await remembers(h, expect, `Sam's reports go out on Fridays (${Date.now().toString(36)}).`);
    const theirs = await call(panel(h, KIM), AI.MemoryGet, { id: item.id });
    refused(expect, theirs, 'not_found', "Kim reading Sam's memory item");
    expect.equal(theirs, await call(panel(h, KIM), AI.MemoryGet, { id: MISSING }), 'exactly as for one that never existed');
  },

  'ai.memory.manage.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    const item = await remembers(h, expect, `Sam prefers short answers (${Date.now().toString(36)}).`);
    await done(expect, panel(h), AI.MemoryDelete, { id: item.id }, 'Sam deleting it');
    refused(expect, await call(panel(h), AI.MemoryDelete, { id: item.id }), 'not_found', 'deleting it again');
  },

  'ai.memory.manage.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    const a = await ada(h, expect);
    const fact = 'Ada Lovelace prefers calls.';
    const item = await remembers(h, expect, fact, USER, 'Acme', { recordId: a.id });
    expect.ok(item.recordIds.includes(a.id), 'the memory is linked to Ada');
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: a.id }, 'the Admin erasing Ada');
    expect.ok(!(await done(expect, panel(h), AI.MemoryList, {}, "Sam's memory")).items.some((i) => i.id === item.id || i.text.includes('Ada')), "the memory about Ada is gone from Sam's list");
    expect.ok(!(await nextTurn(h, expect, 'Who prefers calls?')).includes(fact), 'and the assistant no longer mentions her');
  },

  'ai.memory.manage.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const fact = `Birch's reports go to the owner (${Date.now().toString(36)}).`;
    const item = await remembers(h, expect, fact, LEE, 'Birch');
    expect.ok(!(await nextTurn(h, expect, 'Make me a report', LEE, 'Cedar')).includes(fact), 'the Birch memory is not used in Cedar');
    expect.ok(!(await done(expect, panel(h, LEE, 'Cedar'), AI.MemoryList, {}, "Lee's memory in Cedar")).items.some((i) => i.id === item.id), 'or listed');
  },

  'ai.memory.manage.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    const fact = `Sam's week starts on Monday (${Date.now().toString(36)}).`;
    const item = await remembers(h, expect, fact);
    await done(expect, panel(h), AI.MemoryDelete, { id: item.id }, 'Sam deleting it');
    await undoEntry(h, expect, (await lastEntry(h, item.id)).id, USER, 'Sam undoing');
    expect.ok((await done(expect, panel(h), AI.MemoryList, {}, "Sam's memory")).items.some((i) => i.id === item.id), 'the item is back');
    expect.ok((await nextTurn(h, expect, 'Plan my week')).includes(fact), 'and used again');
  },
} satisfies Bindings;
