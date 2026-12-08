// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { aiUsage, aiUsageUntil, charged, newSince } from '../_support/ai-gateway.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import {
  BIRCH_ADMIN, KIM, S, USER, acmeHome, asKim, call, done, editorDriver, forbiddenEach, getProject, mentions, open, openEditor, poll, preview, refused, rest, without,
} from './helpers.ts';
import {
  HERO_WORDS, STUDIO_SETUP, StudioAsk, WHY_INTRO, changedPaths, filesOf, home, modelAnswers, modelMark, pagePath, pairs, partsOf, says,
} from './studio-support.ts';

const EDITOR = ['sites.editor.open', 'sites.editor.close'];

export const uses: BindingFile['uses'] = {
  'sites.studio.ask.ac1': [...STUDIO_SETUP],
  'sites.studio.ask.ac2': [...STUDIO_SETUP],
  'sites.studio.ask.ac3': [...STUDIO_SETUP],
  'sites.studio.ask.ac4': [...STUDIO_SETUP, ...EDITOR],
  'sites.studio.ask.ac5': [...STUDIO_SETUP],
  'sites.studio.ask.ac6': [...STUDIO_SETUP],
  'sites.studio.ask.ac7': [...STUDIO_SETUP],
  'sites.studio.ask.ac8': [...STUDIO_SETUP],
  'sites.studio.ask.ac9': [...STUDIO_SETUP, 'sites.previews.create', 'sites.projects.get'],
  'sites.studio.ask.ac10': [...STUDIO_SETUP],
  'sites.studio.ask.ac11': [...STUDIO_SETUP, ...EDITOR],
};

const NEW_HERO = 'Same-day plumbing in Denver';
const SHORT_INTRO = 'Twenty years of fixing Denver homes, day and night.';

const heroAnswer = () => says({ reply: `The hero now says "${NEW_HERO}".`, updates: [{ target: 'n0', props: pairs({ headline: NEW_HERO }) }] });

function calculator(extra = ''): string {
  return [
    extra,
    "import { useState } from 'react';",
    "export const editable = { title: { type: 'text', label: 'Title' } };",
    "export default function PricingCalculator({ title = 'Estimate your job' }) {",
    '  const [hours] = useState(2);',
    '  return <section className="pricing-calculator"><h2>{title}</h2><p>Pricing calculator for {hours} hours</p></section>;',
    '}',
  ].filter((line) => line !== '').join('\n');
}

const calculatorAnswer = (content: string) =>
  says({ reply: 'Added a pricing calculator.', files: [{ path: 'components/PricingCalculator.tsx', content }], inserts: [{ position: 'end', part: { type: 'custom/PricingCalculator', props: [] } }] });

