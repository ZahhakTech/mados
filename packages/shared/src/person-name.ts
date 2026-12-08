// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export function splitName(whole: string): { firstName?: string; lastName?: string } {
  const [first, ...rest] = whole.split(/\s+/).filter((word) => word !== '');
  return { ...(first === undefined ? {} : { firstName: first }), ...(rest.length === 0 ? {} : { lastName: rest.join(' ') }) };
}
