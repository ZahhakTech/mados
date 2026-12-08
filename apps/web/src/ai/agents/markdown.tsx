// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { MarkdownText } from '../../shared/markdown.tsx';

export function ReplyText({ text }: { text: string }) {
  return <MarkdownText text={text} />;
}
