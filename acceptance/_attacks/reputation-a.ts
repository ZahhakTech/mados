// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Bindings, Feature, Step } from '../../tests/src/acceptance/types.ts';
import timingBound from '../reputation/request-timing.spec.ts';
import listBound from '../reputation/requests-list.spec.ts';
import linkBound from '../reputation/review-link.spec.ts';
import aiBound from '../reputation/reviews-ai.spec.ts';
import spamBound from '../reputation/spam.spec.ts';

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
  'two live templates are refused': parked(timingBound, 'reputation.request-timing.ac5'),
  'a request stopped while it waits shows why': parked(timingBound, 'reputation.request-timing.ac8'),
  'a reviewed request is not counted as only clicked': parked(listBound, 'reputation.requests.list.ac3'),
  'the chosen site is where the link opens': parked(linkBound, 'reputation.review-link.ac1'),
  'a custom review link is tracked': parked(linkBound, 'reputation.review-link.ac2'),
  'a custom review link must be https': parked(linkBound, 'reputation.review-link.ac5'),
  "Reviews AI's answer shows as AI's": parked(aiBound, 'reputation.reviews-ai.ac1'),
  'Reviews AI on an empty Wallet asks to fund it': parked(aiBound, 'reputation.reviews-ai.ac6'),
  'a review with a bare web address is spam': parked(spamBound, 'reputation.review.spam.ac1'),
};

export default checks;
