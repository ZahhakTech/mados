// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { STAGE } from '../_support/platform.ts';

const WHY = STAGE(6, 'branded team app builds and the store submissions behind them');

export const pending: BindingFile['pending'] = {
  'platform.mobile.branded-app.ac1': WHY,
  'platform.mobile.branded-app.ac2': WHY,
  'platform.mobile.branded-app.ac3': WHY,
  'platform.mobile.branded-app.ac4': WHY,
  'platform.mobile.branded-app.ac5': WHY,
};

export default {} satisfies Bindings;
