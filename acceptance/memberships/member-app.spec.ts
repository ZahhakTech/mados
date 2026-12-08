// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';

const WHY = 'needs the member app on a phone, and the harness drives no mobile app';

export const pending: BindingFile['pending'] = {
  'memberships.app.neutral.ac1': WHY,
  'memberships.app.neutral.ac2': WHY,
  'memberships.app.neutral.ac3': WHY,
  'memberships.app.neutral.ac4': WHY,
  'memberships.app.neutral.ac5': WHY,
};

export default {} satisfies Bindings;
