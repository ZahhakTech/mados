// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { writeFileSync } from 'node:fs';
import { workspaceRoot } from '@mados/db';
import { restRoute } from '@mados/tools';
import { APP_ROUTES_FILE, appRoutes, appRoutesFile } from '../app-routes.ts';
import { WEB_READS_FILE, WEB_TOOLS_FILE, webReadsFile, webToolsFile } from '../web-reads.ts';
import path from 'node:path';
import { boot } from '../boot.ts';
import { baseName, databaseTarget, dropDatabase, serverUrl } from '../database.ts';
import { buildSeededDatabase } from '../template.ts';

async function main(): Promise<void> {
  const server = serverUrl();
  const target = databaseTarget(`${baseName(server)}_webreads`, server);
  await buildSeededDatabase(target, server);
  const h = await boot({ database: target });
  try {
    const file = path.join(workspaceRoot(), WEB_READS_FILE);
    const body = webReadsFile(h.registry.tools);
    const reads = h.registry.tools.filter((tool) => restRoute(tool).method === 'GET');
    writeFileSync(file, body);
    console.log(`Wrote ${path.relative(workspaceRoot(), file)}: ${reads.length} read tools of ${h.registry.tools.length}.`);
    const types = path.join(workspaceRoot(), WEB_TOOLS_FILE);
    writeFileSync(types, webToolsFile(h.registry.tools));
    console.log(`Wrote ${path.relative(workspaceRoot(), types)}: the input and answer of ${h.registry.tools.length} tools.`);
    const routes = appRoutes(workspaceRoot());
    writeFileSync(path.join(workspaceRoot(), APP_ROUTES_FILE), appRoutesFile(routes));
    console.log(`Wrote ${APP_ROUTES_FILE}: ${routes.length} pages of the web app.`);
  } finally {
    await h.close();
    await dropDatabase(target, server);
  }
}

main().catch((error: unknown) => {
  console.log(`ERROR env ${String((error as Error).message ?? error).replaceAll('\n', ' ')}`);
  process.exit(3);
});
