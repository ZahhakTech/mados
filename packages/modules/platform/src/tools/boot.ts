// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { type AnyTool, type ToolContext } from '@mados/tools';
import { Menu, Theme } from '@mados/shared/brand-look';
import type { Pool } from 'pg';
import * as z from 'zod';
import { platformTool } from '../util.ts';
import { SessionOut, sessionOf } from './people.ts';

const FINAL = new Set(['forbidden', 'not_found', 'invalid_input', 'unauthenticated', 'unknown_tool']);

const part = <T extends z.ZodType>(data: T) => z.union([z.object({ ok: z.literal(true), data }), z.object({ ok: z.literal(false), code: z.string(), message: z.string() })]);

type Part<T> = { ok: true; data: T } | { ok: false; code: string; message: string };

async function read<T>(context: ToolContext, name: string): Promise<Part<T>> {
  const answer = await context.tools.call(name, {});
  if (answer.ok) return { ok: true, data: answer.data as T };
  if (!FINAL.has(answer.error.code)) throw new Error(`${name} failed inside session.boot: ${answer.error.code}: ${answer.error.message}`);
  return { ok: false, code: answer.error.code, message: answer.error.message };
}

export interface BootOptions {
  migrator: Pool;
  parked: readonly string[];
}

export function bootTools(options: BootOptions): AnyTool[] {
  const boot = platformTool({
    name: 'session.boot',
    title: 'Read what the app shows everywhere here',
    description:
      "What every screen of the app needs in the place the call is in, in one read: the signed-in session as session.get answers it, the Brand's look as brands.theme.get answers it, the Sub-account's own menu as brands.menu.get answers it (null at Account scope), given tool names, which of them the session may call here now (session.get's may), and the modules this install parks, which the app shows as coming soon (their tools still answer). A part that its own read refuses says so with the refusal's code.",
    input: z.object({ tools: z.array(z.string().max(200)).max(200).optional() }),
    output: z.object({
      session: SessionOut,
      theme: part(Theme),
      menu: part(Menu).nullable(),
      may: z.array(z.string()),
      parked: z.array(z.string()),
    }),
    principals: ['user'],
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    callerOwn: true,
    examples: [{}],
    handler: async (input, context) => {
      const session = await sessionOf(context, options.migrator);
      const theme = await read<z.input<typeof Theme>>(context, 'brands.theme.get');
      const menu = context.tenant.subAccountId === null ? null : await read<z.input<typeof Menu>>(context, 'brands.menu.get');
      const may: string[] = [];
      const callable = input.tools?.length ? ((await context.callable?.(input.tools)) ?? new Set<string>()) : new Set<string>();
      for (const tool of new Set(input.tools ?? [])) if (callable.has(tool)) may.push(tool);
      return { session, theme, menu, may, parked: [...options.parked] };
    },
  });
  return [boot];
}
