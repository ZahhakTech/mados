// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fieldsInWords, type ToolErrorBody } from '@mados/tools';

const WORDS_SAID = 2_000;

const NOT_FOUND_IS_FINAL =
  'Nothing here has that id, or it is not yours to see; the same id will answer the same from any tool, so do not try it again. If you were given a name or another detail, search by that once; otherwise say that you could not find it.';

export function refusalForModel(error: Pick<ToolErrorBody, 'message' | 'fields' | 'suggestions' | 'next' | 'retryAfterSeconds'> & { code?: string }): string {
  const parts = [error.message];
  if (error.code === 'not_found') parts.push(NOT_FOUND_IS_FINAL);
  const fields = fieldsInWords(error);
  if (fields !== null) parts.push(fields);
  if (error.suggestions?.length) parts.push(`Did you mean: ${error.suggestions.slice(0, 8).join(', ')}?`);
  if (error.next) parts.push(error.next);
  if (error.retryAfterSeconds !== undefined) parts.push(`Try again in ${error.retryAfterSeconds} seconds.`);
  const words = parts.join(' ');
  return words.length <= WORDS_SAID ? words : `${words.slice(0, WORDS_SAID)}...`;
}
