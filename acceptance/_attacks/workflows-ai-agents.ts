// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { ModelAnswer } from '../../tests/src/fakes-ai.ts';
import { aiSeen, liveAgent, nextAiReply, noAiReply, script, smsAgent, textAgent, textUnanswered, adminOf, type AgentInput } from '../_support/live-agents.ts';
import { ada, bob, userId } from '../_support/steps.ts';
import { away } from '../_support/workflows.ts';

type Contact = { id: string; phone: string | null };

const checks: AttackChecks = {
  async 'the agent kit'({ h, expect }) {
    return {
      smsAgent: (definition: AgentInput, name?: string) => smsAgent(h, expect, definition, name),
      liveAgent: (definition: AgentInput, name?: string, subAccount?: string) => liveAgent(h, expect, definition, name, adminOf(h, subAccount)),
      ada: () => ada(h, expect),
      bob: () => bob(h, expect),
      textAgent: (contact: Contact, body: string, answers: readonly ModelAnswer[], what: string) => textAgent(h, expect, contact, body, answers, what),
      textUnanswered: (contact: Contact, body: string, what: string) => textUnanswered(h, expect, contact, body, what),
      script: (answers: readonly ModelAnswer[]) => script(h, answers),
      aiSeen: (contactId: string) => aiSeen(h, expect, contactId),
      nextAiReply: (contactId: string, seen: ReadonlySet<string>, what: string) => nextAiReply(h, expect, contactId, seen, what),
      noAiReply: (contactId: string, seen: ReadonlySet<string>, what: string) => noAiReply(h, expect, contactId, seen, what),
      away: <T>(who: string, fn: () => Promise<T>) => away(h, who, fn),
      userId: (who: string) => userId(h, who),
    };
  },
};

export default checks;
