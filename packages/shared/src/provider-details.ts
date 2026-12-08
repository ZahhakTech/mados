// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const MARK = '\n\nDetails: ';

export function withDetails(plain: string, theirs: string | null | undefined): string {
  const said = (theirs ?? '').trim();
  return said === '' || said === plain.trim() ? plain : `${plain}${MARK}${said}`;
}

export function splitDetails(message: string): { plain: string; details: string | null } {
  const at = message.indexOf(MARK);
  return at === -1 ? { plain: message, details: null } : { plain: message.slice(0, at), details: message.slice(at + MARK.length) };
}