export default {
  'sites.studio.ask.ac1': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const before = await filesOf(h, expect, site.id);
    const usage = await aiUsage(h, expect);
    modelAnswers(h, heroAnswer());
    const asked = await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: `Make the hero say '${NEW_HERO}'` }, 'asking the studio');
    expect.equal(asked.project.version, version + 1, 'one new version');
    expect.equal(asked.before, version, 'the version before is the one they asked on');
    const after = await filesOf(h, expect, site.id);
    expect.equal(changedPaths(before, after), [pagePath(pageId)], 'only the home page file changed');
    const hero = partsOf(after, pageId)[0];
    expect.equal(hero?.props?.['headline'], NEW_HERO, 'the hero holds the new words');
    expect.ok(!(after[pagePath(pageId)] ?? '').includes(HERO_WORDS), 'the old words are gone');
    expect.ok(asked.changes.some((x) => x.path === pagePath(pageId)), `the answer names the home page file (${JSON.stringify(asked.changes)})`);
    expect.ok(asked.changes.some((x) => /hero/i.test(x.label)), `the answer names the hero (${JSON.stringify(asked.changes)})`);
    const now = await aiUsageUntil(h, expect, (events) => charged(newSince(events, usage)).length > 0, 'the ask charged to the Wallet');
    expect.ok(charged(newSince(now, usage)).length > 0, 'the ask is charged to the Wallet as AI');
  },

  'sites.studio.ask.ac2': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const before = partsOf(await filesOf(h, expect, site.id), pageId);
    const mark = modelMark(h);
    modelAnswers(h, says({ reply: 'Shortened the second section.', updates: [{ target: 'n1', props: pairs({ intro: SHORT_INTRO }) }] }));
    await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: 'Make these words shorter', picked: ['1'] }, 'asking about the second section');
    const brief = h.fakes.ai.calls.slice(mark).map((x) => x.prompt).join('\n');
    expect.ok(/^PICKED: n1$/m.test(brief) && brief.includes(WHY_INTRO), 'the model is told which part was picked, with its words');
    const after = partsOf(await filesOf(h, expect, site.id), pageId);
    expect.equal(after.length, before.length, 'no part added or dropped');
    expect.equal(after[1]?.props?.['intro'], SHORT_INTRO, 'the second section is shorter');
    expect.equal(after[0], before[0], 'the first is as it was');
    expect.equal(after[2], before[2], 'the third is as it was');
  },

  'sites.studio.ask.ac3': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    await done(expect, rest(h, USER), S.PageUpdate, { projectId: site.id, pageId, name: 'Welcome' }, 'Sam saving the page');
    let mark = modelMark(h);
    const stale = await call(rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: `Make the hero say '${NEW_HERO}'` });
    mentions(expect, refused(expect, stale, 'invalid_input', 'an ask on the version before Sam saved', 'version'), ['changed'], 'it says the page changed since');
    expect.equal(modelMark(h), mark, 'the model is never asked');
    const current = (await getProject(h, expect, site.id)).version;
    const usage = await aiUsage(h, expect);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    mark = modelMark(h);
    modelAnswers(h, says({ updates: [{ target: 'n0', props: pairs({ headline: NEW_HERO }) }] }, held));
    const asking = call(rest(h, USER), StudioAsk, { projectId: site.id, pageId, version: current, request: `Make the hero say '${NEW_HERO}'` });
    await poll(async () => (modelMark(h) > mark ? true : null), 'the model is asked', 30_000);
    const sams = await done(expect, rest(h, USER), S.PageUpdate, { projectId: site.id, pageId, name: 'Home' }, 'Sam saving while the AI works');
    release();
    const moved = await asking;
    mentions(expect, refused(expect, moved, 'invalid_input', 'the ask whose page Sam saved meanwhile', 'version'), ['changed'], 'it says the page changed since');
    const after = await getProject(h, expect, site.id);
    expect.equal(after.version, sams.project.version, "nothing is saved after Sam's version");
    expect.ok(!JSON.stringify(after.pages).includes(NEW_HERO), "the AI's words are nowhere");
    const controlMark = modelMark(h);
    modelAnswers(h, heroAnswer());
    await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version: after.version, request: `Make the hero say '${NEW_HERO}'` }, 'asking again on the current version');
    const controlCalls = h.fakes.ai.calls.slice(controlMark).filter((x) => x.result === 'answered').length;
    const now = await aiUsageUntil(h, expect, (events) => charged(newSince(events, usage)).length >= controlCalls, 'the control ask charged');
    expect.equal(charged(newSince(now, usage)).length, controlCalls, 'only the ask that saved is charged, never the refused one');
  },

  'sites.studio.ask.ac4': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const kims = await openEditor(h, expect, site, KIM, pageId);
    expect.equal(kims.mode, 'edit', 'Kim has the home page open for editing');
    try {
      const mark = modelMark(h);
      const outcome = await call(rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: `Make the hero say '${NEW_HERO}'` });
      expect.ok(!outcome.ok, `Sam's ask is refused while Kim edits, got ${JSON.stringify(outcome).slice(0, 300)}`);
      if (!outcome.ok) mentions(expect, `${outcome.error.message} ${(outcome.error.fields ?? []).map((f) => f.message).join(' ')}`, [KIM], 'the refusal names Kim');
      expect.equal(modelMark(h), mark, 'before the model is asked, so nothing is charged');
      expect.equal((await getProject(h, expect, site.id)).version, version, 'nothing is saved');
    } finally {
      await done(expect, rest(h, KIM), S.EditorClose, { token: kims.token }, 'Kim leaving the page');
    }
  },

  'sites.studio.ask.ac5': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    await withEmptyWallet(h, async () => {
      const outcome = await call(rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: `Make the hero say '${NEW_HERO}'` });
      expect.ok(!outcome.ok, `the ask is refused with an empty Wallet, got ${JSON.stringify(outcome).slice(0, 300)}`);
      if (!outcome.ok) mentions(expect, `${outcome.error.message} ${outcome.error.next ?? ''}`, ['wallet'], 'it says to fund the Wallet');
    });
    expect.equal((await getProject(h, expect, site.id)).version, version, 'nothing is saved');
  },

  'sites.studio.ask.ac6': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const mark = modelMark(h);
    await asKim(h, without('edit'), async (kim) => {
      forbiddenEach(expect, await call(kim, StudioAsk, { projectId: site.id, pageId, version, request: `Make the hero say '${NEW_HERO}'` }), 'an ask without edit in Sites');
    });
    expect.equal(modelMark(h), mark, 'the model is never asked, so nothing is charged');
    expect.equal((await getProject(h, expect, site.id)).version, version, 'nothing is saved');
  },

  'sites.studio.ask.ac7': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const before = await filesOf(h, expect, site.id);
    modelAnswers(h, heroAnswer());
    const asked = await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: `Make the hero say '${NEW_HERO}'` }, 'asking the studio');
    expect.equal(changedPaths(before, await filesOf(h, expect, site.id)), [pagePath(pageId)], 'the ask changed only the home page file');
    h.clock.advance(60_000);
    const undone = await done(expect, rest(h, USER), S.VersionRestore, { projectId: site.id, version: asked.before }, 'undoing the ask');
    expect.equal(undone.version, asked.project.version + 1, 'the undo is a new version');
    const after = await filesOf(h, expect, site.id);
    expect.equal(changedPaths(before, after), [], 'the files are exactly as before the ask');
  },

  'sites.studio.ask.ac8': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const usage = await aiUsage(h, expect);
    const input = { projectId: site.id, pageId, version, request: `Make the hero say '${NEW_HERO}'` };
    const start = modelMark(h);
    modelAnswers(h, heroAnswer());
    const first = await done(expect, rest(h, USER), StudioAsk, input, 'the first ask');
    const firstCalls = h.fakes.ai.calls.slice(start).filter((x) => x.result === 'answered').length;
    const mark = modelMark(h);
    const again = await call(rest(h, USER), StudioAsk, input);
    refused(expect, again, 'invalid_input', 'the same ask sent again', 'version');
    expect.equal(modelMark(h), mark, 'the model is not asked again');
    expect.equal((await getProject(h, expect, site.id)).version, first.project.version, 'no second change');
    const now = await aiUsageUntil(h, expect, (events) => charged(newSince(events, usage)).length >= firstCalls, 'the first ask charged');
    expect.equal(charged(newSince(now, usage)).length, firstCalls, 'no second charge');
  },

  'sites.studio.ask.ac9': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const usage = await aiUsage(h, expect);
    modelAnswers(h, calculatorAnswer(calculator("import fs from 'node:fs';")), calculatorAnswer(calculator("import fs from 'node:fs';")));
    const bad = await call(rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: 'Make a pricing calculator component' });
    refused(expect, bad, 'invalid_input', 'a component importing node:fs', 'request');
    expect.equal((await getProject(h, expect, site.id)).version, version, 'nothing changes');
    const mark = modelMark(h);
    modelAnswers(h, calculatorAnswer(calculator()));
    const asked = await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: 'Make a pricing calculator component' }, 'asking for a pricing calculator');
    const files = await filesOf(h, expect, site.id);
    const component = files['components/PricingCalculator.tsx'] ?? '';
    expect.ok(component.includes('export default function PricingCalculator'), 'the component file is written');
    const imports = [...component.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    expect.equal(imports, ['react'], 'it imports only what Sites allow');
    expect.ok(partsOf(files, pageId).some((p) => p.type === 'custom/PricingCalculator'), 'the page places it');
    const page = await open(h, (await preview(h, expect, await getProject(h, expect, asked.project.id))).url);
    expect.ok(page.body.includes('Pricing calculator for'), `the page renders with it (${page.status})`);
    const savedCalls = h.fakes.ai.calls.slice(mark).filter((x) => x.result === 'answered').length;
    const now = await aiUsageUntil(h, expect, (events) => charged(newSince(events, usage)).length >= savedCalls, 'the saved ask charged');
    expect.equal(charged(newSince(now, usage)).length, savedCalls, 'the refused ask charged nothing');
  },

  'sites.studio.ask.ac10': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const mark = modelMark(h);
    const outcome = await call(rest(h, BIRCH_ADMIN, 'Birch'), StudioAsk, { projectId: site.id, pageId, version, request: `Make the hero say '${NEW_HERO}'` });
    refused(expect, outcome, 'not_found', "Birch's Admin asking about Acme's Site");
    expect.equal(modelMark(h), mark, 'the model is never asked, so nothing is charged');
    expect.equal((await getProject(h, expect, site.id)).version, version, 'nothing is saved');
  },

  'sites.studio.ask.ac11': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const other = await acmeHome(h, expect);
    const editor = await openEditor(h, expect, site, USER, pageId);
    try {
      const token = editorDriver(h, editor.token);
      const mark = modelMark(h);
      const theirs = await call(token, StudioAsk, { projectId: other.id, pageId: other.pages[0]?.id ?? pageId, version: other.version, request: `Make the hero say '${NEW_HERO}'` });
      refused(expect, theirs, 'not_found', 'the token asking about another Site');
      expect.equal(modelMark(h), mark, 'the model is never asked for it');
      modelAnswers(h, heroAnswer());
      const ours = await done(expect, token, StudioAsk, { projectId: site.id, pageId, version, request: `Make the hero say '${NEW_HERO}'` }, "the token asking about 'Acme home'");
      expect.equal(ours.project.version, version + 1, "the ask on 'Acme home' works");
    } finally {
      await done(expect, rest(h, USER), S.EditorClose, { token: editor.token }, 'closing the editor');
    }
  },
} satisfies Bindings;
