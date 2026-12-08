// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { kept, type AnyTool } from '@mados/tools';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

const STEP = 'sites.generations.step';
const DRAFT = 'ai.turns.draft';
const SETTLE = 'ai.turns.settle';

interface Probe {
  draft?: Record<string, unknown>;
  inside?: boolean;
  settle?: { turnId: string; charge: boolean };
}

function standIn(step: AnyTool): AnyTool {
  return {
    ...step,
    handler: async (input, context) => {
      const probe = (input as { data?: Record<string, unknown> }).data?.['turnDraft'] as Probe | undefined;
      if (probe === undefined) return step.handler(input, context);
      const { draft } = probe;
      const drafted =
        draft === undefined
          ? null
          : probe.inside === true
            ? await context.tools.call(DRAFT, draft)
            :
              await context.outside((tools) => tools.call(DRAFT, draft), { again: 'kept-answers', limitSeconds: 200 });
      const settled = probe.settle === undefined ? null : await context.tools.call(SETTLE, probe.settle);
      const out = { generation: null, skipped: JSON.stringify({ drafted, settled }) };
      return context.activity.recorded ? out : kept(context, out);
    },
  };
}

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, tools: (deps) => defaultTools(deps).map((tool) => (tool.name === STEP ? standIn(tool) : tool)) });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => attackCheck('ai-turns-draft.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('ai.turns.draft called directly', () => {
  it('no User, App, key, assistant or editor token calls it, over REST, the CLI or MCP, and nothing is asked or held', () => check('no User, App, key, assistant or editor token calls ai.turns.draft directly'), T);
});

describe('ai.turns.draft as the studio step calls it', () => {
  it('answers its suggestion and usage on a held turn, two calls charged once when the step settles it', () => check('as the studio step will, it answers on a held turn that is charged once when settled'), T);
  it('refuses a GIF, an 8 MB PNG, five pictures and another Sub-account\'s picture before anything is held', () => check('a picture the model cannot take is refused before anything is held'), T);
  it('sends the model the picture it is given', () => check('a picture reaches the model'), T);
});

describe('no transaction held open while the model answers', () => {
  it('the first call on a turn', () => check('no connection waits in a transaction while the model answers the first call'), T);
  it('a call with a picture', () => check('no connection waits in a transaction while the model answers a call with a picture'), T);
  it('a second call on the held turn', () => check('no connection waits in a transaction while the model answers a second call on the held turn'), T);
  it('control: a call made inside the step\'s transaction is seen holding it', () => check('the probe sees a transaction held open while the model answers inside it'), T);
});
