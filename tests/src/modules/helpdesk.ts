// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHelpdesk } from '@mados/helpdesk';
import { defineHarnessModule } from './define.ts';

export default defineHarnessModule({
  name: 'helpdesk',
  after: ['records'],
  compose() {
    const helpdesk = createHelpdesk();
    return { tools: helpdesk.tools, undoTargets: helpdesk.undoTargets };
  },
});
