// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, it } from 'vitest';
import { featuresThroughRelay } from './attack-provider-relay-features.ts';

const FEATURES = [
  'channels.inbox',
  'channels.workflow-send',
  'channels.send-once',
  'channels.webhooks',
  'channels.containment',
  'conversations.send',
  'conversations.attachments',
  'conversations.schedule',
  'conversations.channel-account.connect',
  'conversations.channel.provider',
  'conversations.whatsapp.calls',
  'contacts.bulk.send',
  'calendars.confirmation.send',
  'workflows.action.send',
  'workflows.action.send-channel',
  'workflows.action.call',
  'workflows.action.voicemail-drop',
  'workflows.action.ivr',
];

const EXPECTED_FAILURES: Readonly<Record<string, string>> = {};

describe('the acceptance features that send or receive texts with our carrier behind the relay', () => {
  it('every step that runs passes, as it does directly, and every ask of the carrier and every text went through the relay', async () => {
    await featuresThroughRelay({ what: 'texts', features: FEATURES, expectedFailures: EXPECTED_FAILURES, atLeast: { passed: 100, carrier: 600, sends: 500 } });
  }, 5_400_000);
});
