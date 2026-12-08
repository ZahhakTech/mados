// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fileURLToPath } from 'node:url';

export {
  LEFT_PAST_DEADLINE,
  failures,
  loadFeatureLists,
  runAcceptance,
  statusFile,
  writeStatusFile,
  type AcceptancePool,
  type Counts,
  type FeatureState,
  type FeatureStatus,
  type RunOptions,
  type StatusFile,
  type StepResult,
  type StepStatus,
} from './runner.ts';
export { acceptanceTemplate } from './seeded.ts';
export type { BindingFile, Bindings, Expect, Feature, FeatureList, Step, StepBinding, StepContext } from './types.ts';

export const ACCEPTANCE_STAGE = 5;

export const LIST_STAGE = 3;

export const FEATURE_STATUS_FILE = fileURLToPath(new URL('../../.check/feature-status.json', import.meta.url));
