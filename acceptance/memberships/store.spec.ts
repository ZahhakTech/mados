// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';

const WHY = 'needs the member app on a phone, and the harness drives no mobile app';

export const pending: BindingFile['pending'] = {
  'memberships.offer.mobile.ac1': WHY,
  'memberships.offer.mobile.ac2': WHY,
  'memberships.offer.mobile.ac3': WHY,
  'memberships.offer.mobile.ac4': WHY,
  'memberships.offer.mobile.ac5': WHY,
  'memberships.offer.mobile.ac6': 'needs push to the member app on a phone, and no tool sends push to Members yet',
  'memberships.offer.mobile.ac7': WHY,
  'memberships.offer.mobile.ac8': WHY,
  'memberships.offer.mobile.ac9': "compares the web portal with 'Gold' hidden in the member app on iOS, and the harness drives no mobile app",
};

export default {} satisfies Bindings;
