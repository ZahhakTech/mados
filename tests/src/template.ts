// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { createMigratedDatabase, databaseTarget, dropDatabase, harnessPrefix, sealTemplate, serverUrl, templateTarget, type DatabaseTarget } from './database.ts';
import { seedDatabase, seedEmptyInstall } from './seed.ts';

export async function buildSeededDatabase(target: DatabaseTarget, server: string = serverUrl()): Promise<DatabaseTarget> {
  await createMigratedDatabase(target, server);
  try {
    await seedDatabase(target.migrator);
  } catch (err) {
    await dropDatabase(target, server);
    throw err;
  }
  return target;
}

export async function buildTemplate(server: string = serverUrl()): Promise<DatabaseTarget> {
  const target = await buildSeededDatabase(templateTarget(server), server);
  await sealTemplate(target, server);
  return target;
}

let emptyInstall: Promise<DatabaseTarget> | null = null;

export function emptyInstallTemplate(server: string = serverUrl()): Promise<DatabaseTarget> {
  emptyInstall ??= (async () => {
    const target = databaseTarget(`${harnessPrefix(server)}_empty_${randomBytes(4).toString('hex')}`, server);
    await createMigratedDatabase(target, server);
    try {
      await seedEmptyInstall(target.migrator);
    } catch (err) {
      await dropDatabase(target, server);
      throw err;
    }
    await sealTemplate(target, server);
    return target;
  })();
  return emptyInstall;
}
