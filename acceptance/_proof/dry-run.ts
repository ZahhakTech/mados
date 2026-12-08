// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadFeatureLists, runAcceptance, webOnly } from '../../tests/src/acceptance/runner.ts';
import type { BindingFile } from '../../tests/src/acceptance/types.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const modules = new Set(process.argv.slice(2));
const lists = loadFeatureLists(path.join(root, 'features')).filter((list) => !modules.size || modules.has(list.module));

let problems = 0;
const problem = (text: string) => {
  problems++;
  console.log(text);
};
const files = new Map<string, BindingFile>();
const linked = new Set<string>();
const tally = { bound: 0, pending: 0, web: 0 };
for (const list of lists) {
  for (const feature of list.features) {
    for (const step of feature.acceptance) {
      for (const link of Array.isArray(step.test) ? step.test : [step.test]) {
        const [file = '', key = ''] = link.split('#');
        linked.add(`${file}#${key}`);
        if (!files.has(file)) {
          const full = path.join(root, file);
          if (!existsSync(full)) {
            problem(`MISSING FILE ${file}`);
            files.set(file, { default: {} });
            continue;
          }
          try {
            files.set(file, (await import(pathToFileURL(full).href)) as BindingFile);
          } catch (error) {
            problem(`DOES NOT LOAD ${file}: ${String(error)}`);
            files.set(file, { default: {} });
          }
        }
        const bindings = files.get(file) ?? { default: {} };
        const bound = key in bindings.default;
        const why = bindings.pending?.[key];
        if (bound && why && webOnly([why])) tally.web++;
        else if (bound && why) problem(`BOTH ${link}`);
        else if (!bound && !why) problem(`NEITHER ${link}`);
        else if (bound) tally.bound++;
        else tally.pending++;
      }
    }
  }
}
for (const [file, bindings] of files) {
  for (const key of [...Object.keys(bindings.default), ...Object.keys(bindings.uses ?? {}), ...Object.keys(bindings.pending ?? {})]) {
    if (!linked.has(`${file}#${key}`)) problem(`ORPHAN ${file}#${key}`);
  }
}

const status = await runAcceptance({ root, tools: [], boot: () => Promise.reject(new Error('the dry run boots nothing')) });
const results: Record<string, number> = {};
for (const feature of Object.values(status.features)) {
  if (modules.size && !modules.has(feature.module)) continue;
  for (const [id, step] of Object.entries(feature.steps)) {
    results[step.result] = (results[step.result] ?? 0) + 1;
    if (step.result !== 'not-built') problem(`NOT NOT-BUILT ${feature.title} ${id}: ${step.result} ${step.reason ?? ''}`);
  }
}
console.log(`steps bound ${tally.bound}, pending ${tally.pending}, web steps waiting with a binding ${tally.web}; with nothing registered: ${JSON.stringify(results)}`);
process.exit(problems ? 1 : 0);
