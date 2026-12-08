// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { STAFF_ACTIONS, bootRecords, ok, rest, OWNER } from './attack-records.ts';
import { EVER, csvCells, dashboard, download } from './attack-reporting.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ dispatch: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const tag = () => randomUUID().slice(0, 8);
const say = (o: Outcome) => (o.ok ? 'ok' : o.error.code);

const asKey = (key: { key: { id: string }; secret: string }): Driver => h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('rest');

async function deliveries(hook: string, enough: (bodies: Record<string, unknown>[]) => boolean): Promise<Record<string, unknown>[]> {
  const until = Date.now() + 20_000;
  for (;;) {
    await h.dispatch?.settle();
    const bodies = h.fakes.hooks.received(hook).map((r) => JSON.parse(r.body) as Record<string, unknown>);
    if (enough(bodies) || Date.now() > until) return bodies;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const about = (body: Record<string, unknown>, id: string) => JSON.stringify(body['data'] ?? body).includes(id);

async function withRole<T>(who: string, input: Record<string, unknown>, fn: (roleId: string) => Promise<T>): Promise<T> {
  const role = ok<{ id: string }>(await rest(h, OWNER, null).call('roles.create', { name: `Isolation ${tag()}`, ...input }), 'the Owner makes a Role');
  await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, { roleId: role.id });
  try {
    return await fn(role.id);
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, { builtIn: 'user' });
  }
}

describe("an App's webhooks carry only what the App may read", () => {
  it("regression: a key with tasks.view alone is told nothing of a Task in a private Project it cannot read", async () => {
    const t = tag();
    const key = ok<{ key: { id: string }; secret: string }>(
      await rest(h, OWNER, 'Acme').call('keys.create', { name: `tasks ${t}`, kind: 'scoped', rights: { tasks: ['view'] } }),
      'the Owner makes a key with tasks.view',
    );
    const hook = `private-task-${t}`;
    const subscription = ok<{ id: string }>(await asKey(key).call('webhooks.subscriptions.create', { events: ['task.created'], url: h.fakes.hooks.url(hook) }), 'the key subscribes to new Tasks');
    try {
      const admin = rest(h, 'Acme Admin', 'Acme');
      const project = ok<{ id: string }>(await admin.call('projects.create', { name: `Acquisition ${t}`, private: true }), 'the Admin adds a private Project');
      const secretTitle = `Confidential acquisition ${t}`;
      const secretText = `Target price 900000 ${t}`;
      const hidden = ok<{ id: string }>(
        await admin.call('tasks.create', { title: secretTitle, description: secretText, projectId: project.id, assigneeIds: [h.world.user('Acme Admin').id] }),
        'the Admin adds a Task in it',
      );
      const open = ok<{ id: string }>(await admin.call('tasks.create', { title: `Open task ${t}` }), 'the Admin adds a Task in no Project');
      const bodies = await deliveries(hook, (b) => b.some((x) => about(x, open.id)));
      expect(bodies.some((b) => about(b, open.id)), 'guard: the Task in no Project is delivered').toBe(true);
      expect(say(await asKey(key).call('tasks.get', { id: hidden.id })), 'guard: tasks.get as the key').toBe('not_found');
      const told = bodies.filter((b) => about(b, hidden.id)).map((b) => JSON.stringify(b));
      expect(
        { delivered: told.length, title: told.some((b) => b.includes(secretTitle)), description: told.some((b) => b.includes(secretText)), project: told.some((b) => b.includes(project.id)) },
        'what reached the key about the private Task',
      ).toEqual({ delivered: 0, title: false, description: false, project: false });
    } finally {
      await asKey(key).call('webhooks.subscriptions.delete', { id: subscription.id });
    }
  }, 120_000);

  it("regression: a key capped by a Role that hides a Contact's email and phone is told neither, under any name", async () => {
    const t = tag();
    const email = `private-${t}@private.example`;
    const phone = `+1415555${String(Math.floor(Math.random() * 9000) + 1000)}`;
    const contact = ok<{ id: string }>(await rest(h, OWNER, 'Acme').call('contacts.create', { firstName: `Hidden ${t}`, email, phone }), 'the Owner adds a Contact');
    const hook = `hidden-contact-${t}`;
    const made = await withRole(
      'Kim',
      { rights: { contacts: [...STAFF_ACTIONS], settings: ['view', 'manage-settings'] }, hiddenFields: ['email', 'phone'] },
      async () => {
        const read = JSON.stringify(ok(await rest(h, 'Kim', 'Acme').call('contacts.get', { id: contact.id }), 'Kim reads the Contact'));
        expect({ email: read.includes(email), phone: read.includes(phone.slice(2)) }, "guard: Kim's own read").toEqual({ email: false, phone: false });
        return ok<{ key: { id: string }; secret: string }>(
          await rest(h, 'Kim', 'Acme').call('keys.create', { name: `contacts ${t}`, kind: 'scoped', rights: { contacts: ['view'] } }),
          'Kim makes a key with contacts.view, capped by her Role',
        );
      },
    );
    const subscription = ok<{ id: string }>(await asKey(made).call('webhooks.subscriptions.create', { events: ['contact.updated'], url: h.fakes.hooks.url(hook) }), 'the key subscribes to changed Contacts');
    try {
      ok(await rest(h, OWNER, 'Acme').call('contacts.update', { id: contact.id, firstName: `Renamed ${t}` }), "the Owner changes the Contact's first name");
      const bodies = await deliveries(hook, (b) => b.some((x) => about(x, contact.id)));
      const told = bodies.filter((b) => about(b, contact.id));
      expect(told.length, 'guard: the change is delivered').toBeGreaterThan(0);
      const text = told.map((b) => JSON.stringify(b)).join('\n');
      const data = (told[0]?.['data'] ?? {}) as Record<string, unknown>;
      expect(
        { keys: ['email', 'phone', 'emails', 'phones'].filter((k) => k in data), email: text.includes(email), phone: text.includes(phone.slice(2)) },
        'what reached the key of the hidden email and phone',
      ).toEqual({ keys: [], email: false, phone: false });
    } finally {
      await asKey(made).call('webhooks.subscriptions.delete', { id: subscription.id });
    }
  }, 120_000);
});

