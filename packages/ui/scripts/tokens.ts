// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tokensCss, tokensModule } from '../src/tokens/generate.ts';

const at = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const tokens: unknown = JSON.parse(readFileSync(at('../../../design/tokens.json'), 'utf8'));
writeFileSync(at('../src/styles/tokens.css'), tokensCss(tokens));
writeFileSync(at('../src/tokens.generated.ts'), tokensModule(tokens));
console.log('Wrote src/styles/tokens.css and src/tokens.generated.ts');
