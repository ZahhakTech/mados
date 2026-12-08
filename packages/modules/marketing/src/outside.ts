// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Refusal } from './providers.ts';

export interface Thrown extends Refusal {
  thrown: unknown;
}

/** @outside */
export async function answerOf<T>(ask: () => Promise<T>): Promise<T | Thrown> {
  try {
    return await ask();
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error), thrown: error };
  }
}

export function threw(answer: unknown): answer is Thrown {
  return typeof answer === 'object' && answer !== null && 'thrown' in answer;
}