describe('a report export after the Role of the User who made it hides one of its columns', () => {
  it('regression: a fresh link to an export holding a column the Role now hides is refused, saying to export again', async () => {
    const t = tag();
    const email = `export-${t}@private.example`;
    const label = `export-${t}`;
    ok(await rest(h, OWNER, 'Acme').call('contacts.create', { firstName: `Pat ${t}`, email, tags: [label] }), 'the Owner adds a Contact');
    await withRole('Kim', { rights: { contacts: [...STAFF_ACTIONS], reporting: ['view', 'create', 'export'] } }, async (roleId) => {
      const kim = rest(h, 'Kim', 'Acme');
      const board = await dashboard(kim, {
        widgets: [{ type: 'table', title: 'People', metric: 'contacts.new', period: EVER, columns: ['firstName', 'email'], filter: { field: 'tags', op: 'is', value: label } }],
      });
      const made = ok<{ fileId: string }>(await kim.call('reports.export', { format: 'csv', dashboardId: board.id, widgetId: board.widgets[0]?.id }), 'Kim exports the table');
      expect(csvCells(await download(h, kim, made.fileId)), 'guard: the export holds the email while the Role shows it').toContain(email);
      ok(await rest(h, OWNER, null).call('roles.update', { id: roleId, hiddenFields: ['email'] }), "the Owner hides email from Kim's Role");
      const read = JSON.stringify(ok(await kim.call('contacts.list', { filter: { field: 'tags', op: 'is', value: label } }), 'Kim lists the Contact'));
      expect(read.includes(email), "guard: Kim's reads no longer show the email").toBe(false);
      const link = await kim.call('records.files.link', { fileId: made.fileId });
      let served = false;
      if (link.ok) {
        const response = await h.fetch((link.data as { url: string }).url, { method: 'GET', headers: {} });
        served = response.status === 200 && (await response.text()).includes(email);
      }
      expect({ link: link.ok ? 'ok' : 'refused', says: link.ok ? '' : /export/i.test(link.error.message), served }, 'a fresh link to the old export').toEqual({ link: 'refused', says: true, served: false });
    });
  }, 120_000);
});
