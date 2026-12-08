// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Bindings, Feature, Step } from '../../tests/src/acceptance/types.ts';
import figuresBound from '../marketing/ad-figures.spec.ts';
import draftBound from '../marketing/ad-draft.spec.ts';
import rulesBound from '../marketing/ad-rules.spec.ts';
import datasetsBound from '../marketing/ad-datasets.spec.ts';
import scoreBound from '../marketing/ad-score.spec.ts';
import managerBound from '../marketing/ad-manager.spec.ts';

function parked(bindings: Bindings, key: string): AttackChecks[string] {
  return async ({ h, expect }) => {
    const run = bindings[key];
    if (!run) throw new Error(`the parked binding of ${key} is gone`);
    const at = key.lastIndexOf('.');
    h.currentStep = key;
    await run({ h, expect, feature: { id: key.slice(0, at) } as Feature, step: { id: key.slice(at + 1) } as Step });
  };
}

const checks: AttackChecks = {
  'a period that ends before it starts is refused naming the period': parked(figuresBound, 'marketing.ads.figures.ac4'),
  'drafting an ad with a picture needs create in Media': parked(draftBound, 'marketing.ads.draft.ac7'),
  "a rule's pause the network refused shows in Needs attention": parked(rulesBound, 'marketing.ads.rules.ac6'),
  'picking a dataset the network does not hold is refused naming it': parked(datasetsBound, 'marketing.ads.datasets.ac5'),
  "the score's fix for an Ad campaign with no Ad set names that Ad campaign": parked(scoreBound, 'marketing.ads.score.ac2'),
  "the score's fix for an Ad set with no ad names that Ad set": parked(scoreBound, 'marketing.ads.score.ac3'),
  'a Role with only view in Marketing is offered no create or change in Ad Manager': parked(managerBound, 'marketing.ads.manager.ac13'),
};

export default checks;
