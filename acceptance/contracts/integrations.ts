// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Instant } from './shared-stage3.ts';
import { Id, contract, z } from './shared.ts';

export const SlackChannel = z.string().regex(/^#[a-z0-9._-]+$/);

export const SlackConnection = z.object({
  id: Id,
  subAccountId: Id,
  workspace: z.string(),
  channels: z.array(SlackChannel),
  status: z.enum(['connected', 'revoked', 'disconnected']),
  connectedBy: Id,
  connectedAt: Instant,
});

export const SlackConnect = contract({
  name: 'slack.connections.create',
  input: z.object({
    code: z.string().optional(),
    error: z.string().optional(),
    channels: z.array(SlackChannel).min(1),
  }),
  output: SlackConnection,
  errors: {
    forbidden: 'no manage-settings in Integrations',
    invalid_input: 'fields[].path "code": Slack was not connected (cancelled or refused; the message says so); "channels.<n>": not in the workspace',
    approval_required: 'an internal agent: it stores a key',
  },
});

export const SlackDisconnect = contract({
  name: 'slack.connections.delete',
  input: z.object({ id: Id }),
  output: SlackConnection.extend({ affectedWorkflows: z.array(z.object({ id: Id, name: z.string() })) }),
  errors: { forbidden: 'no manage-settings in Integrations' },
});

export const SlackPost = contract({
  name: 'slack.messages.post',
  input: z.object({ connectionId: Id, channel: SlackChannel, text: z.string().min(1) }),
  output: z.object({ channel: SlackChannel, link: z.string(), postedAt: Instant }),
  errors: {
    invalid_input: 'fields[].path "channel": not allowed by the connection (the message names the allowed channels); "connectionId": revoked or disconnected',
  },
});
