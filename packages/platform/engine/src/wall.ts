// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

// eslint-disable-next-line no-restricted-syntax -- the send bound's wall deadline, which must run on through a suspended host
export const wallNow = (): number => Date.now();
