// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { acmeAndBirch, dottedTools, granted, isRecord, patternsIn, said, type Called, type ListedTool } from '../_support/mcp-wire.ts';
import { sub } from '../_support/platform.ts';

const GRANT = ['grants.create'] as const;

export const uses: BindingFile['uses'] = {
  'platform.mcp.lean.ac1': [...GRANT, 'clients.list'],
  'platform.mcp.lean.ac2': [...GRANT],
  'platform.mcp.lean.ac3': [...GRANT],
  'platform.mcp.lean.ac4': [...GRANT],
  'platform.mcp.lean.ac5': [...GRANT, 'contacts.list', 'clients.list'],
  'platform.mcp.lean.ac6': [...GRANT, 'contacts.create', 'contacts.update'],
  'platform.mcp.lean.ac7': [...GRANT],
  'platform.mcp.lean.ac8': [...GRANT, 'tasks.create'],
  'platform.mcp.lean.ac9': [...GRANT, 'tasks.create'],
  'platform.mcp.lean.ac10': [...GRANT, 'contacts.create', 'contacts.list'],
  'platform.mcp.lean.ac11': [...GRANT, 'sites.projects.create', 'sites.files.write'],
};

const META = new Set(['actions_search', 'actions_run_read', 'actions_run_write']);
const SAM = 'Sam';

const samFull = (h: Parameters<typeof granted>[0], expect: Parameters<typeof granted>[1]) => granted(h, expect, SAM, { subAccountIds: [sub(h, 'Acme')], access: 'full' });

function judgeList(h: Parameters<typeof dottedTools>[0], expect: Parameters<typeof granted>[1], tools: ListedTool[], who: string): void {
  tools = tools.filter((t) => t.name !== 'notes_add');
  const core = tools.filter((t) => !META.has(t.name));
  expect.ok(core.length >= 30 && core.length <= 50, `${who}: between 30 and 50 core tools (${core.length})`);
  const names = tools.map((t) => t.name);
  expect.equal(names, [...names].sort(), `${who}: sorted by name`);
  const badNames = core.filter((t) => !/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(t.name)).map((t) => t.name);
  expect.equal(badNames, [], `${who}: every name is thing_verb`);
  const notUseThis = core.filter((t) => !t.description.startsWith('Use this')).map((t) => t.name);
  expect.equal(notUseThis, [], `${who}: every description starts 'Use this'`);
  const unmarked = tools.filter((t) => typeof t.annotations?.readOnlyHint !== 'boolean').map((t) => t.name);
  expect.equal(unmarked, [], `${who}: every tool is marked as reading or not`);
  const patterns = tools.flatMap((t) => patternsIn(t.inputSchema).map((p) => `${t.name} ${p}`));
  expect.equal(patterns, [], `${who}: no schema holds a pattern`);
  const dotted = tools.flatMap((t) => dottedTools(h, `${t.description} ${JSON.stringify(t.inputSchema)}`).map((d) => `${t.name}: ${d}`));
  expect.equal(dotted, [], `${who}: no description names a tool by its dotted name`);
}

const words = (c: Called) => `${c.text} ${c.error?.message ?? ''} ${c.next ?? ''}`;

