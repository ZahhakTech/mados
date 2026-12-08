// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createTasks } from '@mados/tasks';
import { defineHarnessModule } from './define.ts';

export default defineHarnessModule({
  name: 'tasks',
  after: ['records', 'contacts'],
  compose({ now }) {
    const tasks = createTasks({ now });
    return { tools: tasks.tools, undoTargets: tasks.undoTargets };
  },
});
