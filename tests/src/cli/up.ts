// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { boot } from '../boot.ts';
import { fakesHandler } from './fakes-handler.ts';
import { serveLiveSocket } from '../fakes-live.ts';
import { baseName, databaseTarget, dropDatabase, serverUrl } from '../database.ts';
import { seedDemo, type DemoPart } from '../demo.ts';
import { historyClock, seedHistory, type HistorySummary } from '../history.ts';
import { buildSeededDatabase } from '../template.ts';
import { peerAddress, serve, worktreePort } from './serve.ts';

async function main(): Promise<void> {
  const server = serverUrl();
  const target = databaseTarget(`${baseName(server)}_e2eup`, server);
  await buildSeededDatabase(target, server);
  const apiPort = worktreePort('PORT_API', 40080);
  const withHistory = process.argv.includes('--history');
  const h = await boot({ database: target, googleAds: true, engine: true, trust: { trustedProxies: ['127.0.0.1', '::1'], peerAddress }, records: { fileOrigin: `http://127.0.0.1:${apiPort}` }, ...(withHistory ? { now: historyClock() } : {}) });
  const fakesPort = worktreePort('PORT_FAKES', 40082);
  const api = await serve(apiPort, (request) => h.api.fetch(request));
  const stopLive = serveLiveSocket(api, h.fakes.live);
  const fakes = await serve(fakesPort, fakesHandler(h));
  h.fakes.relay.serveAt(`http://127.0.0.1:${fakesPort}/relay`);
  for (const network of [h.fakes.facebook, h.fakes.instagram]) network.picturesAt(`http://127.0.0.1:${fakesPort}`);
  const history: HistorySummary | null = withHistory ? await seedHistory(h) : null;
  const demo: DemoPart[] | null = process.argv.includes('--demo') ? await seedDemo(h) : null;
  console.log(
    JSON.stringify({
      up: true,
      api: `http://127.0.0.1:${apiPort}`,
      fakes: `http://127.0.0.1:${fakesPort}`,
      database: target.name,
      hosts: Object.fromEntries(h.world.brands.map((brand) => [brand.name, brand.host])),
      tools: h.registry.tools.map((tool) => tool.name),
      ...(history ? { history } : {}),
      ...(demo ? { demo } : {}),
    }),
  );
  const stop = async () => {
    stopLive();
    api.close();
    fakes.close();
    await h.close();
    await dropDatabase(target, server);
    process.exit(0);
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
}

main().catch((error: unknown) => {
  console.log(`ERROR env ${String((error as Error).message ?? error).replaceAll('\n', ' ')}`);
  process.exit(3);
});
