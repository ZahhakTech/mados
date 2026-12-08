// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ScriptRunner } from '@mados/tools';
import { NO_HOSTS } from './hold.ts';
import { StopRun, ToolFailure, type CodeRuntime } from './runtime.ts';

export function scriptRunner(runtime: CodeRuntime): ScriptRunner {
  return {
    run: (script) =>
      runtime.run({
        tenant: script.tenant,
        source: script.source,
        inputs: script.inputs,
        ...(script.shared === undefined ? {} : { sharedInputs: script.shared }),
        secrets: {},
        reach: NO_HOSTS,
        nodeThreads: false,
        limits: script.limits,
        callTool: async (name, input, stopped) => {
          const answer = await script.call(name, input, stopped);
          if ('stop' in answer) throw new StopRun();
          if (!answer.ok) throw new ToolFailure(answer.code, answer.message, answer.fields);
          return answer.value;
        },
      }),
  };
}
