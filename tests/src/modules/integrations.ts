// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findProviderConnection } from '@mados/db';
import { createIntegrations } from '@mados/integrations';
import { SLACK_PROVIDER } from '../fakes-slack.ts';
import { defineHarnessModule } from './define.ts';

export default defineHarnessModule({
  name: 'integrations',
  after: ['records'],
  compose({ fakes, pools, now }) {
    const integrations = createIntegrations({ slack: fakes.slack.api, now, findConnection: (provider, ref) => findProviderConnection(pools.app, provider, ref) });
    return { tools: integrations.tools, undoTargets: integrations.undoTargets, webhooks: { [SLACK_PROVIDER]: 'slack.events.receive' } };
  },
});
