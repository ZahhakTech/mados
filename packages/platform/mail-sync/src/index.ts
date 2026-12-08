// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export { createMailSync, type Changes, type MailSync, type MailSyncOptions, type MailboxCredentials, type MailboxProvider, type MailboxSend, type SignInResult } from './service.ts';
export { BACKFILL_DAYS, type Answers, type SendOutcome, type SyncedMail } from './types.ts';
export type { GoogleApp } from './google.ts';
export type { MicrosoftApp } from './microsoft.ts';
