// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { registeredTools } from './suite.ts';

const REVIEWED: Readonly<Record<string, string>> = {
  'mailboxes.connect': "its undo gives the mailbox's sign-in back at the provider, which nothing takes again, so putting the connection back leaves the mailbox waiting for its owner to sign in again",
};

const registry = await registeredTools();

it('names every tool whose undo round trip is held to undo.remadeAs, each reviewed with its reason', () => {
  const declaring = registry.tools.filter((tool) => 'tool' in tool.undo && tool.undo.remadeAs !== undefined).map((tool) => tool.name);
  expect(declaring.sort(), 'tools declaring undo.remadeAs, against the reviewed list').toEqual(Object.keys(REVIEWED).sort());
});
