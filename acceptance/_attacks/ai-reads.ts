// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import * as AI from '../contracts/ai.ts';
import { lacking } from '../_support/platform.ts';
import { ADMIN, BIRCH_ADMIN, call, done, forbidden, refused, rest, withRole } from '../_support/steps.ts';

const CSV = 'Service,Price\nRegular clean,80\nDeep clean,120\n';

const checks: AttackChecks = {
  'live-ai-agents.options answers the tools an agent accepts, the standard fields and the approved models': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const options = await done(expect, admin, AI.AgentOptions, {}, 'reading what a Live AI agent may be given');
    expect.ok(options.tools.length > 0 && options.standardFields.length > 0 && options.models.length > 0, `tools, standard fields and models: ${JSON.stringify(options).slice(0, 300)}`);
    expect.ok(options.standardFields.some((f) => /email/i.test(f)), `the standard fields name the Contact's email: ${JSON.stringify(options.standardFields)}`);
    const agent = await done(expect, admin, AI.AgentCreate, { name: `Options ${Date.now().toString(36)}` }, 'a draft Live AI agent');
    expect.ok(options.models.includes(agent.model), `the models include the agent's default model ${agent.model}: ${JSON.stringify(options.models)}`);
    const given = await done(expect, admin, AI.AgentUpdate, { id: agent.id, tools: [...options.tools] }, 'giving the agent every tool the options list');
    expect.equal([...given.tools].sort(), [...options.tools].sort(), 'every listed tool is accepted');
    const outside = 'contacts.delete';
    expect.ok(!options.tools.includes(outside), `${outside} is not offered`);
    const message = refused(expect, await call(admin, AI.AgentUpdate, { id: agent.id, tools: [outside] }), 'invalid_input', `giving the agent ${outside}`, 'tools.0');
    expect.ok(message.includes(outside), `the refusal names it: '${message}'`);
    await withRole(h, 'Sam', lacking('ai', ['view']), async () => {
      forbidden(expect, await call(rest(h, 'Sam'), AI.AgentOptions, {}), 'reading the options without view in AI');
    });
  },

  "knowledge-bases.get and .list name each table source's table, and null for every other source": async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const kb = await done(expect, admin, AI.KnowledgeCreate, { name: `Prices ${Date.now().toString(36)}`, sources: [{ kind: 'text', name: 'Hours', text: 'We open at 9.' }] }, 'a knowledge base with a text source');
    const table = await done(expect, admin, AI.TablesImport, { id: kb.id, name: 'Prices', csv: CSV }, 'importing a price table');
    const got = await done(expect, admin, AI.KnowledgeGet, { id: kb.id }, 'reading the knowledge base');
    const tableSources = got.sources.filter((s) => s.kind === 'table');
    expect.equal(tableSources.map((s) => s.tableId), [table.id], 'its table source names the imported table');
    expect.equal(got.sources.filter((s) => s.kind !== 'table').map((s) => s.tableId), [null], 'and its text source names none');
    const listed = (await done(expect, admin, AI.KnowledgeList, { limit: 200 }, 'listing knowledge bases')).knowledgeBases.find((k) => k.id === kb.id);
    expect.equal(listed?.sources.filter((s) => s.kind === 'table').map((s) => s.tableId), [table.id], 'the list names it too');
    const exported = await done(expect, admin, AI.TablesExport, { id: table.id }, 'exporting the table by that id');
    expect.ok(exported.csv.includes('Deep clean'), 'it is the price table');

    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await done(expect, birch, AI.KnowledgeCreate, { name: `Birch prices ${Date.now().toString(36)}` }, "Birch's knowledge base");
    const theirTable = await done(expect, birch, AI.TablesImport, { id: theirs.id, name: 'Prices', csv: CSV }, "Birch's price table");
    const acmes = await done(expect, admin, AI.KnowledgeList, { limit: 200 }, "listing Acme's knowledge bases");
    expect.ok(!JSON.stringify(acmes).includes(theirTable.id), "Birch's table shows nowhere in Acme's list");
    const other = await call(admin, AI.KnowledgeGet, { id: theirs.id });
    expect.ok(!other.ok && other.error.code === 'not_found', `Birch's knowledge base is not found from Acme: ${JSON.stringify(other).slice(0, 200)}`);
  },
};

export default checks;
