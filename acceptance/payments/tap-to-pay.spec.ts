// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { LATER_STAGE, NO_MOBILE } from '../_support/money.ts';

const WHY = `${LATER_STAGE('tap to pay in the team app')}; ${NO_MOBILE}`;

export const pending: BindingFile['pending'] = {
  'payments.tap-to-pay.charge.ac1': WHY,
  'payments.tap-to-pay.charge.ac2': WHY,
  'payments.tap-to-pay.charge.ac3': WHY,
};

export default {} satisfies Bindings;
