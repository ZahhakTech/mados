// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords, ok, rest, OWNER } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const person = () => rest(h, OWNER, 'Acme');
const agent = () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');

const page = (heading: string) => ({
  path: 'index',
  document: {
    format: 1,
    kind: 'email',
    body: [
      { type: 'heading', props: { text: heading } },
      { type: 'text', props: { text: 'Thanks for joining us.' } },
    ],
  },
});
const headingOf = (project: { pages?: { document?: { body?: { props?: { text?: string } }[] } }[] }): string | undefined => project.pages?.[0]?.document?.body?.[0]?.props?.text;

describe('builder.projects.update', () => {
  async function madeAndEdited(): Promise<string> {
    const made = ok<{ id: string }>(await person().call('builder.projects.create', { name: `Welcome ${randomUUID().slice(0, 6)}`, kind: 'email', pages: [page('First')] }), 'a project');
    ok(await agent().call('builder.projects.get', { id: made.id }), 'the agent reads it');
    ok(await person().call('builder.projects.update', { id: made.id, pages: [page("The person's edit")] }), 'the person edits it after');
    return made.id;
  }

  it("regression: an agent's save without expectedVersion, after a person's newer edit, is refused as invalid_input on expectedVersion naming builder.projects.get, and the person's edit stays", async () => {
    const id = await madeAndEdited();
    const said = await agent().call('builder.projects.update', { id, pages: [page("The agent's page")] });
    const after = ok<Parameters<typeof headingOf>[0]>(await person().call('builder.projects.get', { id }), 'read back');
    expect({ ok: said.ok, heading: headingOf(after) }, JSON.stringify(said).slice(0, 600)).toEqual({ ok: false, heading: "The person's edit" });
    const error = (said as { error?: { code?: string; message?: string; fields?: { path?: string; message?: string }[] } }).error ?? {};
    expect(error.code).toBe('invalid_input');
    expect(error.fields?.map((f) => f.path)).toContain('expectedVersion');
    expect(JSON.stringify(error)).toMatch(/builder[._]projects[._]get/);
  });

  it("regression: a person's own save without expectedVersion goes through: the last save wins", async () => {
    const id = await madeAndEdited();
    ok(await person().call('builder.projects.update', { id, pages: [page('Saved again')] }), 'the person saves again');
    const after = ok<Parameters<typeof headingOf>[0]>(await person().call('builder.projects.get', { id }), 'read back');
    expect(headingOf(after)).toBe('Saved again');
  });
});

describe('records.notes.update', () => {
  async function noteEdited(): Promise<string> {
    const contact = ok<{ id: string }>(await person().call('contacts.create', { firstName: 'Noted', email: `${randomUUID()}@example.com` }), 'a Contact');
    const made = ok<{ id: string }>(await person().call('records.notes.create', { recordIds: [contact.id], body: 'First' }), 'a note');
    ok(await agent().call('records.notes.get', { id: made.id }), 'the agent reads it');
    ok(await person().call('records.notes.update', { id: made.id, body: "The person's edit" }), 'the person edits it after');
    return made.id;
  }

  it("regression: an agent's note save without version, after a person's newer edit, is refused as invalid_input on version naming records.notes.get, and the person's edit stays", async () => {
    const id = await noteEdited();
    const said = await agent().call('records.notes.update', { id, body: "The agent's text" });
    const after = ok<{ body: string }>(await person().call('records.notes.get', { id }), 'read back');
    expect({ ok: said.ok, body: after.body }, JSON.stringify(said).slice(0, 600)).toEqual({ ok: false, body: "The person's edit" });
    const error = (said as { error?: { code?: string; fields?: { path?: string }[] } }).error ?? {};
    expect(error.code).toBe('invalid_input');
    expect(error.fields?.map((f) => f.path)).toContain('version');
    expect(JSON.stringify(error)).toMatch(/records[._]notes[._]get/);
  });

  it("regression: a person's own note save without version goes through: the last save wins", async () => {
    const id = await noteEdited();
    ok(await person().call('records.notes.update', { id, body: 'Saved again' }), 'the person saves again');
    expect(ok<{ body: string }>(await person().call('records.notes.get', { id }), 'read back').body).toBe('Saved again');
  });
});
