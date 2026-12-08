// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { SEND_LIMIT_CHECK, holdOutsideSendLimit } from '@mados/engine';
import { NeedsPerson, type ToolContext } from '@mados/tools';
import { normalHost } from './network.ts';

export { SEND_LIMIT_CHECK };

declare const HELD: unique symbol;

export interface HeldHosts {
  readonly hosts: readonly string[];
  readonly [HELD]: true;
}

const MADE = Symbol.for('@mados/code-runtime held hosts');
const shared = globalThis as unknown as Record<symbol, WeakSet<object> | undefined>;
const made: WeakSet<object> = (shared[MADE] ??= new WeakSet<object>());

function make(hosts: readonly string[]): HeldHosts {
  const held = Object.freeze({ hosts: Object.freeze([...hosts]) }) as unknown as HeldHosts;
  made.add(held);
  return held;
}

export const NO_HOSTS: HeldHosts = make([]);

export function isHeldHosts(value: unknown): value is HeldHosts {
  return typeof value === 'object' && value !== null && made.has(value);
}

export type AskPerson = (reason: string) => Promise<void>;

export async function holdCodeReach(context: ToolContext, hosts: readonly string[], what: string, ask?: AskPerson): Promise<HeldHosts> {
  const listed = [...new Set(hosts.map(normalHost).filter((host): host is string => host !== null))].sort();
  if (listed.length > 0) {
    try {
      await holdOutsideSendLimit(context, { to: listed });
    } catch (error) {
      if (!(error instanceof NeedsPerson)) throw error;
      const named = `${listed.slice(0, 5).join(', ')}${listed.length > 5 ? ` and ${listed.length - 5} more` : ''}`;
      const reason = `${what} may send to ${named} from code. ${error.message}`.slice(0, 500);
      if (ask === undefined) throw new NeedsPerson(error.kind, reason);
      await ask(reason);
    }
  }
  return make(listed);
}
