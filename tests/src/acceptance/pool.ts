// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AcceptancePool, FeatureStatus } from './runner.ts';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function filePool(dir: string): AcceptancePool & { published(): Map<string, FeatureStatus> } {
  const claims = path.join(dir, 'claims');
  const done = path.join(dir, 'done');
  mkdirSync(claims, { recursive: true });
  mkdirSync(done, { recursive: true });
  const file = (id: string) => path.join(done, `${id}.json`);
  return {
    claim(id) {
      try {
        writeFileSync(path.join(claims, id), String(process.pid), { flag: 'wx' });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
    },
    read(id) {
      const claim = path.join(claims, id);
      if (existsSync(file(id))) {
        const status = JSON.parse(readFileSync(file(id), 'utf8')) as FeatureStatus;
        if (status.recheck) {
          const owner = existsSync(claim) ? Number(readFileSync(claim, 'utf8')) : 0;
          if (owner && !alive(owner)) {
            delete status.recheck;
            this.publish(id, status);
          }
        }
        return status;
      }
      const pid = existsSync(claim) ? Number(readFileSync(claim, 'utf8')) : 0;
      if (!pid || alive(pid)) return undefined;
      const stopped: FeatureStatus = {
        module: '',
        title: id,
        status: 'failing',
        steps: { stopped: { kind: 'failure', result: 'fail', reason: `the acceptance part running it (process ${pid}) stopped before it finished` } },
      };
      this.publish(id, stopped);
      return stopped;
    },
    publish(id, status) {
      const temp = path.join(done, `.${id}.${process.pid}`);
      writeFileSync(temp, JSON.stringify(status));
      renameSync(temp, file(id));
    },
    published() {
      const out = new Map<string, FeatureStatus>();
      for (const name of readdirSync(done)) {
        if (!name.endsWith('.json') || name.startsWith('.')) continue;
        out.set(name.slice(0, -'.json'.length), JSON.parse(readFileSync(path.join(done, name), 'utf8')) as FeatureStatus);
      }
      return out;
    },
  };
}
