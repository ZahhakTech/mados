// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../../../src/acceptance/types.ts';

export const uses: BindingFile['uses'] = {
  'extra.items.tag.ac1': ['fixture.get'],
  'extra.items.tag.ac2': ['fixture.archive'],
};

export const pending: BindingFile['pending'] = {
  'extra.items.tag.ac3': 'the harness has no session for this principal yet',
  'extra.items.gone.ac1': 'links to no step',
};

export default {
  'extra.items.tag.ac1': () => Promise.resolve(),
  'extra.items.tag.ac2': () => Promise.reject(new Error('a step waiting on a tool must not run')),
} satisfies Bindings;
