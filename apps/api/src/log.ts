// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { errorEntry, type ErrorContext } from '@mados/shared/log';

const SERVICES: Readonly<Record<string, string>> = { worker: 'worker', migrate: 'migrate' };

let service = 'api';
const version = process.env['MADOS_VERSION'] ?? 'dev';

export function logAs(role: string): void {
  service = SERVICES[role] ?? 'api';
}

export function log(severity: 'INFO' | 'WARNING' | 'ERROR', message: string, fields: Record<string, unknown> = {}, context: ErrorContext = {}): void {
  if (severity !== 'ERROR') {
    console.log(JSON.stringify({ severity, message, ...fields }));
    return;
  }
  const { error, ...rest } = fields;
  console.log(errorLine(message, error, context, rest));
}

export function errorLine(message: string, error: unknown, context: ErrorContext = {}, fields: Record<string, unknown> = {}): string {
  return JSON.stringify(errorEntry({ service, version }, message, error, context, fields));
}

export function reportError(source: string, error: unknown, context: ErrorContext = {}): void {
  log('ERROR', `${source} failed`, { source, error }, context);
}