export default {
  'platform.mcp.lean.ac1': async ({ h, expect }) => {
    judgeList(h, expect, await (await acmeAndBirch(h, expect)).wire.list(), 'a Grant over Acme and Birch');
    judgeList(h, expect, await (await samFull(h, expect)).wire.list(), 'a Grant over Acme alone');
  },

  'platform.mcp.lean.ac2': async ({ h, expect }) => {
    const { wire } = await acmeAndBirch(h, expect);
    for (const query of ['merge two contacts', 'refund a payment', 'publish a website', 'send a review request', 'pause an ad']) {
      const short = await wire.tool('actions_search', { query, limit: 20 });
      expect.ok(short.ok, `searching '${query}' (${said(short)})`);
      const actions = Array.isArray(short.structured['actions']) ? short.structured['actions'].filter(isRecord) : [];
      for (const x of actions.filter((y) => String(y['purpose'] ?? '').endsWith('…'))) {
        const purpose = String(x['purpose']);
        const tool = h.registry.tools.find((t) => t.name.replace(/[.-]/g, '_') === String(x['name']));
        const words = purpose.slice(0, -1).trim().split(/\s+/);
        const last = words.at(-1) ?? '';
        const own = (tool?.description ?? '').split(/\s+/);
        expect.ok(last.length > 0 && own.includes(last), `${String(x['name'])}'s purpose is cut after a whole word of its description (${purpose})`);
      }
      expect.equal(dottedTools(h, JSON.stringify(actions)), [], `no tool found for '${query}' is named by its dotted name`);
      const names = actions.slice(0, 5).map((a) => String(a['name']));
      const full = await wire.tool('actions_search', { detail: 'full', names });
      expect.ok(full.ok, `describing ${names.join(', ')} in full (${said(full)})`);
      const schemas = Array.isArray(full.structured['actions']) ? full.structured['actions'].filter(isRecord) : [];
      expect.equal(schemas.flatMap((a) => patternsIn(a['input'] ?? a['inputSchema'] ?? {})), [], 'no full schema holds a pattern');
      expect.equal(dottedTools(h, JSON.stringify(schemas)), [], 'no full schema names a tool by its dotted name');
    }
    const site = await wire.tool('actions_search', { query: 'connect a custom domain to a website', limit: 10 });
    expect.ok(!/\b[a-z]+_com\b/.test(site.text), 'web addresses such as example.com stay as they are');
  },

  'platform.mcp.lean.ac3': async ({ h, expect }) => {
    const { wire } = await samFull(h, expect);
    const started = await wire.send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'assistant', version: '1' } });
    const instructions = isRecord(started.body['result']) ? String(started.body['result']['instructions'] ?? '') : '';
    expect.ok(instructions.length > 0 && instructions.length < 1000, `the server's instructions are under 1,000 characters (${instructions.length})`);
  },

  'platform.mcp.lean.ac4': async ({ h, expect }) => {
    const { wire } = await samFull(h, expect);
    const out = await wire.tool('actions_run_read', { action: 'zzqx_wvut_plmk', input: {} });
    expect.ok(!out.ok, `an action nothing like any is refused (${said(out)})`);
    expect.ok(/actions_search|search/i.test(words(out)), `it says to search actions (${words(out)})`);
    expect.ok(!/Closest:\s*\./.test(words(out)), 'with no empty list of close names');
  },

  'platform.mcp.lean.ac5': async ({ h, expect }) => {
    const { wire } = await acmeAndBirch(h, expect);
    const out = await wire.tool('contacts_list', {});
    expect.ok(!out.ok, `the call is refused (${said(out)})`);
    expect.ok(/clients_list/.test(words(out)), `it names the next tool as the assistant calls it (${words(out)})`);
    expect.equal(dottedTools(h, words(out)), [], 'and no tool by its dotted name');
  },

  'platform.mcp.lean.ac6': async ({ h, expect }) => {
    const { wire } = await granted(h, expect, SAM, { subAccountIds: [sub(h, 'Acme')], access: 'read-draft' });
    const update = (await wire.list()).find((t) => t.name === 'contacts_update');
    expect.ok(update === undefined || update.annotations?.readOnlyHint === false, 'the tool that changes a Contact, where listed, is marked as changing something');
    const out = await wire.tool('contacts_update', { id: '00000000-0000-7000-8000-000000000000', firstName: 'Ada' });
    expect.ok(!out.ok, `the change is refused (${said(out)})`);
    expect.ok(/grant|connection|read and draft|may not/i.test(words(out)), `the refusal names the Grant (${words(out)})`);
  },

  'platform.mcp.lean.ac7': async ({ h, expect }) => {
    const { wire } = await acmeAndBirch(h, expect);
    const out = await wire.tool('session_get', {});
    expect.ok(out.ok, `asking who it is (${said(out)})`);
    const user = isRecord(out.structured['user']) ? out.structured['user'] : {};
    expect.equal(user['name'], h.world.user('Owner of Harbor').name, 'it learns the User it acts for');
    const places = Array.isArray(out.structured['subAccounts']) ? out.structured['subAccounts'].filter(isRecord).map((s) => s['name']).sort() : [];
    expect.equal(places, ['Acme', 'Birch'], 'the Sub-accounts it may name');
    expect.ok(isRecord(out.structured['grant']) && typeof out.structured['grant']['access'] === 'string', 'and what its Grant allows');
  },

  'platform.mcp.lean.ac8': async ({ h, expect }) => {
    const { wire } = await samFull(h, expect);
    const out = await wire.tool('tasks_create', { dueAt: '2027-03-01T09:00:00Z' });
    expect.ok(!out.ok, `a Task with no title is refused (${said(out)})`);
    expect.ok(/title/i.test(words(out)) && !/Fix the fields named and call again\.?\s*$/.test(out.error?.message ?? ''), `the refusal names the title and why (${words(out)})`);
  },

  'platform.mcp.lean.ac9': async ({ h, expect }) => {
    const { wire } = await samFull(h, expect);
    const out = await wire.tool('tasks_create', { title: 'Call Ada back', dueAt: '2027-03-01T09:00:00-07:00' });
    expect.ok(out.ok, `a due time with its offset is taken (${said(out)})`);
    expect.equal(new Date(String(out.structured['dueAt'])).toISOString(), '2027-03-01T16:00:00.000Z', 'the Task is due at that instant');
  },

  'platform.mcp.lean.ac10': async ({ h, expect }) => {
    const { wire } = await acmeAndBirch(h, expect);
    const stamp = Date.now().toString(36);
    for (const place of ['Acme', 'Birch']) {
      const made = await wire.tool('contacts_create', { sub_account: place, firstName: 'Maya', lastName: `Collins ${place}`, email: `maya.${place.toLowerCase()}.${stamp}@example.com` });
      expect.ok(made.ok, `adding a Contact in ${place} (${said(made)})`);
    }
    const all = await wire.tool('contacts_list', { sub_account: 'all', filter: { field: 'firstName', op: 'is', value: 'Maya' } });
    expect.ok(all.ok, `listing Contacts in every Sub-account at once (${said(all)})`);
    const text = JSON.stringify(all.structured);
    for (const place of ['Acme', 'Birch']) expect.ok(text.includes(`Collins ${place}`) && text.includes(`"${place}"`), `${place}'s Contact comes back under its name (${text.slice(0, 400)})`);
  },
  'platform.mcp.lean.ac11': async ({ h, expect }) => {
    const { wire } = await samFull(h, expect);
    const made = await wire.tool('sites_projects_create', { type: 'website', name: `Acme home ${Date.now().toString(36)}` });
    expect.ok(made.ok, `making a website (${said(made)})`);
    const pages = Array.isArray(made.structured['pages']) ? made.structured['pages'].filter(isRecord) : [];
    const pageId = String(pages[0]?.['id'] ?? '');
    const page = { format: 1, kind: 'web', body: [{ type: 'heading', props: { text: 'Plumbing you can trust' } }] };
    const out = await wire.tool('sites_files_write', { projectId: made.structured['id'], files: [{ path: `pages/${pageId}.json`, content: JSON.stringify(page) }] });
    expect.ok(out.ok, `writing the page (${said(out)})`);
    const files = Array.isArray(out.structured['files']) ? out.structured['files'].filter(isRecord) : [];
    expect.ok(files.length > 0 && files.every((f) => typeof f['path'] === 'string' && typeof f['kind'] === 'string'), `the answer names the files written and their kinds (${JSON.stringify(files).slice(0, 300)})`);
    expect.equal(files.filter((f) => 'content' in f).map((f) => f['path']), [], 'and holds none of their text');
    expect.ok(!out.text.includes('Plumbing you can trust') && !out.text.includes('"tokens"'), "the answer's words hold no file text either");
  },
} satisfies Bindings;
