// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface ServiceContext {
  service: string;
  version: string;
}

export interface ErrorContext {
  tool?: string;
  request?: { method: string; path: string; status?: number };
}

export function loggedPath(path: string): string {
  const bare = path.split(/[?#]/)[0] ?? '';
  return bare
    .split('/')
    .map((segment) => (segment.includes('@') || segment.includes('%40') || (segment.length >= 12 && !/^[a-z]+(?:[-_.][a-z]+)*$/.test(segment)) ? ':token' : segment))
    .join('/');
}

export const REPORTED_ERROR_TYPE = 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent';

function stackOf(error: unknown): string | null {
  const stack = error instanceof Error ? error.stack : undefined;
  return typeof stack === 'string' && /\n\s+at /.test(stack) ? stack : null;
}

function wordsOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

export function errorEntry(service: ServiceContext, what: string, error: unknown, context: ErrorContext = {}, fields: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const stack = stackOf(error);
  const request = context.request;
  const httpRequest = request === undefined ? undefined : { method: request.method, url: loggedPath(request.path), ...(request.status === undefined ? {} : { responseStatusCode: request.status }) };
  return {
    ...fields,
    severity: 'ERROR',
    message: what,
    ...(stack !== null ? { stack_trace: stack } : error === undefined ? {} : { error: wordsOf(error) }),
    '@type': REPORTED_ERROR_TYPE,
    serviceContext: { service: service.service, version: service.version },
    context: { ...(httpRequest === undefined ? {} : { httpRequest }), ...(stack === null ? { reportLocation: { functionName: context.tool ?? what } } : {}) },
    ...(context.tool === undefined ? {} : { tool: context.tool }),
  };
}
