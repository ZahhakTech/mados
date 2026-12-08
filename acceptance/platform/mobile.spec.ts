// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { NO_MOBILE } from '../_support/platform.ts';

const WHY = NO_MOBILE;

export const pending: BindingFile['pending'] = {
  'platform.mobile.sign-in.ac1': WHY,
  'platform.mobile.sign-in.ac2': WHY,
  'platform.mobile.sign-in.ac3': WHY,
  'platform.mobile.sign-in.ac4': WHY,
  'platform.mobile.sign-in.ac5': WHY,
  'platform.mobile.sign-in.ac6': WHY,
  'platform.mobile.offline.ac1': WHY,
  'platform.mobile.offline.ac2': WHY,
  'platform.mobile.offline.ac3': WHY,
  'platform.mobile.offline.ac4': WHY,
  'platform.mobile.offline.ac5': WHY,
  'platform.mobile.offline.ac6': WHY,
  'platform.mobile.push.ac1': WHY,
  'platform.mobile.push.ac2': WHY,
  'platform.mobile.push.ac3': WHY,
  'platform.mobile.push.ac4': WHY,
  'platform.mobile.card-scan.ac1': WHY,
  'platform.mobile.card-scan.ac2': WHY,
  'platform.mobile.card-scan.ac3': WHY,
  'platform.mobile.card-scan.ac4': WHY,
  'platform.mobile.deep-link.ac1': WHY,
  'platform.mobile.deep-link.ac2': WHY,
  'platform.mobile.deep-link.ac3': WHY,
  'platform.mobile.deep-link.ac4': WHY,
  'platform.mobile.no-purchase.ac1': WHY,
  'platform.mobile.no-purchase.ac2': WHY,
  'platform.mobile.no-purchase.ac3': WHY,
  'platform.mobile.no-purchase.ac4': WHY,
};

export default {} satisfies Bindings;
