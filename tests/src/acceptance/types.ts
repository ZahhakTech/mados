// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../boot.ts';
import type { Outcome } from '../drivers.ts';

export type Surface = 'web' | 'rest' | 'cli' | 'mcp' | 'mobile';

export interface Step {
  id: string;
  kind: 'happy' | 'permission' | 'failure' | 'isolation' | 'undo' | 'edge';
  as: string;
  principal?: string;
  via?: Surface;
  approval?: true;
  needs?: string[];
  given: string;
  when: string;
  then: string;
  test: string | string[];
}

export interface Feature {
  id: string;
  title: string;
  behaviour: string;
  tools: string[];
  surfaces: Surface[];
  dependsOn?: string[];
  acceptance: Step[];
}

export interface FeatureList {
  schema: 1;
  module: string;
  stage?: number;
  features: Feature[];
}

export interface Expect {
  ok(condition: unknown, message: string): void;
  equal(actual: unknown, expected: unknown, message: string): void;
  done<T = Record<string, unknown>>(outcome: Outcome, message: string): T;
  refused(outcome: Outcome, code: string, message: string): void;
}

export interface StepContext {
  h: Harness;
  feature: Feature;
  step: Step;
  expect: Expect;
}

export type StepBinding = (ctx: StepContext) => Promise<void>;

export type Bindings = Record<string, StepBinding>;

export interface BindingFile {
  default: Bindings;
  uses?: Record<string, readonly string[]>;
  pending?: Record<string, string>;
}
