// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { writeFileSync } from 'node:fs';
import { sampleClientSource } from '../src/sample/generate.ts';

const target = new URL('../src/sample/client.generated.ts', import.meta.url);
writeFileSync(target, sampleClientSource());
console.log(`wrote ${target.pathname}`);
