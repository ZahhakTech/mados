// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { parentPort, workerData } from 'node:worker_threads';
import type { JsonSchema } from '@mados/tools';
import fc from 'fast-check';
import { arbitraryFor } from '../src/invariants/arbitrary.ts';

const asked = workerData as { schema: JsonSchema; draws: number };
parentPort?.postMessage(fc.sample(arbitraryFor(asked.schema), { numRuns: asked.draws, seed: 20261111 }));
