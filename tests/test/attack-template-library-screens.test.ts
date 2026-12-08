// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootShared } from './attack-shared.ts';
import { fixture } from './attack-templates.ts';
import {
  adLibraryExtras,
  certificatesFromSaved,
  customObjectsFromTemplates,
  dashboardsFromEveryTemplate,
  documentsStartFromEveryKind,
  emailStartsFromEveryKind,
  projectsFromSavedAndShared,
  savesOnceAndUndoes,
  sitesFromTemplate,
  snapshotStarters,
  socialFromSavedAndShared,
  widgetsWithLivePreview,
  workflowsFromEveryCategory,
} from './attack-template-library.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootShared();
  await fixture(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const LONG = 8 * 60_000;

describe('starting from the Template library, nothing lost', () => {
  it('email Start from offers every email layout and the saved templates, and each starts the new template with its content', () => emailStartsFromEveryKind(h), LONG);
  it('documents: the editor starts from each of the three starters as they were and from a saved template; the new-document dialog offers saved templates only', () => documentsStartFromEveryKind(h), LONG);
  it('dashboards: each of the nine ready-made dashboards makes the widgets it made before, and the Account\'s saved template is offered', () => dashboardsFromEveryTemplate(h), LONG);
  it('workflows: every category filters to its own ready-made workflows, one of each makes a workflow of its type, and no word says recipe', () => workflowsFromEveryCategory(h), LONG);
  it('custom objects: every ready-made object is offered and fills the names, and Add makes it from the template', () => customObjectsFromTemplates(h), LONG);
  it('Projects: a saved Project template and a linked Shared item each start a Project with their tasks', () => projectsFromSavedAndShared(h), LONG);
  it('social: a saved Campaign template and a linked Shared item each start a draft post with their words', () => socialFromSavedAndShared(h), LONG);
  it("certificates: the Issue dialog's library offers Acme's certificate, never Birch's, and names the one chosen", () => certificatesFromSaved(h), LONG);
  it('review widgets: every ready-made widget is offered, its preview draws it live, and Choose selects it', () => widgetsWithLivePreview(h), LONG);
  it('sites: a template of the chosen type is sent, and changing the type clears it', () => sitesFromTemplate(h), LONG);
  it('starter Snapshots: every starter is offered and copies', () => snapshotStarters(h, 'copy'), LONG);
  it('ads: goals, favourites, grid and list, and starting from a list row', () => adLibraryExtras(h), LONG);
});

describe('regressions', () => {
  it('regression: starter Snapshots never say "template", in the list layout\'s Template column and its name "Template library: Starter Snapshots" included', () => snapshotStarters(h, 'words'), LONG);
});

describe('Save as template', () => {
  for (const kind of ['ad', 'social', 'project', 'dashboard'] as const) {
    it(`on ${kind === 'ad' ? 'an Ad campaign' : kind === 'social' ? 'a social post' : `a ${kind === 'project' ? 'Project' : 'dashboard'}`} saves once, shows in the library and undoes`, () => savesOnceAndUndoes(h, kind), LONG);
  }
});
