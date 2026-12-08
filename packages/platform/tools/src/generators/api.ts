// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Hono } from 'hono';
import type { Runtime } from '../../runtime/index.ts';
import type { ScriptRunner } from './code-mode.ts';
import { createMcpHandler } from './mcp.ts';
import type { Authenticate } from './rest.ts';
import { createRestRoutes } from './rest.ts';

export interface ApiOptions {
  runtime: Runtime;
  authenticate: Authenticate;
  mcpPath?: string;
  linkKey?: string | Buffer;
  hostOf?: (request: Request) => string;
  codeMode?: ScriptRunner;
}

export function createApiApp(options: ApiOptions): Hono {
  const app = createRestRoutes(options);
  const mcp = createMcpHandler(options);
  app.all(options.mcpPath ?? '/mcp', (c) => mcp(c.req.raw));
  return app;
}
